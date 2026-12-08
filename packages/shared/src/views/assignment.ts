/**
 * Contract v5 · assignment timeline projection (push `assignment/updated`).
 * Feeds the team-progress process row (V1 R-UI-2), the board view and the member brief.
 * Replaces `SeatAssignmentBrief` / `seatAssignments`, which were a derived copy of the same state.
 */
import type { AssignmentId, BoardSeq, EpochMs, SeatId, TaskId } from '../core';
import type { AssignmentState } from '../assignment';

export interface AssignmentRound {
  round: number;
  /** `delivery_check_prepared` board fact for this round, when the author used the prepared-check flow. */
  preparedSeq: BoardSeq | null;
  requestSeq: BoardSeq | null;
  deliverySha: string | null;
  verdict: 'approve' | 'changes_requested' | null;
  verdictSeq: BoardSeq | null;
  blockers: number;
  suggestions: number;
  at: EpochMs;
}

export interface AssignmentView {
  taskId: TaskId;
  id: AssignmentId;
  /** Required at dispatch (MCP `assign.title`, ≤ 60 chars); never derived from the brief text. */
  title: string;
  authorSeatId: SeatId;
  checkerSeatIds: SeatId[];
  state: AssignmentState;
  reviewRound: number;
  /** The `assign` handoff; null for deliveries the author submitted without a prior assignment. */
  handoffSeq: BoardSeq | null;
  rounds: AssignmentRound[];
  /** Blocker total across all rounds, for 「累计 N 条阻断」. */
  totalBlockers: number;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}
