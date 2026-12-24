import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, TaskId, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { shortOf } from '../util/ids';
import { markEnvironmentPending } from './environment-store';
import { dirtyFiles, discardWorktreeCheckout, gitExec, gitOrThrow, isAncestor, revParse } from './git';
import type { WorktreeProvisionDeps } from './provision';

export type IsolatedWorktreeRebuildMode = 'after_merge' | 'recover_unmerged' | 'unarchive_clean';
export type IsolatedWorktreeRebuildReason = 'after_merge' | 'branch_recovered' | 'unarchive_rebuilt';

export interface IsolatedWorktreeRebuildResult {
  worktree: WorktreeInfo;
  rebuilt: boolean;
  reason: IsolatedWorktreeRebuildReason;
  targetBranch: string | null;
  baseSha: string;
}

export interface RebuildIsolatedOptions {
  /** Only true when called explicitly by `unarchiveTask`; turn-triggered rebuilds abort if the task was archived. */
  fromUnarchive?: boolean;
  onCommitInTx?: (info: {
    worktree: WorktreeInfo;
    reason: IsolatedWorktreeRebuildReason;
    targetBranch: string | null;
    baseSha: string;
  }) => void;
}

function upsertIntegrationWorktree(
  store: Store,
  taskId: TaskId,
  repoRoot: AbsPath,
  wtPath: AbsPath,
  branch: string,
  baseSha: string,
  headSha: string,
  clonedDeps: string[],
  createdAt: number,
): WorktreeInfo {
  const active = store.runtime.worktree(taskId, null);
  if (active && active.path !== wtPath) store.runtime.updateWorktree(active.path, { state: 'removed' });
  const prior = store.runtime.worktreeByPath(wtPath);
  if (prior && prior.taskId === taskId && prior.seatId === null) {
    store.runtime.updateWorktree(wtPath, { state: 'ready', baseSha, headSha, clonedDeps });
    return store.runtime.worktreeByPath(wtPath)!;
  }
  const wt: WorktreeInfo = {
    taskId,
    seatId: null,
    repoRoot,
    path: wtPath,
    branch,
    baseSha,
    headSha,
    dirty: false,
    clonedDeps,
    state: 'ready',
    createdAt,
  };
  store.runtime.insertWorktree(wt);
  return wt;
}

/**
 * Checks whether advancing `wtPath` to `targetHead` would overwrite any untracked gitignored file present in `wtPath`
 * (including exact file matches, file/directory path-prefix collisions, and case-insensitive volume collisions).
 */
