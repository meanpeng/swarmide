/**
 * Model résumé (人才库实测画像) contracts.
 *
 * Layers:
 * - L1 FieldRecord: one empirical record per (task, seat model segment, evaluator), carrying kernel-computed metrics.
 * - L2 ProfileSliceMetrics: aggregates recomputed on read from confirmed L1 records, keyed by
 *   profileKey = `${backend}::${canonicalModelId}` and sliced by (effort, roleCategory).
 * - L3 ProfileClaim: structured strengths / weaknesses / cautions / observations, changed only through a
 *   user-approved `profile_update_proposal` gate and versioned in revisions.
 * SQLite is the single source of truth; roster.md only mirrors two kernel-managed blocks.
 */
import type { BackendKind, BoardSeq, CandidateId, Effort, EpochMs, FieldRecordId, SeatId, TaskId } from './core';
import type { ReviewPanelStats } from './metrics';

export type RoleCategory = 'impl' | 'review' | 'design' | 'verify' | 'debug' | 'lead';
export const ROLE_CATEGORIES: readonly RoleCategory[] = ['impl', 'review', 'design', 'verify', 'debug', 'lead'];
export const ROLE_CATEGORY_LABEL: Readonly<Record<RoleCategory, string>> = {
  impl: '实现', review: '审查', design: '设计', verify: '验证', debug: '排障', lead: '主控',
};

export type FieldRecordStatus = 'draft' | 'confirmed' | 'ignored' | 'revoked';
export type FieldRecordEvaluator = 'lead' | 'user';
/** `mixed_switch`: the seat switched model in the middle of one delivery; kept as L1 but excluded from L2 rate denominators. */
export type AttributionQuality = 'clean' | 'mixed_switch' | 'legacy';
export type FieldRecordConfounder = 'spec_change' | 'env_infra' | 'quota_limit' | 'merge_conflict';
export const FIELD_RECORD_CONFOUNDERS: readonly FieldRecordConfounder[] = ['spec_change', 'env_infra', 'quota_limit', 'merge_conflict'];

export type ProfileClaimKind = 'strengths' | 'weaknesses' | 'cautions' | 'observations';
export const PROFILE_CLAIM_KINDS: readonly ProfileClaimKind[] = ['strengths', 'weaknesses', 'cautions', 'observations'];
export const PROFILE_CLAIM_LIMITS: Readonly<Record<ProfileClaimKind, number>> = { strengths: 4, weaknesses: 4, cautions: 3, observations: 3 };
export const PROFILE_CLAIM_KIND_LABEL: Readonly<Record<ProfileClaimKind, string>> = { strengths: '擅长', weaknesses: '短板', cautions: '慎用', observations: '观察' };
export const PROFILE_LIMITS = {
  CLAIM_MAX_LEN: 60,
  SUMMARY_MAX_LEN: 160,
  /** observation → stable requires evidence from at least this many distinct tasks. */
  STABLE_MIN_DISTINCT_TASKS: 2,
  /** Claims without new evidence for this long are reported as stale. */
  STALE_AFTER_MS: 90 * 24 * 60 * 60 * 1000,
  MAX_RECORDS_PER_SUBMIT: 12,
} as const;

/** Stored claim status; `stale` is derived on read from `lastEvidenceAt`. */
export type ProfileClaimStoredStatus = 'observation' | 'stable' | 'archived';
export type ProfileClaimStatus = ProfileClaimStoredStatus | 'stale';
export type ProfileScopeNote = '单项目验证' | '跨项目验证';

export interface ModelSegment {
  id: string;
  taskId: TaskId;
  seatId: SeatId;
  backend: BackendKind;
  modelId: string;
  effort: Effort | null;
  profileKey: string;
  reason: 'hire' | 'switch' | 'legacy';
  startedAt: EpochMs;
  endedAt: EpochMs | null;
}

