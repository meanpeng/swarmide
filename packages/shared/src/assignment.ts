import type { AssignmentId, EpochMs, SeatId, TaskId } from './core';

export type AssignmentState = 'briefed' | 'working' | 'in_review' | 'changes_requested' | 'accepted' | 'escalated' | 'cancelled';

export interface Assignment {
  id: AssignmentId;
  taskId: TaskId;
  seatId: SeatId;
  /** Required at dispatch (≤ 60 chars); never derived from the brief. */
  title: string;
  brief: string;
  state: AssignmentState;
  reviewRound: number;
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
