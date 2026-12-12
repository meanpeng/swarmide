import fs from 'node:fs';
import type { AbsPath, SeatId, TaskId, WorktreeCleanupReport, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { KeyedMutex } from '../util/emitter';
import { assertManagedCheckout } from './checkpoints';
import { cleanupTaskWorktreesLocked, unregisteredIgnored } from './cleanup';
import { gitExec, gitOrThrow } from './git';
import type { GitExecFn } from './merge-apply';

export interface CleanupOptions {
  keepPaths?: Map<AbsPath, string>;
}

export interface WorktreeRemovalDeps {
  readonly store: Store;
  readonly mutex: KeyedMutex;
  readonly now: () => number;
  readonly gitRunner?: GitExecFn;
  dirtyFiles(dir: AbsPath): Promise<Set<string> | null>;
}

const isAncestor = async (dir: AbsPath, a: string, b: string) => (await gitExec(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;

export async function deleteBranchIfAt(repoRoot: AbsPath, branch: string, verifiedSha: string): Promise<boolean> {
  return (await gitExec(repoRoot, ['update-ref', '-d', `refs/heads/${branch}`, verifiedSha])).code === 0;
}

export async function cleanupTaskWorktrees(
  deps: WorktreeRemovalDeps,
  taskId: TaskId,
  opts: CleanupOptions = {},
): Promise<WorktreeCleanupReport> {
  const ext = deps.store.tasks.taskExt(taskId);
  const initialWts = deps.store.runtime.worktrees(taskId);
  const repoRoot = initialWts[0]?.repoRoot ?? ext.repoRoot;
  if (!repoRoot) return { removed: [], deletedBranches: [], retained: [] };
  if (!fs.existsSync(repoRoot)) {
    return {
      removed: [],
      deletedBranches: [],
      retained: [],
      failed: [{ path: repoRoot, branch: '', seatId: null, reason: '仓库目录暂不可用，待重试清理' }],
    };
  }
  const runGit = deps.gitRunner ?? gitExec;
  return deps.mutex.run(repoRoot, () =>
    cleanupTaskWorktreesLocked(
      {
        store: deps.store,
        now: deps.now,
        runGit,
        dirtyFiles: (p) => deps.dirtyFiles(p),
        deleteBranchIfAt,
      },
      taskId,
      repoRoot,
      ext.targetBranch,
      opts.keepPaths,
    ),
  );
}

async function checkSeatWorktreeRemovable(
  deps: Pick<WorktreeRemovalDeps, 'store' | 'dirtyFiles'>,
  taskId: TaskId,
  wt: WorktreeInfo,
  opts: { discardUnmergedWork: boolean },
): Promise<void> {
  if (!fs.existsSync(wt.path)) return;
  const status = await deps.dirtyFiles(wt.path);
  const dirty = status === null || status.size > 0;
  const head = (await gitExec(wt.path, ['rev-parse', 'HEAD'])).stdout.trim();
  const integration = deps.store.runtime.worktree(taskId, null);
  let merged = false;
  if (head && integration && fs.existsSync(integration.path)) {
    const intHead = (await gitExec(integration.path, ['rev-parse', 'HEAD'])).stdout.trim();
    if (intHead) merged = await isAncestor(wt.repoRoot, head, intHead);
  } else if (head && head === wt.baseSha) merged = true;

  if ((dirty || !merged) && !opts.discardUnmergedWork) {
    throw new KernelError(
      'conflict',
      `成员工作树（分支 ${wt.branch}）包含未合入的更改，解雇前请先合入或显式传入 discardUnmergedWork: true`,
    );
  }
  if (!opts.discardUnmergedWork) {
    const userIgnored = await unregisteredIgnored(wt);
    if (userIgnored === null || userIgnored.length > 0) {
      const what =
        userIgnored === null ? '无法确认被忽略的文件' : `含被 .gitignore 忽略的非依赖文件（${userIgnored.slice(0, 3).join('、')}）`;
      throw new KernelError('conflict', `成员工作树（分支 ${wt.branch}）${what}，解雇前请先处理或显式传入 discardUnmergedWork: true`);
    }
  } else {
    const projectDir = deps.store.tasks.getTask(taskId)?.projectDir;
    if (!projectDir) throw new KernelError('conflict', '无法确认此任务的独立工作树');
    await assertManagedCheckout(wt, projectDir);
  }
}

/** Non-destructive pre-check mirroring `removeSeatWorktree` safety rules (zero disk or DB mutations). */
export async function assertRemovableWorktree(
  deps: Pick<WorktreeRemovalDeps, 'store' | 'mutex' | 'dirtyFiles'>,
  taskId: TaskId,
  seatId: SeatId,
  opts: { discardUnmergedWork: boolean },
): Promise<void> {
  const wt = deps.store.runtime.worktree(taskId, seatId);
  if (!wt) return;
  await deps.mutex.run(wt.repoRoot, () => checkSeatWorktreeRemovable(deps, taskId, wt, opts));
}

export async function removeSeatWorktree(
  deps: Pick<WorktreeRemovalDeps, 'store' | 'mutex' | 'dirtyFiles'>,
  taskId: TaskId,
  seatId: SeatId,
  opts: { discardUnmergedWork: boolean },
): Promise<boolean> {
  const wt = deps.store.runtime.worktree(taskId, seatId);
  if (!wt) return false;
  return deps.mutex.run(wt.repoRoot, async () => {
    const live = deps.store.runtime.worktreeByPath(wt.path);
    if (!live || live.state === 'removed') return false;
    if (fs.existsSync(live.path)) {
      await checkSeatWorktreeRemovable(deps, taskId, live, opts);
      if (!opts.discardUnmergedWork) {
        const rm = await gitExec(live.repoRoot, ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', live.path]);
        if (rm.code !== 0)
          throw new KernelError(
            'conflict',
            `成员工作树（分支 ${live.branch}）无法安全移除：${(rm.stderr || rm.stdout).trim().slice(0, 200)}`,
          );
      } else {
        await gitOrThrow(live.repoRoot, ['worktree', 'remove', '--force', live.path]);
      }
    }
    deps.store.runtime.updateWorktree(live.path, { state: 'removed' });
    return true;
  });
}
