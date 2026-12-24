import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, SeatId, TaskId, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { KeyedMutex } from '../util/emitter';
import { shortOf } from '../util/ids';
import { assertManagedCheckout, captureCheckpoint, forkCheckpointBase, restoreCheckpoint, type GitCheckpoint } from './checkpoints';
import { localPathsOf } from './environment-store';
import { gitExec, gitOrThrow } from './git';

export interface TaskWorktreeRestore {
  worktree: WorktreeInfo;
  recoveryRef: string;
  target?: { checkpoint: GitCheckpoint; state: WorktreeInfo['state']; baseSha: string };
}

export interface CheckpointRestoreDeps {
  readonly store: Store;
  readonly mutex: KeyedMutex;
  readonly now: () => number;
  readonly rootDir: () => AbsPath;
  assertSeatNotFrozen(taskId: TaskId, seatId: SeatId): void;
  cloneDependencies(repoRoot: AbsPath, wtPath: AbsPath): Promise<string[]>;
  deleteBranchIfAt(repoRoot: AbsPath, branch: string, verifiedSha: string): Promise<boolean>;
}

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const isAncestor = async (dir: AbsPath, a: string, b: string) => (await gitExec(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;

export async function captureTurnCheckpoint(
  deps: Pick<CheckpointRestoreDeps, 'mutex' | 'store'>,
  wt: WorktreeInfo,
  projectDir: AbsPath,
  ref: string,
): Promise<void> {
  await deps.mutex.run(wt.repoRoot, async () => {
    const head = await assertManagedCheckout(wt, projectDir);
    await captureCheckpoint(wt.path, ref, head, localPathsOf(deps.store, wt.path));
  });
}

export async function restoreTurnCheckpoint(
  deps: Pick<CheckpointRestoreDeps, 'store' | 'mutex' | 'assertSeatNotFrozen'>,
  wt: WorktreeInfo,
  projectDir: AbsPath,
  checkpoint: GitCheckpoint,
  recoveryRef: string,
  closeSession: () => Promise<void>,
): Promise<WorktreeInfo> {
  return deps.mutex.run(wt.repoRoot, async () => {
    if (wt.seatId) deps.assertSeatNotFrozen(wt.taskId, wt.seatId);
    const current = deps.store.runtime.worktree(wt.taskId, wt.seatId);
    if (deps.store.tasks.getTask(wt.taskId)?.status === 'archived' || current?.path !== wt.path) {
      throw new KernelError('conflict', '此回合的独立工作树已不可回退');
    }
    const head = await assertManagedCheckout(current, projectDir);
    if (current.seatId === null && head !== checkpoint.head) {
      // Protect accepted deliveries already present in the integration history.
      // An accepted delivery awaiting integration must not block an unrelated rewind.
      const deliveryShas = new Set(
        deps.store.workflow
          .assignmentsOf(wt.taskId)
          .filter((a) => a.state === 'accepted' && a.deliverySha && SHA_RE.test(a.deliverySha))
          .map((a) => a.deliverySha!),
      );
      for (const sha of deliveryShas) {
        if ((await isAncestor(current.path, sha, head)) && !(await isAncestor(current.path, sha, checkpoint.head))) {
          throw new KernelError('conflict', '此检查点早于已合入的成员交付，请保留当前改动回退，或从此回合分叉');
        }
      }
    }
    await closeSession();
    const previous = await captureCheckpoint(current.path, recoveryRef, head, localPathsOf(deps.store, current.path));
    await restoreCheckpoint(current, previous, checkpoint, recoveryRef);
    deps.store.runtime.updateWorktree(current.path, { headSha: checkpoint.head, state: 'ready' });
    return deps.store.runtime.worktree(current.taskId, current.seatId)!;
  });
}

export async function restoreTaskCheckpoints(
  deps: Pick<CheckpointRestoreDeps, 'store' | 'mutex' | 'now' | 'assertSeatNotFrozen'>,
  taskId: TaskId,
  projectDir: AbsPath,
  repo: AbsPath,
  entries: TaskWorktreeRestore[],
  validate: () => void,
): Promise<WorktreeInfo[]> {
  return deps.mutex.run(repo, async () => {
    validate();
    const prepared = [];
    for (const entry of entries) {
      const { worktree, recoveryRef } = entry;
      const current = deps.store.runtime.worktree(taskId, worktree.seatId);
      if (!current || current.path !== worktree.path || current.repoRoot !== repo) {
        throw new KernelError('conflict', '回退涉及的独立工作树已变更，请刷新检查点后重试');
      }
      if (current.seatId) deps.assertSeatNotFrozen(taskId, current.seatId);
      const head = await assertManagedCheckout(current, projectDir);
      const previous = await captureCheckpoint(current.path, recoveryRef, head, localPathsOf(deps.store, current.path));
      prepared.push({ ...entry, worktree: current, previous });
    }

    const restored: typeof prepared = [];
    try {
      for (const entry of prepared) {
        if (!entry.target) continue;
        await restoreCheckpoint(entry.worktree, entry.previous, entry.target.checkpoint, entry.recoveryRef);
        restored.push(entry);
      }
    } catch (error) {
      const failed = [];
      for (const entry of restored.reverse()) {
        try {
          await restoreCheckpoint(entry.worktree, entry.target!.checkpoint, entry.previous, entry.recoveryRef);
        } catch {
          failed.push(entry.recoveryRef);
        }
      }
      if (failed.length) throw new KernelError('conflict', `级联还原中断，未能复原的工作树状态已保存在 ${failed.join('、')}`);
      throw error;
    }
    return deps.store.tx(() =>
      restored.map(({ worktree, target }) => {
        const { checkpoint, state, baseSha } = target!;
        deps.store.runtime.updateWorktree(worktree.path, { headSha: checkpoint.head, state, baseSha });
        if (worktree.seatId === null) deps.store.tasks.updateTask(taskId, { baseSha }, deps.now());
        return deps.store.runtime.worktree(taskId, worktree.seatId)!;
      }),
    );
  });
}

export async function createForkIntegration(
  deps: Pick<CheckpointRestoreDeps, 'mutex' | 'now' | 'rootDir' | 'cloneDependencies' | 'deleteBranchIfAt'>,
  taskId: TaskId,
  project: { repoRoot: AbsPath | null; repoHash: string | null },
  checkpoint: GitCheckpoint,
  register: (wt: WorktreeInfo) => void,
): Promise<WorktreeInfo> {
  const { repoRoot, repoHash } = project;
  if (!repoRoot || !repoHash) throw new KernelError('conflict', '分叉需要原检查点所在的 Git 仓库');
  return deps.mutex.run(repoRoot, async () => {
    const baseSha = await forkCheckpointBase(repoRoot, checkpoint);
    const taskShort = shortOf(taskId, 8);
    const branch = `swarm/${taskShort}/_integration`;
    const wtPath = path.join(deps.rootDir(), repoHash, taskShort, '_integration');
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    await gitOrThrow(repoRoot, ['worktree', 'add', '-b', branch, wtPath, baseSha]);
    try {
      const wt: WorktreeInfo = {
        taskId,
        seatId: null,
        repoRoot,
        path: wtPath,
        branch,
        baseSha,
        headSha: baseSha,
        dirty: false,
        clonedDeps: await deps.cloneDependencies(repoRoot, wtPath),
        state: 'ready',
        createdAt: deps.now(),
      };
      register(wt);
      return wt;
    } catch (err) {
      await gitExec(repoRoot, ['worktree', 'remove', '--force', wtPath]);
      await deps.deleteBranchIfAt(repoRoot, branch, baseSha);
      throw err;
    }
  });
}
