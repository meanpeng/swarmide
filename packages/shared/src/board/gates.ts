import type { AssignmentId, BackendKind, BoardSeq, EpochMs, SeatId } from '../core';
import type { ReviewBlocker } from '../assignment';
import type { MergePreviewResult, ReviewEscalationDecision, StaffingRow } from '../decisions';
import type { AskUserGatePayload } from './ask-user';
import type { DecisionOwner } from './gate-state';
import type { Links, Placement, Severity } from './common';

export interface StaffingProposalPayload extends DecisionOwner {
  type: 'staffing_proposal';
  status: 'pending' | 'approved' | 'rejected';
  rationale?: string;
  rows: StaffingRow[];
  /** Chronological decision receipt, when one was recorded. */
  receiptSeq?: BoardSeq;
}

export interface ReviewEscalationPayload extends DecisionOwner {
  type: 'review_escalation';
  status: 'pending' | 'resolved';
  decision?: ReviewEscalationDecision | 'superseded';
  resolution?: string;
  receiptSeq?: BoardSeq;
  decidedAt?: EpochMs;
  assignmentId: string;
  authorHandle: string;
  checkerHandle: string;
  round: number;
  reviewedSha: string;
  blockers: ReviewBlocker[];
  suggestions: string[];
}

export interface MergeGatePayload extends Pick<
  MergePreviewResult,
  'targetBranch' | 'targetHead' | 'candidateSha' | 'diffStat' | 'checks' | 'mainDirty' | 'mainDirtyOverlap'
> {
  type: 'merge_preview';
  status: 'ready' | 'stale' | 'merged' | 'conflict';
  mergedSha?: string | null;
}

export interface QuotaBlockedGatePayload extends DecisionOwner {
  type: 'quota_blocked';
  status: 'pending' | 'resolved';
  seatId: SeatId;
  seatHandle: string;
  backend: BackendKind;
  modelId: string;
  resetsAt: EpochMs | null;
  reason: string;
  decision?: 'wait' | 'switched' | 'superseded';
  resolution?: string;
  receiptSeq?: BoardSeq;
  decidedAt?: EpochMs;
  retryAttemptedAt?: EpochMs;
}

export type QuotaBlockedPayload = QuotaBlockedGatePayload;

export type GatePayload = QuotaBlockedPayload | StaffingProposalPayload | ReviewEscalationPayload | MergeGatePayload | AskUserGatePayload;

/** A dispute row displays the board body. The durable blocker snapshot is used by arbitration. */
export interface DisputePayload extends Placement<{ task: true } | { assignment: AssignmentId }> {
  type: 'dispute';
}

/** Ping-pong circuit breaker notice (stored through the gate table today). */

export type GateEventPayload = (GatePayload | DisputePayload) & { links?: Links; severity?: Severity };

export type GateEventType = GateEventPayload['type'];