export interface FieldRecord {
  id: FieldRecordId;
  candidateId: CandidateId;
  taskId: TaskId | null;
  seatHandle: string;
  summary: string;
  metrics: {
    reviewRounds: number | null;
    blockersRaised: number | null;
    /** Raised minus auto-demoted, arbitrated and waived blockers (waived are reported separately). */
    blockersUpheld: number | null;
    wallMinutes: number | null;
    outputTokens: number | null;
  } & FieldRecordMetricsV2;
  /** Mirrors `status === 'confirmed'` (kept for older clients). */
  confirmedByUser: boolean;
  createdAt: EpochMs;
  status?: FieldRecordStatus;
  /** `${backend}::${canonicalModelId}` of the model segment that actually did the work. */
  profileKey?: string | null;
  backend?: BackendKind | null;
  modelId?: string | null;
  effort?: Effort | null;
  roleCategory?: RoleCategory | null;
  seatId?: SeatId | null;
  segmentId?: string | null;
  evaluator?: FieldRecordEvaluator | null;
  attributionQuality?: AttributionQuality;
  confounders?: FieldRecordConfounder[];
  /** Generalized task label used in global mirrors (role category + short task hash; never the raw title). */
  taskLabel?: string | null;
  /** Immutable logical task grouping key preserved when `taskId` is cleared (e.g. v2->v3 offline migration). */
  taskGroupKey?: string | null;
  batchSeq?: BoardSeq | null;
  decidedAt?: EpochMs | null;
  revokedAt?: EpochMs | null;
}

export interface FieldRecordMetricsV2 {
  /** Deliveries (assignments) cleanly completed within this model segment. */
  deliveries?: number | null;
  /** Deliveries that involved a mid-delivery model switch (excluded from L2 rate denominators without dropping clean deliveries). */
  mixedDeliveries?: number | null;
  firstPassDeliveries?: number | null;
  /** Resubmissions caused by review feedback, excluding integration-conflict resubmissions. */
  qualityReworkRounds?: number | null;
  integrationConflictRounds?: number | null;
  /** Blockers dropped by the kernel for missing required fields before they were recorded. */
  blockersAutoDemoted?: number | null;
  /** Blockers demoted by lead arbitration. */
  blockersArbitrated?: number | null;
  /** Blockers waived by an escalation decision; reported separately, outside the upheld-rate denominator. */
  blockersWaived?: number | null;
  verdictsGiven?: number | null;
  reportsDone?: number | null;
  /** Sum of actual turn execution spans in this segment; null when no turn history exists. */
  activeWorkMinutes?: number | null;
}

export interface ProfileSliceMetrics {
  effort: Effort | null;
  roleCategory: RoleCategory;
  records: number;
  distinctTasks: number;
  /** Records excluded from rate denominators because of a mid-delivery model switch. */
  mixedExcluded: number;
  deliveries: number;
  firstPassDeliveries: number;
  /** Deliveries counted for rework (excludes records with confounders). */
  reworkDeliveries: number;
  qualityReworkRounds: number;
  blockersRaised: number;
  blockersUpheld: number;
  blockersWaived: number;
  verdictsGiven: number;
  activeWorkMinutes: number | null;
}

/** Objective observations from model execution segments, independent of submitted field records. */
export interface ProfileExecutionSlice {
  effort: Effort | null;
  roleCategory: RoleCategory;
  segments: number;
  firstReview: { passed: number; total: number };
  firstReviewByPanel: ReviewPanelStats[];
  qualityReworkRounds: number;
  activeWorkMinutes: number | null;
  output: { tokens: number; reportedTurns: number; finishedTurns: number } | null;
}

