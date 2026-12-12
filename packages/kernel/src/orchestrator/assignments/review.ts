import type { Assignment, AssignmentState, ReviewBlocker, ReviewVerdict } from '@swarmide/shared';
import { KernelError } from '../../errors';

export interface RawBlockerInput {
  file?: unknown;
  line?: unknown;
  repro?: unknown;
  why?: unknown;
}
export interface SanitizedReview {
  blockers: ReviewBlocker[];
  suggestions: string[];
  demotedCount: number;
}
export interface VerdictTransition {
  effectiveVerdict: 'approve' | 'changes_requested';
  nextState: AssignmentState;
  escalated: boolean;
}

export function sanitizeReviewFindings(
  rawBlockers: readonly (RawBlockerInput | null)[] = [],
  rawSuggestions: readonly unknown[] = [],
): SanitizedReview {
  const blockers: ReviewBlocker[] = [];
  const suggestions = rawSuggestions.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
  let demotedCount = 0;
  for (const b of rawBlockers) {
    if (!b || typeof b !== 'object') continue;
    const file = typeof b.file === 'string' ? b.file.trim() : '';
    const line = typeof b.line === 'number' && Number.isInteger(b.line) && b.line > 0 ? b.line : null;
    const repro = typeof b.repro === 'string' ? b.repro.trim() : '';
    const why = typeof b.why === 'string' ? b.why.trim() : '';
    const missing = [
      ...(!file ? ['file'] : []),
      ...(line === null ? ['line'] : []),
      ...(!repro ? ['repro'] : []),
      ...(!why ? ['why'] : []),
    ];
    if (missing.length > 0) {
      demotedCount++;
      const parts = [file ? `${file}${line ? `:${line}` : ''}` : null, why || null, repro ? `repro: ${repro}` : null].filter(Boolean);
      suggestions.push(`[降级为建议·缺 ${missing.join('/')}] ${parts.join(' — ') || '(空阻断项)'}`);
    } else blockers.push({ file, line: line!, repro, why });
  }
  return { blockers, suggestions, demotedCount };
}

export function evaluateVerdictTransition(
  reviewRound: number,
  requestedVerdict: 'approve' | 'changes_requested',
  validBlockers: ReviewBlocker[],
  maxRounds = 3,
): VerdictTransition {
  if (requestedVerdict === 'changes_requested' && !validBlockers.length)
    throw new KernelError(
      'bad_request',
      '退回须提供至少一项有效 blockers（file、正整数 line、repro、why）。请补齐后重试；仅有建议时用 approve 和 suggestions。',
    );
  if (requestedVerdict === 'approve') return { effectiveVerdict: 'approve', nextState: 'accepted', escalated: false };
  return reviewRound >= maxRounds
    ? { effectiveVerdict: 'changes_requested', nextState: 'arbitrating', escalated: true }
    : { effectiveVerdict: 'changes_requested', nextState: 'changes_requested', escalated: false };
}

export function collectReviewBlockers(verdicts: ReviewVerdict[]): ReviewBlocker[] {
  const findings = verdicts.filter(({ verdict }) => verdict === 'changes_requested').flatMap(({ blockers }) => blockers);
  return [...new Map(findings.map((f) => [JSON.stringify([f.file, f.line, f.repro, f.why]), f])).values()];
}

export function hasApprovalQuorum(assignment: Assignment, verdicts: ReviewVerdict[]): boolean {
  if (!assignment.deliverySha || assignment.reviewRound < 1 || assignment.checkerSeatIds.length === 0) return false;
  const approved = new Set(
    verdicts
      .filter(
        (v) =>
          v.assignmentId === assignment.id &&
          v.round === assignment.reviewRound &&
          v.reviewedSha === assignment.deliverySha &&
          v.verdict === 'approve' &&
          v.checkerSeatId !== assignment.seatId,
      )
      .map((v) => v.checkerSeatId),
  );
  return assignment.checkerSeatIds.every((id) => approved.has(id));
}
