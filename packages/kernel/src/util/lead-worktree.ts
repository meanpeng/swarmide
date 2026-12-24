import fs from 'node:fs';
import type { AbsPath, SeatId, Task, TaskId, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';

/**
 * Single source of truth for whether a task's lead runs inside the task's integration worktree
 * rather than directly in `task.projectDir`. Covers both tasks created with `isolatedWorktree: true`
 * and tasks forked from a Git checkpoint.
 */
export function leadUsesIntegrationWorktree(store: Store, taskId: TaskId): boolean {
  return store.tasks.leadUsesIntegrationWorktree(taskId);
}

/** Returns the task's live integration worktree when the lead works in it, otherwise null. */
export function leadIntegrationWorktree(store: Store, taskId: TaskId): WorktreeInfo | null {
  return leadUsesIntegrationWorktree(store, taskId) ? store.runtime.worktree(taskId, null) : null;
}

/**
 * Whether a task's latest work round has already been merged into the target branch and no newer round
 * (isolated worktree rebuild, task rollback, or live unmerged integration worktree) has started since.
 */
export function isTaskPostMergeCompleted(store: Store, taskId: TaskId): boolean {
  const lastMerge = store.board.lastSystemEvent(taskId, 'merge_applied');
  const hasCompletedIntent = store.runtime.listMergeIntentsOfTask(taskId).some((intent) => intent.state === 'completed');
  if (!lastMerge && !hasCompletedIntent) return false;
  const existingWt = store.runtime.worktree(taskId, null);
  if (existingWt && existingWt.state !== 'merged') return false;
  if (!lastMerge) return true;
  const lastRebuilt = store.board.lastSystemEvent(taskId, 'isolated_worktree_rebuilt');
  if (lastRebuilt && lastRebuilt.seq > lastMerge.seq) return false;
  const lastRollback = store.board.lastSystemEvent(taskId, 'checkpoint_rollback');
  if (lastRollback && lastRollback.seq > lastMerge.seq) return false;
  return true;
}

/** Resolves the cwd for opening a task terminal; refuses to fall back to `projectDir` when an unmerged isolated worktree is missing. */
export function resolveTaskTerminalCwd(store: Store, task: Task, seatId: SeatId | null): AbsPath {
  const integration = store.runtime.worktree(task.id, null);
  if (leadUsesIntegrationWorktree(store, task.id) && (!seatId || seatId === task.leadSeatId) && task.status !== 'completed') {
    if (!integration || !fs.existsSync(integration.path)) {
      throw new KernelError('conflict', '任务的独立工作树已不可用，无法打开终端');
    }
  }
  const cwd = (seatId ? store.runtime.worktree(task.id, seatId)?.path : null) ?? integration?.path ?? task.projectDir;
  if (!cwd) throw new KernelError('bad_request', '该任务没有绑定项目目录，无法打开终端');
  return cwd;
}
