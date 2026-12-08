import type { AssignmentId, BackendKind, BoardSeq, EpochMs, SeatId } from '../core';
import type { ReviewBlocker } from '../assignment';
import type { MergePreviewResult, ReviewEscalationDecision, StaffingRow } from '../decisions';
import type { AskUserGatePayload } from './ask-user';
import type { DecisionOwner } from './gate-state';
import type { RosterChangeGatePayload } from './roster-change';
import type { Links, Severity } from './common';

export interface StaffingProposalPayload extends DecisionOwner {
  type: 'staffing_proposal';
  status: 'pending' | 'approved' | 'rejected';
  rationale?: string;
  rows: StaffingRow[];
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

export interface MergeGatePayload extends Pick<MergePreviewResult, 'targetBranch' | 'targetHead' | 'candidateSha' | 'diffStat' | 'checks' | 'mainDirty' | 'mainDirtyOverlap'> {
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

export type GatePayload =
  | QuotaBlockedPayload | StaffingProposalPayload | RosterChangeGatePayload
  | ReviewEscalationPayload | MergeGatePayload | AskUserGatePayload;

/** Author's dispute of review blockers; lead-owned, shown as a process row under its assignment. */
export interface DisputePayload {
  type: 'dispute';
  item: string;
  reason: string;
  assignmentId: AssignmentId;
  round?: number;
  blockerIndices?: number[];
  disputedBlockers?: ReviewBlocker[];
}

/** Ping-pong circuit breaker notice (stored through the gate table today). */
export interface PingpongPausedPayload {
  type: 'pingpong_paused';
  count: number;
  limit: number;
}

export type GateEventPayload = (GatePayload | DisputePayload | PingpongPausedPayload) & { links?: Links; severity?: Severity };

export type GateEventType = GateEventPayload['type'];
