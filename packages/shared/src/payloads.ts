import type { BackendKind, BoardSeq, EpochMs, SeatId } from './core';
import type { FieldRecord, ReviewBlocker } from './domain';
import type { ReviewEscalationDecision, StaffingRow } from './rpc';
import { ASK_USER_RESOLVED_BY, askUserTitle, normalizeAskUserQuestions, parseAskUserAnswers, type AskUserQuestion, type AskUserQuestionAnswer, type AskUserResolvedBy } from './ask-user';
import type { FieldRecordBatchGatePayload, ProfileUpdateProposalPayload } from './talent';

export interface DecisionOwner {
  decisionOwner?: 'lead';
}

export interface StaffingProposalPayload extends DecisionOwner {
  type: 'staffing_proposal';
  status: 'pending' | 'approved' | 'rejected';
  rationale?: string;
  rows: StaffingRow[];
}

export interface BrainstormProposalItem {
  id: string;
  seatId: SeatId;
  handle: string;
  backend: BackendKind;
  modelId: string;
  title: string;
  summary: string;
  pros: string[];
  tradeoffs: string[];
  status: 'drafting' | 'submitted';
}

export interface BrainstormPayload {
  type: 'brainstorm';
  status: 'collecting' | 'ready' | 'selected';
  topic: string;
  selectedProposalId?: string;
  proposals: BrainstormProposalItem[];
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

export interface MergeGatePayload {
  type: 'merge_preview';
  status: 'ready' | 'stale' | 'merged' | 'conflict';
  targetBranch: string;
  targetHead: string;
  candidateSha: string;
  diffStat: string;
  checks: { name: string; ok: boolean | null }[];
  mainDirty?: boolean;
  mainDirtyOverlap?: string[];
  mergedSha?: string | null;
}

export interface FieldRecordGatePayload {
  type: 'field_record';
  record: FieldRecord;
}

export interface AskUserGatePayload extends DecisionOwner {
  type: 'ask_user';
  status: 'pending' | 'resolved';
  question: string;
  options: string[];
  /** 规范化后的问题列表（旧版单题归一为 1 题）；`question`/`options`/`multiSelect` 保留首题以兼容旧消费方。 */
  questions?: AskUserQuestion[];
  askerSeatId?: SeatId;
  askerHandle?: string;
  multiSelect?: boolean;
  /** 自动按推荐项执行的时间；null 表示未启用或已暂停/取消。 */
  autoResolveAt?: EpochMs | null;
  timeoutSeconds?: number;
  timeoutPaused?: boolean;
  resolvedBy?: AskUserResolvedBy;
  answers?: AskUserQuestionAnswer[];
  answer?: string;
  selectedOption?: string | null;
  selectedOptions?: string[];
  decidedAt?: EpochMs;
  receiptSeq?: BoardSeq;
  answeredAt?: EpochMs;
  answerSeq?: BoardSeq;
  seatHandle?: string;
}

export interface AskUserAnswerPayload {
  type: 'ask_user_answer';
  gateSeq: BoardSeq;
  answer: string;
  selectedOption: string | null;
  askerSeatId: SeatId;
  answers?: AskUserQuestionAnswer[];
  resolvedBy?: AskUserResolvedBy;
}

export interface KernelAskUserGatePayload extends AskUserGatePayload {
  askerSeatId: SeatId;
  askerHandle: string;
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
  | QuotaBlockedPayload | StaffingProposalPayload | BrainstormPayload
  | ReviewEscalationPayload | MergeGatePayload | FieldRecordGatePayload | AskUserGatePayload
  | FieldRecordBatchGatePayload | ProfileUpdateProposalPayload;

const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown): v is string | undefined => v === undefined || str(v);
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(str);
const numNull = (v: unknown): v is number | null => v === null || (typeof v === 'number' && Number.isFinite(v));

const validRow = (v: unknown): v is StaffingRow =>
  rec(v) && str(v.handle) && rec(v.charter) && str(v.charter.responsibility) && rec(v.model) &&
  str(v.model.backend) && str(v.model.modelId) && str(v.permission) && (v.access === 'read' || v.access === 'write') && strArr(v.checks);

const validBrainstorm = (v: unknown): v is BrainstormProposalItem =>
  rec(v) && str(v.id) && str(v.handle) && str(v.backend) && str(v.modelId) && str(v.title) && str(v.summary) && strArr(v.pros) && strArr(v.tradeoffs);

const validBlocker = (v: unknown): v is ReviewBlocker =>
  rec(v) && str(v.file) && str(v.repro) && str(v.why) && (v.line === undefined || numNull(v.line));

const strNull = (v: unknown): v is string | null => v === null || str(v);
const optStrNull = (v: unknown): boolean => v === undefined || strNull(v);
const optNumNull = (v: unknown): boolean => v === undefined || numNull(v);
const CLAIM_KINDS = new Set(['strengths', 'weaknesses', 'cautions', 'observations']);
const CLAIM_STATUSES = new Set(['observation', 'stable', 'archived', 'stale']);
const RECORD_STATUSES = new Set(['draft', 'confirmed', 'ignored', 'revoked']);
const BACKENDS = new Set(['claude-code', 'codex', 'antigravity']);
const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const ROLE_CATS = new Set(['impl', 'review', 'design', 'verify', 'debug', 'lead']);
const EVALUATORS = new Set(['lead', 'user']);
const ATTR_QUALS = new Set(['clean', 'mixed_switch', 'legacy']);
const CONFOUNDERS = new Set(['spec_change', 'env_infra', 'quota_limit', 'merge_conflict']);

const validFieldRecord = (r: unknown): r is FieldRecord => {
  const m = rec(r) ? r.metrics : null;
  if (!(
    rec(r) && str(r.id) && str(r.candidateId) && strNull(r.taskId) && str(r.seatHandle) && str(r.summary) &&
    typeof r.confirmedByUser === 'boolean' && typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) &&
    rec(m) &&
    numNull(m.reviewRounds) && numNull(m.blockersRaised) && numNull(m.blockersUpheld) && numNull(m.wallMinutes) && numNull(m.outputTokens)
  )) return false;
  // Validate optional extended FieldRecordMetricsV2 fields when present.
  for (const k of ['deliveries', 'mixedDeliveries', 'firstPassDeliveries', 'qualityReworkRounds', 'integrationConflictRounds', 'blockersAutoDemoted', 'blockersArbitrated', 'blockersWaived', 'verdictsGiven', 'brainstormDrafts', 'reportsDone', 'activeWorkMinutes']) {
    if (!optNumNull(m[k])) return false;
  }
  // Validate optional extended FieldRecord fields when present so UI consumers can trust the parsed type.
  if (r.status !== undefined && (!str(r.status) || !RECORD_STATUSES.has(r.status))) return false;
  if (!optStrNull(r.profileKey) || !optStrNull(r.modelId) || !optStrNull(r.seatId) || !optStrNull(r.segmentId) || !optStrNull(r.taskLabel)) return false;
  if (r.effort !== undefined && r.effort !== null && (!str(r.effort) || !EFFORTS.has(r.effort))) return false;
  if (r.backend !== undefined && r.backend !== null && (!str(r.backend) || !BACKENDS.has(r.backend))) return false;
  if (r.roleCategory !== undefined && r.roleCategory !== null && (!str(r.roleCategory) || !ROLE_CATS.has(r.roleCategory))) return false;
  if (r.evaluator !== undefined && r.evaluator !== null && (!str(r.evaluator) || !EVALUATORS.has(r.evaluator))) return false;
  if (r.attributionQuality !== undefined && (!str(r.attributionQuality) || !ATTR_QUALS.has(r.attributionQuality))) return false;
  if (r.confounders !== undefined && (!strArr(r.confounders) || !r.confounders.every((c) => CONFOUNDERS.has(c)))) return false;
  if (!optNumNull(r.batchSeq) || !optNumNull(r.decidedAt) || !optNumNull(r.revokedAt)) return false;
  return true;
};

