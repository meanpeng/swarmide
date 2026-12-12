import type { BoardSeq, SeatId } from '../core';
import { ASK_USER_RESOLVED_BY, normalizeAskUserQuestions, parseAskUserAnswers, type AskUserResolvedBy } from '../ask-user';
import type { StaffingRow } from '../decisions';
import type { ReviewBlocker } from '../assignment';
import type { AskUserGatePayload } from './ask-user';
import type { GatePayload, MergeGatePayload, QuotaBlockedGatePayload, ReviewEscalationPayload, StaffingProposalPayload } from './gates';

const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown): v is string | undefined => v === undefined || str(v);
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(str);
const finNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numNull = (v: unknown): v is number | null => v === null || finNum(v);
const strNull = (v: unknown): v is string | null => v === null || str(v);
const optStrNull = (v: unknown): boolean => v === undefined || strNull(v);
const validRow = (v: unknown): v is StaffingRow =>
  rec(v) &&
  str(v.handle) &&
  rec(v.charter) &&
  str(v.charter.responsibility) &&
  rec(v.model) &&
  str(v.model.backend) &&
  str(v.model.modelId) &&
  (v.access === 'read' || v.access === 'write') &&
  strArr(v.checks) &&
  (v.ephemeral === undefined || typeof v.ephemeral === 'boolean');

const validBlocker = (v: unknown): v is ReviewBlocker =>
  rec(v) && str(v.file) && str(v.repro) && str(v.why) && (v.line === undefined || numNull(v.line));

export function parseGatePayload(payload: unknown): GatePayload | null {
  if (!rec(payload)) return null;
  switch (payload.type) {
    case 'staffing_proposal':
      return Array.isArray(payload.rows) &&
        payload.rows.every(validRow) &&
        optStr(payload.rationale) &&
        (payload.status === 'pending' || payload.status === 'approved' || payload.status === 'rejected')
        ? (payload as unknown as StaffingProposalPayload)
        : null;
    case 'review_escalation':
      return str(payload.assignmentId) &&
        str(payload.authorHandle) &&
        str(payload.checkerHandle) &&
        finNum(payload.round) &&
        str(payload.reviewedSha) &&
        optStr(payload.resolution) &&
        Array.isArray(payload.blockers) &&
        payload.blockers.every(validBlocker) &&
        strArr(payload.suggestions)
        ? (payload as unknown as ReviewEscalationPayload)
        : null;
    case 'merge_preview':
      return str(payload.targetBranch) &&
        str(payload.targetHead) &&
        str(payload.candidateSha) &&
        str(payload.diffStat) &&
        Array.isArray(payload.checks) &&
        payload.checks.every((c) => rec(c) && str(c.name) && (c.ok === null || typeof c.ok === 'boolean')) &&
        (payload.mainDirty === undefined || typeof payload.mainDirty === 'boolean') &&
        (payload.mainDirtyOverlap === undefined || strArr(payload.mainDirtyOverlap)) &&
        optStrNull(payload.mergedSha)
        ? (payload as unknown as MergeGatePayload)
        : null;
    case 'quota_blocked':
      if (
        !str(payload.seatId) ||
        !str(payload.seatHandle) ||
        !str(payload.backend) ||
        !str(payload.modelId) ||
        !optStr(payload.resolution) ||
        (payload.status !== 'pending' && payload.status !== 'resolved')
      )
        return null;
      return {
        ...(payload as unknown as QuotaBlockedGatePayload),
        resetsAt: finNum(payload.resetsAt) ? payload.resetsAt : null,
        reason: str(payload.reason) ? payload.reason : '',
      };
    case 'ask_user': {
      const questions = normalizeAskUserQuestions(payload.questions);
      if (!questions.length) return null;
      const out: AskUserGatePayload = { type: 'ask_user', status: payload.status === 'resolved' ? 'resolved' : 'pending', questions };
      if (payload.decisionOwner === 'lead') out.decisionOwner = 'lead';
      if (str(payload.askerSeatId)) out.askerSeatId = payload.askerSeatId as SeatId;
      if (str(payload.askerHandle)) out.askerHandle = payload.askerHandle;
      const answers = parseAskUserAnswers(payload.answers);
      if (answers !== undefined) out.answers = answers;
      if (str(payload.resolution) && payload.resolution.trim()) out.resolution = payload.resolution;
      if ((ASK_USER_RESOLVED_BY as readonly unknown[]).includes(payload.resolvedBy))
        out.resolvedBy = payload.resolvedBy as AskUserResolvedBy;
      if (finNum(payload.autoResolveAt) || payload.autoResolveAt === null) out.autoResolveAt = payload.autoResolveAt;
      if (finNum(payload.timeoutSeconds)) out.timeoutSeconds = payload.timeoutSeconds;
      if (payload.timeoutPaused === true) out.timeoutPaused = true;
      if (finNum(payload.decidedAt)) out.decidedAt = payload.decidedAt;
      if (finNum(payload.receiptSeq)) out.receiptSeq = payload.receiptSeq as BoardSeq;
      return out;
    }
    default:
      return null;
  }
}
