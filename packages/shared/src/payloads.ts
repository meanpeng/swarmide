import type { BackendKind, BoardSeq, EpochMs, SeatId } from './core';
import type { FieldRecord, ReviewBlocker } from './domain';
import type { ReviewEscalationDecision, StaffingRow } from './rpc';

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
  askerSeatId?: SeatId;
  askerHandle?: string;
  multiSelect?: boolean;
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
  | ReviewEscalationPayload | MergeGatePayload | FieldRecordGatePayload | AskUserGatePayload;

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
    case 'field_record': {
      const r = payload.record;
      const m = rec(r) ? r.metrics : null;
      return rec(r) && str(r.id) && str(r.seatHandle) && str(r.summary) && typeof r.confirmedByUser === 'boolean' && rec(m) &&
        numNull(m.reviewRounds) && numNull(m.blockersRaised) && numNull(m.blockersUpheld) && numNull(m.wallMinutes) && numNull(m.outputTokens)
        ? (payload as unknown as FieldRecordGatePayload) : null;
    }
    case 'quota_blocked':
      if (!str(payload.seatId) || !str(payload.seatHandle) || !str(payload.backend) || !str(payload.modelId) ||
        !optStr(payload.resolution) || (payload.status !== 'pending' && payload.status !== 'resolved')) return null;
      return {
        ...(payload as unknown as QuotaBlockedGatePayload),
        resetsAt: typeof payload.resetsAt === 'number' && Number.isFinite(payload.resetsAt) ? payload.resetsAt : null,
        reason: str(payload.reason) ? payload.reason : '',
      };
    case 'ask_user': {
      if (!str(payload.question) || !payload.question.trim()) return null;
      const options = Array.isArray(payload.options) ? payload.options.filter((i): i is string => str(i) && i.trim().length > 0) : [];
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
      return {
        type: 'ask_user',
        ...(payload.decisionOwner === 'lead' ? { decisionOwner: 'lead' as const } : {}),
        status: payload.status === 'resolved' || answer !== undefined ? 'resolved' : 'pending',
        question: payload.question,
        options,
        ...(askerSeatId !== undefined ? { askerSeatId } : {}),
        ...(seatHandle !== undefined ? { askerHandle: seatHandle } : {}),
        multiSelect: Boolean(payload.multiSelect),
        answer,
        ...(selectedOption !== undefined ? { selectedOption } : {}),
        selectedOptions,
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
