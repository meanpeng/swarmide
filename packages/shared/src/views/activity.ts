/**
 * Contract v5 · task activity projection (push `activity/updated`): what a task is doing now, whom the lead is waiting
 * for, and why it stopped. Derived from seat runtime, assignments and engine reports, never from message text.
 */
import type { AssignmentId, EpochMs, SeatId } from '../core';
import type { StopReason } from '../norm-event';

/**
 * One state per task; the first that applies wins:
 * - `running`: a turn is in progress or queued.
 * - `checking`: the kernel is running delivery checks.
 * - `background`: no turn, but commands started by a seat are still running.
 * - `needs_user`: an approval or decision is waiting for the user.
 * - `quota_blocked` / `failed` / `host_interrupted`: a seat stopped for that reason and needs a retry.
 * - `paused` / `completed`: the task itself is paused or finished.
 * - `stalled`: assignments are open but nobody is working on them.
 * - `idle`: nothing left to do until the user speaks.
 */
export type TaskActivityState =
  | 'running'
  | 'checking'
  | 'background'
  | 'needs_user'
  | 'quota_blocked'
  | 'failed'
  | 'host_interrupted'
  | 'paused'
  | 'completed'
  | 'stalled'
  | 'idle';

/** `work`: first implementation · `rework`: fixing a rejected round · `check`: delivery checks · `review` · `reply`: no assignment. */
export type TaskWaitReason = 'work' | 'rework' | 'check' | 'review' | 'reply';

export interface TaskWait {
  /** The member being waited for (`check`: the author whose delivery is being checked). */
  seatId: SeatId;
  assignmentId: AssignmentId | null;
  reason: TaskWaitReason;
}

export interface TaskActivityView {
  state: TaskActivityState;
  /** Whom the lead waits for; empty while the lead itself is working. */
  waitingFor: TaskWait[];
  /**
   * Background commands still running per seat. Seats without any are left out; `null` means the seat's live session
   * runs on a backend that does not report them.
   */
  background: Record<SeatId, number | null>;
  /** Seats whose engine is compacting its context right now, with the start time. Engines report no percentage. */
  compacting: Record<SeatId, EpochMs>;
  /** Open assignments of active members. */
  openAssignments: number;
  /** How the lead's latest finished turn ended; null before the first one. */
  leadStopReason: StopReason | null;
}
