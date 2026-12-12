import type { Seat, SeatId, TaskId } from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { OrchestratorContext } from '../context';

/** Checks and the kernel-commit step shared by assign, submit_for_review, report_done and accept_and_merge. */

/** Assignment titles are given explicitly by the caller (contract v5); they are never cut out of the brief. */
export function requireAssignmentTitle(raw: string | undefined, message = 'title is required（≤60 字，说明这项派活是什么）'): string {
  const title = raw?.trim() ?? '';
  if (!title || title.length > 60) throw new KernelError('bad_request', message);
  return title;
}

export function assertSeatNotFrozen(ctx: OrchestratorContext, taskId: TaskId, seatId: SeatId, detail: (reason: string) => string): void {
  const frozen = ctx.store.tasks.seatExt(taskId, seatId).frozenReason;
  if (frozen) throw new KernelError('conflict', detail(frozen));
}

/** Commits the seat's work on its behalf and pushes the updated worktree when a commit was made. */
export async function commitSeatWorkAndEmit(
  ctx: OrchestratorContext,
  taskId: TaskId,
  seat: Seat,
  summary: string,
  worktreeSeatId: SeatId | null = seat.id,
  validate?: () => void,
) {
  const res = await ctx.worktrees.commitSeatWork(taskId, seat, summary, worktreeSeatId, validate);
  if (res?.committed) {
    const wt = ctx.store.runtime.worktree(taskId, worktreeSeatId);
    if (wt) ctx.emit('worktree/updated', { worktree: wt });
  }
  return res;
}
