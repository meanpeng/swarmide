import type { BoardSeq, SeatId } from '../core';
import { ASK_USER_RESOLVED_BY, askUserTitle, normalizeAskUserQuestions, parseAskUserAnswers, type AskUserResolvedBy } from '../ask-user';
import type { StaffingRow } from '../decisions';
import type { ReviewBlocker } from '../assignment';
import type { AskUserGatePayload } from './ask-user';
import type { GatePayload, MergeGatePayload, QuotaBlockedGatePayload, ReviewEscalationPayload, StaffingProposalPayload } from './gates';
import type { RosterChangeGatePayload, RosterChangePlanItem, RosterChangeSeatSnapshot } from './roster-change';

const rec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string';
const optStr = (v: unknown): v is string | undefined => v === undefined || str(v);
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(str);
const finNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const numNull = (v: unknown): v is number | null => v === null || finNum(v);
const strNull = (v: unknown): v is string | null => v === null || str(v);
const optStrNull = (v: unknown): boolean => v === undefined || strNull(v);
const validRow = (v: unknown): v is StaffingRow =>
  rec(v) && str(v.handle) && rec(v.charter) && str(v.charter.responsibility) && rec(v.model) &&
  str(v.model.backend) && str(v.model.modelId) && str(v.permission) && (v.access === 'read' || v.access === 'write') && strArr(v.checks) &&
  (v.ephemeral === undefined || typeof v.ephemeral === 'boolean');

const ROSTER_CHANGE_STATUSES = new Set(['pending', 'applying', 'approved', 'rejected', 'superseded']);

const validRosterSnapshot = (v: unknown): v is RosterChangeSeatSnapshot =>
  rec(v) && typeof v.ephemeral === 'boolean' && str(v.permission) && rec(v.model) && str(v.model.backend) && str(v.model.modelId) &&
  str(v.responsibility) && strArr(v.ownedPaths) && strArr(v.forbidden) && strArr(v.checks);

const validRosterPlanItem = (v: unknown): v is RosterChangePlanItem =>
  rec(v) && (v.kind === 'patch' || v.kind === 'dismiss') && str(v.seatId) && str(v.handle) &&
  typeof v.ephemeral === 'boolean' && (v.scope === 'task' || v.scope === 'workspace') &&
  strArr(v.changesSummary) && Array.isArray(v.affectedTasks) &&
  v.affectedTasks.every((t) => rec(t) && str(t.taskId) && str(t.title) && typeof t.idleCopy === 'boolean' && optStr(t.seatId)) &&
  validRosterSnapshot(v.before) && (v.after === undefined || validRosterSnapshot(v.after));

const validBlocker = (v: unknown): v is ReviewBlocker =>
  rec(v) && str(v.file) && str(v.repro) && str(v.why) && (v.line === undefined || numNull(v.line));

export function parseGatePayload(payload: unknown): GatePayload | null {
  if (!rec(payload)) return null;
  switch (payload.type) {
    case 'staffing_proposal':
      return Array.isArray(payload.rows) && payload.rows.every(validRow) && optStr(payload.rationale) &&
        (payload.status === 'pending' || payload.status === 'approved' || payload.status === 'rejected')
        ? (payload as unknown as StaffingProposalPayload) : null;
    case 'roster_change':
      return str(payload.status) && ROSTER_CHANGE_STATUSES.has(payload.status) && str(payload.rationale) && optStr(payload.resolution) &&
        strArr(payload.seatIds) && Array.isArray(payload.items) && payload.items.length > 0 && payload.items.every(validRosterPlanItem)
        ? (payload as unknown as RosterChangeGatePayload) : null;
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
