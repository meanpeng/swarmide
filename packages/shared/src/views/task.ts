/**
 * Contract v5 · task snapshot and task list summary.
 * Field whitelist is enforced by an architecture test: one authoritative projection per piece of state,
 * no derived copies (v4's pendingDecisionGates / pendingTalentGates / pendingGateViews / pendingApprovals /
 * seatAssignments are gone).
 */
import type { AbsPath, BoardSeq, EpochMs, SeatId, TaskId } from '../core';
import type { QueuedMessage } from '../composer';
import type { Seat, WorktreeInfo } from '../seat';
import type { EngineSession, SeatSessionHint } from '../session';
import type { Task } from '../task';
import type { ActiveTurnSnapshot } from '../turn';
import type { SeatPlanView } from '../plan';
import type { TaskActivityState, TaskActivityView } from './activity';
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
  activity: TaskActivityView;
}

export const TASK_SNAPSHOT_FIELDS = [
  'task',
  'seats',
  'sessions',
  'worktrees',
  'headSeq',
  'asOfEventSeq',
  'activeTurns',
  'queue',
  'attention',
  'assignments',
  'turnSummaries',
  'seatPlans',
  'seatSessionHints',
  'idleRosterSeatIds',
  'activity',
] as const satisfies readonly (keyof TaskSnapshot)[];

export interface TaskSummary {
  id: TaskId;
  title: string;
  status: Task['status'];
  projectDir: AbsPath | null;
  memberHandles: string[];
  /**
   * Avatar slot per member handle, unique within the project and stable across its tasks: members are numbered
   * in the order they joined the project (retired ones keep their number). The desktop maps a slot to a distinct
   * shape and colour. Projectless tasks number their own member seats.
   */
  avatarSlots: Record<string, number>;
  anyRunning: boolean;
  /** Count of attention items with `countsAsTodo` and owner `user`. */
  todoCount: number;
  failedSeatCount: number;
  /** Same rule as `TaskActivityView.state`, for tasks that are not open. */
  activityState: TaskActivityState;
  /** Background commands reported by the task's live sessions. */
  backgroundTaskCount: number;
  /**
   * Latest user-facing result timestamp: lead finished a turn with a user-visible reply (or stopped failed),
   * or a pending user approval / user-owned decision gate is waiting. Null before any such result exists.
   */
  lastResultAt: EpochMs | null;
  updatedAt: EpochMs;
}

/** Compile-time check that the whitelist above names every TaskSnapshot field. */
type MissingSnapshotFields = Exclude<keyof TaskSnapshot, (typeof TASK_SNAPSHOT_FIELDS)[number]>;
export const TASK_SNAPSHOT_FIELDS_COMPLETE: MissingSnapshotFields extends never ? true : never = true;