export interface ProfileClaim {
  id: string;
  profileKey: string;
  kind: ProfileClaimKind;
  text: string;
  status: ProfileClaimStatus;
  evidenceRecordIds: FieldRecordId[];
  distinctTasks: number;
  scopeNote: ProfileScopeNote | null;
  lastEvidenceAt: EpochMs | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface ProfilePrior {
  name: string;
  strengths: string;
  weaknesses: string;
}

export type ProfileConfidence = 'none' | 'low' | 'medium' | 'high';

export interface ModelProfileSummary {
  profileKey: string;
  backend: BackendKind;
  canonicalModelId: string;
  confidence: ProfileConfidence;
  totals: { records: number; distinctTasks: number; distinctProjects: number; mixedExcluded: number };
  slices: ProfileSliceMetrics[];
  claims: ProfileClaim[];
  prior: ProfilePrior | null;
  latestRev: number;
  updatedAt: EpochMs | null;
}

export interface ProfileRevisionInfo {
  rev: number;
  actor: 'user' | 'lead' | 'kernel';
  note: string;
  taskId: TaskId | null;
  proposalSeq: BoardSeq | null;
  claimCount: number;
  createdAt: EpochMs;
}

export interface ModelProfileDetail extends ModelProfileSummary {
  execution?: ProfileExecutionSlice[];
  recentRecords: FieldRecord[];
  revisions: ProfileRevisionInfo[];
}

export interface RosterMirrorStatus {
  path: string;
  state: 'synced' | 'dirty' | 'conflict';
  conflictDetectedAt: EpochMs | null;
  message: string | null;
}

export interface TalentProfileListResult {
  profiles: ModelProfileSummary[];
  mirror: RosterMirrorStatus;
}

export type ProfileUpdateOp =
  | { op: 'add'; kind: ProfileClaimKind; text: string; evidenceRecordIds: FieldRecordId[]; promote?: boolean }
  | { op: 'update'; claimId: string; text?: string; evidenceRecordIds?: FieldRecordId[] }
  | { op: 'promote'; claimId: string; evidenceRecordIds?: FieldRecordId[] }
  | { op: 'archive'; claimId: string };

export interface ProfileUpdateDiffLine {
  op: ProfileUpdateOp['op'];
  kind: ProfileClaimKind;
  before: string | null;
  after: string | null;
  statusBefore: ProfileClaimStatus | null;
  statusAfter: ProfileClaimStatus | null;
}

export interface FieldRecordListParams {
  /** Default: confirmed only (drafts / ignored / revoked never leak to global consumers). */
  status?: FieldRecordStatus | 'all';
  taskId?: TaskId;
  profileKey?: string;
}

export type FieldRecordBatchDecision = 'confirm_all' | 'ignore_all';

export interface FieldRecordBatchItemDecision {
  recordId: FieldRecordId;
  action: 'confirm' | 'ignore';
  summary?: string;
}

/** Optimistic concurrency guard: exact draft set and summaries the user actually reviewed before deciding. */
export interface ExpectedFieldRecordDraft {
  recordId: FieldRecordId;
  summary: string;
}

export interface FieldRecordBatchDecisionResult {
  gateSeq: BoardSeq;
  confirmed: FieldRecord[];
  ignored: FieldRecord[];
}

export interface FieldRecordRevokeResult {
  revoked: FieldRecord[];
  affectedProfiles: string[];
}

export interface ProfileProposalDecisionResult {
  gateSeq: BoardSeq;
  decision: 'approve' | 'reject';
  profileKey: string;
  rev: number | null;
  claims: ProfileClaim[];
}

export interface ProfileRollbackResult {
  profileKey: string;
  rev: number;
  restoredFromRev: number;
  claims: ProfileClaim[];
}

export interface RosterMirrorResolveResult {
  mirror: RosterMirrorStatus;
  imported: number;
  skipped: string[];
}

export interface TalentUpdatedEvent {
  reason: 'records' | 'claims' | 'mirror';
  profileKeys: string[];
}

// ---- Board payloads ----

export interface FieldRecordBatchGatePayload {
  type: 'field_record_batch';
  status: 'pending' | 'resolved';
  records: FieldRecord[];
  decidedAt?: EpochMs;
}

/** Full-access mode: L1 records were confirmed automatically; the UI may offer a one-click undo. */
export interface FieldRecordAutoConfirmedPayload {
  type: 'field_record_auto_confirmed';
  recordIds: FieldRecordId[];
  records: Array<Pick<FieldRecord, 'id' | 'seatHandle' | 'summary' | 'profileKey' | 'effort' | 'roleCategory'>>;
  undo: { method: 'fieldRecord/revoke'; params: { recordIds: FieldRecordId[] } };
  revokedAt?: EpochMs;
}

export interface ProfileUpdateProposalPayload {
  type: 'profile_update_proposal';
  status: 'pending' | 'approved' | 'rejected';
  profileKey: string;
  /** Revision of the profile when the proposal was drafted; approval fails with conflict if the profile has moved on. */
  baseRev?: number;
  rationale: string;
  ops: ProfileUpdateOp[];
  diff: ProfileUpdateDiffLine[];
  evidenceRecordIds: FieldRecordId[];
  decidedAt?: EpochMs;
  appliedRev?: number;
}
