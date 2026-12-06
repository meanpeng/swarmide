import type { BackendKind, BoardSeq, EpochMs, SeatId } from './core';
import type { FieldRecord, ReviewBlocker } from './domain';
import type { MergePreviewResult, ReviewEscalationDecision, StaffingRow } from './rpc';
import { ASK_USER_RESOLVED_BY, askUserTitle, normalizeAskUserQuestions, parseAskUserAnswers, type AskUserQuestion, type AskUserQuestionAnswer, type AskUserResolvedBy } from './ask-user';
import {
  FIELD_RECORD_CONFOUNDERS, PROFILE_CLAIM_KINDS, ROLE_CATEGORIES,
  type FieldRecordBatchGatePayload, type ProfileUpdateProposalPayload,
} from './talent';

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

export interface MergeGatePayload extends Pick<MergePreviewResult, 'targetBranch' | 'targetHead' | 'candidateSha' | 'diffStat' | 'checks' | 'mainDirty' | 'mainDirtyOverlap'> {
  type: 'merge_preview';
  status: 'ready' | 'stale' | 'merged' | 'conflict';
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
const finNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numNull = (v: unknown): v is number | null => v === null || finNum(v);
const strNull = (v: unknown): v is string | null => v === null || str(v);
const optStrNull = (v: unknown): boolean => v === undefined || strNull(v);
const optNumNull = (v: unknown): boolean => v === undefined || numNull(v);
const inSet = (v: unknown, set: ReadonlySet<string>): v is string => str(v) && set.has(v);
const optEnum = (v: unknown, set: ReadonlySet<string>, nullable = true): boolean =>
  v === undefined || (nullable && v === null) || inSet(v, set);

const validRow = (v: unknown): v is StaffingRow =>
  rec(v) && str(v.handle) && rec(v.charter) && str(v.charter.responsibility) && rec(v.model) &&
  str(v.model.backend) && str(v.model.modelId) && str(v.permission) && (v.access === 'read' || v.access === 'write') && strArr(v.checks);

const validBrainstorm = (v: unknown): v is BrainstormProposalItem =>
  rec(v) && str(v.id) && str(v.handle) && str(v.backend) && str(v.modelId) && str(v.title) && str(v.summary) && strArr(v.pros) && strArr(v.tradeoffs);

const validBlocker = (v: unknown): v is ReviewBlocker =>
  rec(v) && str(v.file) && str(v.repro) && str(v.why) && (v.line === undefined || numNull(v.line));

const CLAIM_KINDS = new Set<string>(PROFILE_CLAIM_KINDS);
const CLAIM_STATUSES = new Set(['observation', 'stable', 'archived', 'stale']);
const RECORD_STATUSES = new Set(['draft', 'confirmed', 'ignored', 'revoked']);
const BACKENDS = new Set(['claude-code', 'codex', 'antigravity']);
const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const ROLE_CATS = new Set<string>(ROLE_CATEGORIES);
const EVALUATORS = new Set(['lead', 'user']);
const ATTR_QUALS = new Set(['clean', 'mixed_switch', 'legacy']);
const CONFOUNDERS = new Set<string>(FIELD_RECORD_CONFOUNDERS);
const METRIC_V2_KEYS = [
  'deliveries', 'mixedDeliveries', 'firstPassDeliveries', 'qualityReworkRounds', 'integrationConflictRounds',
  'blockersAutoDemoted', 'blockersArbitrated', 'blockersWaived', 'verdictsGiven', 'brainstormDrafts', 'reportsDone', 'activeWorkMinutes',
] as const;

const validFieldRecord = (r: unknown): r is FieldRecord => {
  const m = rec(r) ? r.metrics : null;
  if (!(
    rec(r) && str(r.id) && str(r.candidateId) && strNull(r.taskId) && str(r.seatHandle) && str(r.summary) &&
    typeof r.confirmedByUser === 'boolean' && finNum(r.createdAt) && rec(m) &&
    numNull(m.reviewRounds) && numNull(m.blockersRaised) && numNull(m.blockersUpheld) && numNull(m.wallMinutes) && numNull(m.outputTokens)
  )) return false;
  return METRIC_V2_KEYS.every((k) => optNumNull(m[k])) &&
    optEnum(r.status, RECORD_STATUSES, false) &&
    optStrNull(r.profileKey) && optStrNull(r.modelId) && optStrNull(r.seatId) && optStrNull(r.segmentId) && optStrNull(r.taskLabel) &&
    optEnum(r.effort, EFFORTS) && optEnum(r.backend, BACKENDS) && optEnum(r.roleCategory, ROLE_CATS) &&
    optEnum(r.evaluator, EVALUATORS) && optEnum(r.attributionQuality, ATTR_QUALS, false) &&
    (r.confounders === undefined || (strArr(r.confounders) && r.confounders.every((c) => CONFOUNDERS.has(c)))) &&
    optNumNull(r.batchSeq) && optNumNull(r.decidedAt) && optNumNull(r.revokedAt);
};

const validProfileOp = (v: unknown): boolean => {
  if (!rec(v) || !str(v.op)) return false;
  switch (v.op) {
    case 'add': return inSet(v.kind, CLAIM_KINDS) && str(v.text) && strArr(v.evidenceRecordIds) && (v.promote === undefined || typeof v.promote === 'boolean');
    case 'update': return str(v.claimId) && optStr(v.text) && (v.evidenceRecordIds === undefined || strArr(v.evidenceRecordIds));
    case 'promote': return str(v.claimId) && (v.evidenceRecordIds === undefined || strArr(v.evidenceRecordIds));
    case 'archive': return str(v.claimId);
    default: return false;
  }
};

const validProfileDiff = (v: unknown): boolean =>
  rec(v) && (v.op === 'add' || v.op === 'update' || v.op === 'promote' || v.op === 'archive') &&
  inSet(v.kind, CLAIM_KINDS) && strNull(v.before) && strNull(v.after) &&
  optEnum(v.statusBefore, CLAIM_STATUSES) && v.statusBefore !== undefined &&
  optEnum(v.statusAfter, CLAIM_STATUSES) && v.statusAfter !== undefined;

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
        finNum(payload.round) && str(payload.reviewedSha) &&
        optStr(payload.resolution) && Array.isArray(payload.blockers) && payload.blockers.every(validBlocker) && strArr(payload.suggestions)
        ? (payload as unknown as ReviewEscalationPayload) : null;
    case 'merge_preview':
      return str(payload.targetBranch) && str(payload.targetHead) && str(payload.candidateSha) && str(payload.diffStat) &&
        Array.isArray(payload.checks) && payload.checks.every((c) => rec(c) && str(c.name) && (c.ok === null || typeof c.ok === 'boolean')) &&
        (payload.mainDirty === undefined || typeof payload.mainDirty === 'boolean') &&
        (payload.mainDirtyOverlap === undefined || strArr(payload.mainDirtyOverlap)) &&
        optStrNull(payload.mergedSha)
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
        resetsAt: finNum(payload.resetsAt) ? payload.resetsAt : null,
        reason: str(payload.reason) ? payload.reason : '',
      };
    case 'ask_user': {
      const questions = normalizeAskUserQuestions(payload as { questions?: unknown; question?: unknown; options?: unknown; multiSelect?: unknown });
      const question = str(payload.question) && payload.question.trim() ? payload.question : questions[0] ? askUserTitle(questions) : null;
      if (question === null || !questions.length) return null;
      const topOptions = Array.isArray(payload.options) ? payload.options.filter((i): i is string => str(i) && i.trim().length > 0) : [];
      const answer = str(payload.answer) && payload.answer.trim() ? payload.answer : undefined;
      const selectedOption = str(payload.selectedOption) ? payload.selectedOption : payload.selectedOption === null ? null : undefined;
      const decidedAt = typeof payload.decidedAt === 'number' ? payload.decidedAt : typeof payload.answeredAt === 'number' ? payload.answeredAt : undefined;
      const receiptSeq = (typeof payload.receiptSeq === 'number' ? payload.receiptSeq : typeof payload.answerSeq === 'number' ? payload.answerSeq : undefined) as BoardSeq | undefined;
      const seatHandle = str(payload.askerHandle) ? payload.askerHandle : str(payload.seatHandle) ? payload.seatHandle : undefined;
      const resolvedBy = (ASK_USER_RESOLVED_BY as readonly unknown[]).includes(payload.resolvedBy) ? (payload.resolvedBy as AskUserResolvedBy) : undefined;
      const out: AskUserGatePayload = {
        type: 'ask_user',
        status: payload.status === 'resolved' || answer !== undefined || resolvedBy !== undefined ? 'resolved' : 'pending',
        question,
        options: topOptions.length ? topOptions : questions[0]!.options,
        questions,
        multiSelect: Boolean(payload.multiSelect) || questions[0]!.multiSelect === true,
        answer,
        selectedOptions: str(payload.selectedOption) ? [payload.selectedOption] : Array.isArray(payload.selectedOptions) ? payload.selectedOptions.filter(str) : undefined,
        answeredAt: decidedAt,
        answerSeq: receiptSeq,
        seatHandle,
      };
      if (payload.decisionOwner === 'lead') out.decisionOwner = 'lead';
      if (str(payload.askerSeatId)) out.askerSeatId = payload.askerSeatId as SeatId;
      if (seatHandle !== undefined) out.askerHandle = seatHandle;
      if (selectedOption !== undefined) out.selectedOption = selectedOption;
      const answers = parseAskUserAnswers(payload.answers);
      if (answers !== undefined) out.answers = answers;
      if (resolvedBy !== undefined) out.resolvedBy = resolvedBy;
      if (finNum(payload.autoResolveAt) || payload.autoResolveAt === null) out.autoResolveAt = payload.autoResolveAt;
      if (finNum(payload.timeoutSeconds)) out.timeoutSeconds = payload.timeoutSeconds;
      if (payload.timeoutPaused === true) out.timeoutPaused = true;
      if (decidedAt !== undefined) out.decidedAt = decidedAt;
      if (receiptSeq !== undefined) out.receiptSeq = receiptSeq;
      return out;
    }
    default:
      return null;
  }
}
