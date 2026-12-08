import type { AssignmentId, EpochMs, SeatId, TaskId } from './core';
import type { ReviewBlocker } from './assignment';

export type DeliveryStatus = 'working' | 'in_review' | 'changes_requested' | 'escalated' | 'accepted' | 'merged';
export interface ReviewCheckResult { command: string; status: 'passed' | 'failed' | 'unavailable' | 'timed_out'; exitCode: number | null; output: string; }
export type DeliveryPreflightResult = Omit<ReviewCheckResult, 'output'> & { output?: string };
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

const TITLE_MAX = 60;

export function deliveryTitleFromBrief(brief: string): string {
  const stripped = brief.replace(/^\s*\[派活\s*->\s*@[^\]]*\]\s*/, '');
  const line = stripped.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  const clean = line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').replace(/[（(]\s*seq\s*#?\d+\s*[）)]/gi, '').replace(/\s{2,}/g, ' ').replace(/[：:]\s*$/, '').trim();
  if (!clean) return '未命名交付';
  return clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX - 1)}…` : clean;
}
