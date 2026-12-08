import type { AssignmentId, EpochMs, SeatId, TaskId } from './core';
import type { ReviewBlocker } from './assignment';

export type DeliveryStatus = 'working' | 'in_review' | 'changes_requested' | 'escalated' | 'accepted' | 'merged';
export interface ReviewCheckResult { command: string; status: 'passed' | 'failed' | 'unavailable' | 'timed_out'; exitCode: number | null; output: string; }
export type DeliveryPreflightResult = Omit<ReviewCheckResult, 'output'> & {
  output?: string;
  /** The check ran, but a recognized isolated sandbox limitation prevented verification. */
  sandboxLimited?: true;
};
export interface ReviewCheckResultPayload { type: 'review_check_result'; assignmentId: AssignmentId; round: number; deliverySha: string; checkerSeatId: SeatId; result: ReviewCheckResult; }

export interface DeliveryVerdictSummary {
  verdict: 'approve' | 'changes_requested'; round: number; checkerSeatId: SeatId; checkerHandle: string;
  reviewedSha: string; blockers: ReviewBlocker[]; suggestions: string[]; createdAt: EpochMs;
}

export interface DiffStats { files: number; additions: number; deletions: number; }

export interface DeliverySummary {
  assignmentId: AssignmentId; taskId: TaskId; authorSeatId: SeatId; authorHandle: string;
  checkerSeatIds: SeatId[]; checkerHandles: string[]; title: string; status: DeliveryStatus;
  reviewRound: number; deliverySha: string | null; diffStats: DiffStats | null;
  latestVerdict: DeliveryVerdictSummary | null; blockers: ReviewBlocker[]; createdAt: EpochMs; updatedAt: EpochMs;
}

export interface DeliveryDiffFile { path: string; status: 'modified' | 'added' | 'deleted' | 'renamed'; additions: number; deletions: number; unifiedDiff: string | null; }
export type DeliveryDiffUnavailableReason = 'not_git' | 'no_commit' | 'commit_missing' | 'no_base' | 'git_failed';
export type DeliveryDiffResult =
  | { ok: true; assignmentId: AssignmentId; baseSha: string; headSha: string; files: DeliveryDiffFile[]; truncated: boolean }
  | { ok: false; assignmentId: AssignmentId; reason: DeliveryDiffUnavailableReason; message: string };