const validProfileOp = (v: unknown): boolean => {
  if (!rec(v) || !str(v.op)) return false;
  switch (v.op) {
    case 'add': return str(v.kind) && CLAIM_KINDS.has(v.kind) && str(v.text) && strArr(v.evidenceRecordIds) && (v.promote === undefined || typeof v.promote === 'boolean');
    case 'update': return str(v.claimId) && (v.text === undefined || str(v.text)) && (v.evidenceRecordIds === undefined || strArr(v.evidenceRecordIds));
    case 'promote': return str(v.claimId) && (v.evidenceRecordIds === undefined || strArr(v.evidenceRecordIds));
    case 'archive': return str(v.claimId);
    default: return false;
  }
};

const validProfileDiff = (v: unknown): boolean =>
  rec(v) && str(v.op) && (v.op === 'add' || v.op === 'update' || v.op === 'promote' || v.op === 'archive') &&
  str(v.kind) && CLAIM_KINDS.has(v.kind) && strNull(v.before) && strNull(v.after) &&
  (v.statusBefore === null || (str(v.statusBefore) && CLAIM_STATUSES.has(v.statusBefore))) &&
  (v.statusAfter === null || (str(v.statusAfter) && CLAIM_STATUSES.has(v.statusAfter)));

export function parseGatePayload(payload: unknown): GatePayload | null {
  if (!rec(payload)) return null;
  switch (payload.type) {
    case 'staffing_proposal':
      return Array.isArray(payload.rows) && payload.rows.every(validRow) && optStr(payload.rationale) &&
        (payload.status === 'pending' || payload.status === 'approved' || payload.status === 'rejected')
        ? (payload as unknown as StaffingProposalPayload) : null;
    case 'brainstorm':
      return str(payload.topic) && optStr(payload.selectedProposalId) && Array.isArray(payload.proposals) && payload.proposals.every(validBrainstorm)
        ? (payload as unknown as BrainstormPayload) : null;
    case 'review_escalation':
      return str(payload.assignmentId) && str(payload.authorHandle) && str(payload.checkerHandle) &&
        typeof payload.round === 'number' && Number.isFinite(payload.round) && str(payload.reviewedSha) &&
        optStr(payload.resolution) && Array.isArray(payload.blockers) && payload.blockers.every(validBlocker) && strArr(payload.suggestions)
        ? (payload as unknown as ReviewEscalationPayload) : null;
    case 'merge_preview':
      return str(payload.targetBranch) && str(payload.targetHead) && str(payload.candidateSha) && str(payload.diffStat) &&
        Array.isArray(payload.checks) && payload.checks.every((c) => rec(c) && str(c.name) && (c.ok === null || typeof c.ok === 'boolean')) &&
        (payload.mainDirty === undefined || typeof payload.mainDirty === 'boolean') &&
        (payload.mainDirtyOverlap === undefined || strArr(payload.mainDirtyOverlap)) &&
        (payload.mergedSha === undefined || payload.mergedSha === null || str(payload.mergedSha))
        ? (payload as unknown as MergeGatePayload) : null;
    case 'field_record':
      return validFieldRecord(payload.record) ? (payload as unknown as FieldRecordGatePayload) : null;
    case 'field_record_batch':
      return Array.isArray(payload.records) && payload.records.every(validFieldRecord) &&
        (payload.status === 'pending' || payload.status === 'resolved')
        ? (payload as unknown as FieldRecordBatchGatePayload) : null;
    case 'profile_update_proposal':
      return str(payload.profileKey) && str(payload.rationale) &&
        (payload.baseRev === undefined || (typeof payload.baseRev === 'number' && Number.isSafeInteger(payload.baseRev) && payload.baseRev >= 0)) &&
        Array.isArray(payload.ops) && payload.ops.every(validProfileOp) &&
        Array.isArray(payload.diff) && payload.diff.every(validProfileDiff) &&
        strArr(payload.evidenceRecordIds) &&
        (payload.status === 'pending' || payload.status === 'approved' || payload.status === 'rejected')
        ? (payload as unknown as ProfileUpdateProposalPayload) : null;
    case 'quota_blocked':
      if (!str(payload.seatId) || !str(payload.seatHandle) || !str(payload.backend) || !str(payload.modelId) ||
        !optStr(payload.resolution) || (payload.status !== 'pending' && payload.status !== 'resolved')) return null;
      return {
        ...(payload as unknown as QuotaBlockedGatePayload),
        resetsAt: typeof payload.resetsAt === 'number' && Number.isFinite(payload.resetsAt) ? payload.resetsAt : null,
        reason: str(payload.reason) ? payload.reason : '',
      };
    case 'ask_user': {
      const questions = normalizeAskUserQuestions(payload as { questions?: unknown; question?: unknown; options?: unknown; multiSelect?: unknown });
      const question = str(payload.question) && payload.question.trim() ? payload.question : questions[0] ? askUserTitle(questions) : null;
      if (question === null || !questions.length) return null;
      const topOptions = Array.isArray(payload.options) ? payload.options.filter((i): i is string => str(i) && i.trim().length > 0) : [];
      const options = topOptions.length ? topOptions : questions[0]!.options;
      const answer = str(payload.answer) && payload.answer.trim() ? payload.answer : undefined;
      const selectedOption = str(payload.selectedOption) ? payload.selectedOption : payload.selectedOption === null ? null : undefined;
      const selectedOptions = str(payload.selectedOption)
        ? [payload.selectedOption]
        : Array.isArray(payload.selectedOptions) ? payload.selectedOptions.filter(str) : undefined;
      const decidedAt = typeof payload.decidedAt === 'number' ? payload.decidedAt : typeof payload.answeredAt === 'number' ? payload.answeredAt : undefined;
      const receiptSeq = typeof payload.receiptSeq === 'number'
        ? (payload.receiptSeq as BoardSeq) : typeof payload.answerSeq === 'number' ? (payload.answerSeq as BoardSeq) : undefined;
      const seatHandle = str(payload.askerHandle) ? payload.askerHandle : str(payload.seatHandle) ? payload.seatHandle : undefined;
      const askerSeatId = str(payload.askerSeatId) ? (payload.askerSeatId as SeatId) : undefined;
      const resolvedBy = (ASK_USER_RESOLVED_BY as readonly unknown[]).includes(payload.resolvedBy) ? (payload.resolvedBy as AskUserResolvedBy) : undefined;
      const answers = parseAskUserAnswers(payload.answers);
      const autoResolveAt = typeof payload.autoResolveAt === 'number' && Number.isFinite(payload.autoResolveAt) ? payload.autoResolveAt
        : payload.autoResolveAt === null ? null : undefined;
      const timeoutSeconds = typeof payload.timeoutSeconds === 'number' && Number.isFinite(payload.timeoutSeconds) ? payload.timeoutSeconds : undefined;
      return {
        type: 'ask_user',
        ...(payload.decisionOwner === 'lead' ? { decisionOwner: 'lead' as const } : {}),
        status: payload.status === 'resolved' || answer !== undefined || resolvedBy !== undefined ? 'resolved' : 'pending',
        question,
        options,
        questions,
        ...(askerSeatId !== undefined ? { askerSeatId } : {}),
        ...(seatHandle !== undefined ? { askerHandle: seatHandle } : {}),
        multiSelect: Boolean(payload.multiSelect) || questions[0]!.multiSelect === true,
        answer,
        ...(selectedOption !== undefined ? { selectedOption } : {}),
        selectedOptions,
        ...(answers !== undefined ? { answers } : {}),
        ...(resolvedBy !== undefined ? { resolvedBy } : {}),
        ...(autoResolveAt !== undefined ? { autoResolveAt } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        ...(payload.timeoutPaused === true ? { timeoutPaused: true } : {}),
        ...(decidedAt !== undefined ? { decidedAt } : {}),
        ...(receiptSeq !== undefined ? { receiptSeq } : {}),
        answeredAt: decidedAt,
        answerSeq: receiptSeq,
        seatHandle,
      };
    }
    default:
      return null;
  }
}
