import type { SeatRuntime } from '@swarmide/shared';

const ANY: readonly SeatRuntime[] = ['idle', 'queued', 'running', 'awaiting_approval', 'quota_blocked', 'failed'];

/**
 * The seat runtime changes the kernel performs, derived from every writer. `TaskSeatRepo.updateSeat` rejects
 * anything else; re-writing the current runtime is allowed.
 * - `idle`, `awaiting_approval`, `quota_blocked`, `failed` are written without a guard on the previous runtime
 *   (turn end, session close, recovery, dismissal, restore, approval requests), so they are reachable from all.
 * - `running` and `queued` come only from the mailbox drain, which skips `failed` / `quota_blocked` seats (they
 *   need `seat/retry` or a model switch first) and seats awaiting approval; an approval answer resumes `running`.
 * - `interrupted` is never written; older rows may still hold it and leave it like any other runtime.
 */
const NEXT: Readonly<Record<SeatRuntime, readonly SeatRuntime[]>> = {
  idle: ANY,
  queued: ANY,
  running: ANY,
  interrupted: ANY,
  awaiting_approval: ['idle', 'running', 'quota_blocked', 'failed'],
  quota_blocked: ['idle', 'awaiting_approval', 'failed'],
  failed: ['idle', 'awaiting_approval', 'quota_blocked'],
};

export function canTransitionSeatRuntime(from: SeatRuntime, to: SeatRuntime): boolean {
  return from === to || NEXT[from].includes(to);
}
