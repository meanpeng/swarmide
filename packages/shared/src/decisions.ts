/**
 * Decision and merge business types shared by gate payloads, board receipts and RPC results.
 * Kept in a leaf module so payload/board/view modules never import the RPC method tables.
 */
import type { AssignmentId, BoardSeq, ModelRef } from './core';
import type { DiffStats, ReviewCheckResult } from './delivery';
import type { SeatCharter } from './seat';
import type { MemberRoleCategory } from './talent';

export interface MergeVerification {
  scripts: string[];
  status: 'pending' | 'running' | 'passed' | 'failed';
  results: ReviewCheckResult[];
}

export interface MergePreviewResult {
  targetBranch: string;
  targetHead: string;
  candidateSha: string;
  diffStat: string;
  diffStats: DiffStats;
  checks: { name: string; ok: boolean | null }[];
  verification?: MergeVerification;
  mainDirty?: boolean;
  mainDirtyOverlap?: string[];
}

export interface StaffingRow {
  handle: string;
  roleCategory?: MemberRoleCategory;
  charter: SeatCharter;
  model: ModelRef;
  access: 'read' | 'write';
  checks: string[];
  ephemeral?: boolean;
}

/** The user's choice on an assignment in `needs_user`: back to the author, accept as is, or cancel it. */
export type ReviewEscalationDecision = 'reopen' | 'waive' | 'cancel';

export interface ReviewEscalationDecisionPayload {
  type: 'review_escalation_decision';
  gateSeq: BoardSeq;
  assignmentId: AssignmentId;
  decision: ReviewEscalationDecision;
  resolution: string;
}

export interface ReviewEscalationResolution {
  status: 'resolved';
  decision: ReviewEscalationDecision | 'superseded';
  resolution: string;
  receiptSeq?: BoardSeq;
  decidedAt: number;
}

export type CheckpointPhase = 'before' | 'after';