async function findIgnoredTargetCollisions(wtPath: AbsPath, repoRoot: AbsPath, targetHead: string): Promise<string[]> {
  const [ignoredRes, trackedRes, ignoreCaseRes] = await Promise.all([
    gitExec(wtPath, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']),
    gitExec(repoRoot, ['ls-tree', '-r', '--name-only', '-z', targetHead]),
    gitExec(wtPath, ['config', '--bool', 'core.ignorecase']),
  ]);
  if (ignoredRes.code !== 0 || trackedRes.code !== 0) {
    throw new KernelError('conflict', '无法核对保留工作树中的本地被忽略文件，为避免覆盖本地文件已中止重建；请检查工作树后重试。');
  }
  const ignoredPaths = ignoredRes.stdout.split('\0').filter(Boolean);
  if (ignoredPaths.length === 0) return [];
  const ignoreCase =
    ignoreCaseRes.code === 0 ? ignoreCaseRes.stdout.trim() === 'true' : process.platform === 'darwin' || process.platform === 'win32';
  const norm = (p: string) => (ignoreCase ? p.normalize('NFC').toLowerCase() : p);
  const trackedPaths = trackedRes.stdout.split('\0').filter(Boolean);
  const trackedSet = new Set(trackedPaths.map(norm));
  const trackedDirs = new Set<string>();
  for (const p of trackedPaths) {
    const np = norm(p);
    let idx = np.indexOf('/');
    while (idx !== -1) {
      trackedDirs.add(np.slice(0, idx));
      idx = np.indexOf('/', idx + 1);
    }
  }
  const collisions: string[] = [];
  for (const ign of ignoredPaths) {
    const nIgn = norm(ign);
    if (trackedSet.has(nIgn) || trackedDirs.has(nIgn)) {
      collisions.push(ign);
      continue;
    }
    let idx = nIgn.indexOf('/');
    while (idx !== -1) {
      if (trackedSet.has(nIgn.slice(0, idx))) {
        collisions.push(ign);
        break;
      }
      idx = nIgn.indexOf('/', idx + 1);
    }
  }
  return collisions;
}

export async function rebuildIsolatedIntegration(
  deps: WorktreeProvisionDeps,
  taskId: TaskId,
  mode: IsolatedWorktreeRebuildMode,
  opts: RebuildIsolatedOptions = {},
): Promise<IsolatedWorktreeRebuildResult> {
  const fromUnarchive = opts.fromUnarchive === true;
  const assertTaskState = () => {
    const latest = deps.store.tasks.getTask(taskId);
    if (!latest) throw new KernelError('not_found', `task ${taskId} not found`);
    if (fromUnarchive) {
      if (latest.status !== 'archived') throw new KernelError('conflict', '任务状态已变化，已取消恢复重建');
    } else if (latest.status === 'archived') {
      throw new KernelError('conflict', '任务已归档，已取消重建独立工作树');
    }
    return latest;
  };

  const task = assertTaskState();
  if (!task.projectDir) throw new KernelError('conflict', '任务的独立工作树缺少项目目录，无法继续');
  if (!fs.existsSync(task.projectDir)) {
    throw new KernelError('conflict', `项目目录不存在（${task.projectDir}），无法重建独立工作树。请恢复目录后再重试或重新发送消息。`);
  }
  const proj = await deps.inspectProject(task.projectDir);
  if (!proj.isGit || !proj.repoRoot || !proj.repoHash) {
    throw new KernelError('conflict', '项目目录已不再是 Git 仓库，无法重建独立工作树。请先恢复 Git 仓库后再重试或重新发送消息。');
  }
  if (!proj.baseSha) {
    throw new KernelError(
      'conflict',
      'Git 仓库尚无任何提交（HEAD 不存在），无法重建独立工作树。请先在仓库中做出提交后再重试或重新发送消息。',
    );
  }
  const repoRoot = proj.repoRoot;
  const repoHash = proj.repoHash;
  const repoBaseSha = proj.baseSha;

  return deps.mutex.run(repoRoot, async () => {
    assertTaskState();
    const ext = deps.store.tasks.taskExt(taskId);
    const existingActive = deps.store.runtime.worktree(taskId, null);
    const lastWt = deps.store.runtime.worktreeAnyState(taskId, null);
    const taskShort = shortOf(taskId, 8);
    const branch = existingActive?.branch ?? lastWt?.branch ?? `swarm/${taskShort}/_integration`;
    const wtPath = path.join(deps.rootDir(), repoHash, taskShort, '_integration') as AbsPath;
    const storedTarget = ext.targetBranch;

    const validateTargetBranch = async (): Promise<{ targetBranch: string | null; targetHead: string }> => {
      if (storedTarget && storedTarget !== 'HEAD') {
        const exists = (await gitExec(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${storedTarget}`])).code === 0;
        if (!exists) {
          throw new KernelError(
            'conflict',
            `任务的目标分支 ${storedTarget} 已不存在，无法重建独立工作树。请先在主仓库恢复或重新创建分支 ${storedTarget} 后再重试或重新发送消息。`,
          );
        }
        if (proj.targetBranch !== storedTarget) {
          const currentLabel = proj.targetBranch ? `分支 ${proj.targetBranch}` : '游离 HEAD';
          throw new KernelError(
            'conflict',
            `主工作区当前处于${currentLabel}，与任务的目标分支 ${storedTarget} 不一致，无法重建独立工作树。请先在主工作区切回 ${storedTarget} 后再重试或重新发送消息。`,
          );
        }
        return { targetBranch: storedTarget, targetHead: await revParse(repoRoot, `refs/heads/${storedTarget}`) };
      }
      return { targetBranch: proj.targetBranch, targetHead: repoBaseSha };
    };

    if (mode === 'recover_unmerged' && existingActive && existingActive.state !== 'merged' && fs.existsSync(existingActive.path)) {
      return {
        worktree: existingActive,
        rebuilt: false,
        reason: 'branch_recovered',
        targetBranch: storedTarget,
        baseSha: existingActive.headSha ?? existingActive.baseSha,
      };
    }

    // Reopen a retained `merged` worktree on disk: always require symbolic branch match, never overwrite local tracked
    // edits or colliding ignored files (including Git-level `--no-overwrite-ignore`), and verify HEAD === `targetHead`.
    if (mode === 'after_merge' && existingActive && existingActive.state === 'merged' && fs.existsSync(existingActive.path)) {
      const { targetBranch, targetHead } = await validateTargetBranch();
      const symRes = await gitExec(existingActive.path, ['symbolic-ref', '--short', 'HEAD']);
      const curBranch = symRes.code === 0 ? symRes.stdout.trim() : '';
      if (curBranch !== existingActive.branch) {
        const where = curBranch ? `分支 ${curBranch}` : '游离 HEAD';
        throw new KernelError(
          'conflict',
          `保留的独立工作树（${existingActive.path}）当前处于${where}，与任务记录的分支 ${existingActive.branch} 不一致，已阻止自动切换以免丢失提交或写错分支；请先在该工作树切回 ${existingActive.branch} 后再重试。`,
        );
      }
      const dirty = await dirtyFiles(existingActive.path);
      if (dirty === null) {
        throw new KernelError(
          'conflict',
          `无法读取已保留的独立工作树状态（${existingActive.path}），为避免覆盖本地改动已中止重建；请检查工作树后重试。`,
        );
      }
      if (dirty.size > 0) {
        throw new KernelError(
          'conflict',
          `保留的独立工作树（${existingActive.path}）存在未提交改动，为保护本地改动无法自动重置到最新提交 ${targetHead.slice(0, 7)}；请先处理或清理该工作树中的本地改动后再重试。`,
        );
      }
      const curHead = await revParse(existingActive.path);
      const isMergedAncestor = curHead === targetHead || (await isAncestor(repoRoot, curHead, targetHead));
      if (!isMergedAncestor) {
        throw new KernelError(
          'conflict',
          `保留的独立工作树（${existingActive.path}）包含未合入目标分支的提交，无法自动切换到最新提交 ${targetHead.slice(0, 7)}；请先处理该工作树后再重试。`,
        );
      }
      let movedRetained = false;
      if (curHead !== targetHead) {
        const collisions = await findIgnoredTargetCollisions(existingActive.path, repoRoot, targetHead);
        if (collisions.length > 0) {
          const sample = collisions.slice(0, 5).join('、') + (collisions.length > 5 ? ` 等 ${collisions.length} 项` : '');
          throw new KernelError(
            'conflict',
            `目标分支最新提交 ${targetHead.slice(0, 7)} 已跟踪保留工作树中的本地被忽略文件（${sample}），为避免覆盖本地文件已中止切换；请先备份或移走这些文件后再重试。`,
          );
        }
        assertTaskState();
        const ffRes = await gitExec(existingActive.path, ['merge', '--ff-only', '--no-overwrite-ignore', targetHead]);
        if (ffRes.code !== 0) {
          const detail = (ffRes.stderr || ffRes.stdout).trim();
          throw new KernelError(
            'conflict',
            `保留的独立工作树无法安全快进到目标提交 ${targetHead.slice(0, 7)}（原工作树与本地文件已保留不变）：${detail || `git exit ${ffRes.code}`}`,
          );
        }
        movedRetained = true;
      }
      try {
        const verifiedHead = await revParse(existingActive.path);
        if (verifiedHead !== targetHead) {
          throw new KernelError(
            'conflict',
            `保留工作树未能同步到目标提交 ${targetHead.slice(0, 7)}（当前为 ${verifiedHead.slice(0, 7)}），请检查工作树状态后重试。`,
          );
        }
        const now = deps.now();
        const worktree = deps.store.tx(() => {
          assertTaskState();
          deps.store.runtime.updateWorktree(existingActive.path, { state: 'ready', baseSha: targetHead, headSha: verifiedHead });
          const wt = deps.store.runtime.worktreeByPath(existingActive.path)!;
          deps.store.tasks.updateTask(taskId, { status: 'active', integrationBranch: wt.branch, baseSha: targetHead }, now);
          deps.store.tasks.updateTaskExt(taskId, {
            repoRoot,
            targetBranch: targetBranch ?? 'HEAD',
            nonGit: false,
            mainDirtyAtStart: proj.dirty,
          });
          markEnvironmentPending(deps.store, wt);
          opts.onCommitInTx?.({ worktree: wt, reason: 'after_merge', targetBranch, baseSha: verifiedHead });
          return wt;
        });
        return { worktree, rebuilt: true, reason: 'after_merge', targetBranch, baseSha: verifiedHead };
      } catch (err) {
        if (movedRetained) {
          const [nowSymRes, nowHeadRes, nowDirty] = await Promise.all([
            gitExec(existingActive.path, ['symbolic-ref', '--short', 'HEAD']),
            gitExec(existingActive.path, ['rev-parse', '--verify', '--quiet', 'HEAD']),
            dirtyFiles(existingActive.path),
          ]);
          if (
            nowSymRes.code === 0 &&
            nowSymRes.stdout.trim() === existingActive.branch &&
            nowHeadRes.code === 0 &&
            nowHeadRes.stdout.trim() === targetHead &&
            nowDirty !== null &&
            nowDirty.size === 0
          ) {
            await gitExec(existingActive.path, ['reset', '--merge', curHead]).catch(() => undefined);
          }
        }
        throw err;
      }
    }

    await gitExec(repoRoot, ['worktree', 'prune']);
    const branchRef = await gitExec(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
    const existingBranchSha = branchRef.code === 0 && branchRef.stdout.trim() ? branchRef.stdout.trim() : null;

    let checkoutArgs: string[];
    let createdBranch = false;
    let movedBranchFrom: string | null = null;
    let reason: IsolatedWorktreeRebuildReason;
    let resolvedTargetBranch: string | null = storedTarget;
    let commitBaseSha: string;

    if (mode === 'recover_unmerged') {
      if (!existingBranchSha) {
        throw new KernelError(
          'conflict',
          `任务的独立工作树目录和分支（${branch}）均已丢失，未合入的改动无法自动找回；为避免误以为旧改动仍在，已阻止继续。请确认是否新建任务或先手动恢复分支后再重试。`,
        );
      }
      checkoutArgs = ['worktree', 'add', wtPath, branch];
      reason = 'branch_recovered';
      commitBaseSha = existingActive?.baseSha ?? lastWt?.baseSha ?? existingBranchSha;
    } else if (mode === 'unarchive_clean' && existingBranchSha) {
      // Unmerged commits were retained on the branch during archive: recover them instead of overwriting.
      checkoutArgs = ['worktree', 'add', wtPath, branch];
      reason = 'branch_recovered';
      commitBaseSha = lastWt?.baseSha ?? existingBranchSha;
    } else {
      const target = await validateTargetBranch();
      resolvedTargetBranch = target.targetBranch;
      if (existingBranchSha && !(await isAncestor(repoRoot, existingBranchSha, target.targetHead))) {
        checkoutArgs = ['worktree', 'add', wtPath, branch];
        reason = 'branch_recovered';
        commitBaseSha = existingActive?.baseSha ?? lastWt?.baseSha ?? existingBranchSha;
      } else if (existingBranchSha) {
        checkoutArgs = ['worktree', 'add', '-B', branch, wtPath, target.targetHead];
        movedBranchFrom = existingBranchSha;
        reason = mode === 'after_merge' ? 'after_merge' : 'unarchive_rebuilt';
        commitBaseSha = target.targetHead;
      } else {
        checkoutArgs = ['worktree', 'add', '-b', branch, wtPath, target.targetHead];
        createdBranch = true;
        reason = mode === 'after_merge' ? 'after_merge' : 'unarchive_rebuilt';
        commitBaseSha = target.targetHead;
      }
    }

    assertTaskState();
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    await gitOrThrow(repoRoot, checkoutArgs);
    try {
      const headSha = await revParse(wtPath);
      const clonedDeps = await deps.cloneDependencies(repoRoot, wtPath);
      const now = deps.now();
      const reportSha = reason === 'branch_recovered' ? headSha : commitBaseSha;
      const worktree = deps.store.tx(() => {
        assertTaskState();
        const wt = upsertIntegrationWorktree(deps.store, taskId, repoRoot, wtPath, branch, commitBaseSha, headSha, clonedDeps, now);
        deps.store.tasks.updateTask(taskId, { status: 'active', integrationBranch: branch, baseSha: commitBaseSha }, now);
        deps.store.tasks.updateTaskExt(taskId, {
          repoRoot,
          targetBranch: resolvedTargetBranch ?? proj.targetBranch ?? 'HEAD',
          nonGit: false,
          mainDirtyAtStart: proj.dirty,
        });
        markEnvironmentPending(deps.store, wt);
        opts.onCommitInTx?.({ worktree: wt, reason, targetBranch: resolvedTargetBranch, baseSha: reportSha });
        return wt;
      });
      return { worktree, rebuilt: true, reason, targetBranch: resolvedTargetBranch, baseSha: reportSha };
    } catch (err) {
      await discardWorktreeCheckout(repoRoot, wtPath, branch, createdBranch);
      if (movedBranchFrom) await gitExec(repoRoot, ['branch', '-f', branch, movedBranchFrom]).catch(() => undefined);
      await gitExec(repoRoot, ['worktree', 'prune']).catch(() => undefined);
      try {
        const taskDir = path.dirname(wtPath);
        if (fs.existsSync(taskDir) && fs.readdirSync(taskDir).length === 0) fs.rmdirSync(taskDir);
      } catch {
        /* best-effort */
      }
      throw err;
    }
  });
}
