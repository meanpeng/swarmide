import type { AssignmentId, EpochMs, SeatId, TaskId } from './core';

/** docs/ORCHESTRATION_REBUILD.md §3. `arbitrating` belongs to the lead, `needs_user` to the user; `cancelled` is terminal. */
/**
 * Capabilities the lead declares an assignment needs (docs/CAPABILITY_GRANTS.md). The kernel grants them to the
 * author's sandbox while the assignment is open, or refuses the assignment when the seat's backend cannot.
 */
export interface AssignmentNeeds {
  /** Exact host names the work must reach; no wildcards or IP addresses. */
  hosts?: string[];
  /** The work starts a local server and talks to it over localhost. */
  localServer?: boolean;
}

/** What a session's sandbox is opened with: the union of its seat's open assignments' needs. */
export interface SessionGrants {
  hosts: string[];
  localServer: boolean;
}

export type AssignmentState =
  | 'working'
  | 'verifying'
  | 'in_review'
  | 'changes_requested'
  | 'arbitrating'
  | 'needs_user'
  | 'accepted'
  | 'cancelled';

export interface Assignment {
  id: AssignmentId;
  taskId: TaskId;
  seatId: SeatId;
  /** Required at dispatch (≤ 60 chars); never derived from the brief. */
  title: string;
  brief: string;
  state: AssignmentState;
  reviewRound: number;
  /** Arbitration reopens used so far (capped at 2). */
  reopenCount: number;
  checkerSeatIds: SeatId[];
  deliverySha: string | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface ReviewBlocker {
  file: string;
  line: number | null;
  repro: string;
  why: string;
}

export interface ReviewVerdict {
  assignmentId: AssignmentId;
  taskId: TaskId;
  checkerSeatId: SeatId;
  round: number;
  reviewedSha: string;
  verdict: 'approve' | 'changes_requested';
  blockers: ReviewBlocker[];
  suggestions: string[];
  createdAt: EpochMs;
}
