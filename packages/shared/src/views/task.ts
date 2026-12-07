/**
 * Contract v5 · task snapshot and task list summary.
 * Field whitelist is enforced by an architecture test: one authoritative projection per piece of state,
 * no derived copies (v4's pendingDecisionGates / pendingTalentGates / pendingGateViews / pendingApprovals /
 * seatAssignments are gone).
 */
import type { AbsPath, BoardSeq, EpochMs, SeatId, TaskId } from '../core';
import type { ActiveTurnSnapshot, EngineSession, QueuedMessage, Seat, SeatSessionHint, Task, WorktreeInfo } from '../domain';
import type { SeatPlanView } from '../plan';
import type { AssignmentView } from './assignment';
import type { AttentionItem } from './attention';
import type { TurnSummary } from './turn';

export interface TaskSnapshot {
  task: Task;
  seats: Seat[];
  sessions: EngineSession[];
  worktrees: WorktreeInfo[];
  headSeq: BoardSeq | null;
  /** Projection version; pushes with an older eventSeq are dropped. */
  asOfEventSeq: number;
  activeTurns: ActiveTurnSnapshot[];
  queue: QueuedMessage[];
  attention: AttentionItem[];
  assignments: AssignmentView[];
  /** Summaries for the most recent turns; older pages are fetched with `turn/summaries`. */
  turnSummaries: TurnSummary[];
  seatPlans: SeatPlanView[];
  seatSessionHints: Record<SeatId, SeatSessionHint>;
  idleRosterSeatIds: SeatId[];
}

export const TASK_SNAPSHOT_FIELDS = [
  'task', 'seats', 'sessions', 'worktrees', 'headSeq', 'asOfEventSeq', 'activeTurns', 'queue',
  'attention', 'assignments', 'turnSummaries', 'seatPlans', 'seatSessionHints', 'idleRosterSeatIds',
] as const satisfies readonly (keyof TaskSnapshot)[];

export interface TaskSummary {
  id: TaskId;
  title: string;
  status: Task['status'];
  projectDir: AbsPath | null;
  memberHandles: string[];
  anyRunning: boolean;
  /** Count of attention items with `countsAsTodo` and owner `user`. */
  todoCount: number;
  failedSeatCount: number;
  updatedAt: EpochMs;
}

/** Compile-time check that the whitelist above names every TaskSnapshot field. */
type MissingSnapshotFields = Exclude<keyof TaskSnapshot, (typeof TASK_SNAPSHOT_FIELDS)[number]>;
export const TASK_SNAPSHOT_FIELDS_COMPLETE: MissingSnapshotFields extends never ? true : never = true;
