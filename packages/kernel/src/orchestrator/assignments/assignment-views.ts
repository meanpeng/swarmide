import type { AssignmentId, AssignmentRound, AssignmentView, BoardRecord, BoardSeq, ReviewVerdict, SeatId, TaskId } from '@swarmide/shared';
import type { Store } from '../../db/store';
import { preparationOf } from './delivery-verification';
import { collectReviewBlockers, hasApprovalQuorum } from './review';

interface RequestPayload { assignmentId?: string; round?: number; deliverySha?: string | null; verification?: { preparedSeq?: number } }
interface HandoffPayload { type?: string; assignmentId?: string }
interface RoundFacts { view: AssignmentRound; checkerSeatIds: SeatId[]; verdicts: ReviewVerdict[] }

const emptyRound = (round: number, at: number): AssignmentRound => ({
  round, preparedSeq: null, requestSeq: null, deliverySha: null, verdict: null, verdictSeq: null, blockers: 0, suggestions: 0, at,
});

/**
 * Assignment timeline links to immutable board facts and reads effective review findings from workflow state.
 */
export function buildAssignmentViews(store: Store, taskId: TaskId): AssignmentView[] {
  const assignments = store.workflow.assignmentsOf(taskId);
  if (assignments.length === 0) return [];
  const handoffSeq = new Map<string, BoardSeq>();
  const rounds = new Map<string, Map<number, RoundFacts>>();
  const roundOf = (id: string, round: number, at: number) => {
    let byRound = rounds.get(id);
    if (!byRound) rounds.set(id, (byRound = new Map()));
    let r = byRound.get(round);
    if (!r) byRound.set(round, (r = { view: emptyRound(round, at), checkerSeatIds: [], verdicts: [] }));
    return r;
  };
  for (const ev of store.board.collabEvents(taskId)) apply(ev);

  function apply(ev: BoardRecord) {
    const prepared = preparationOf(ev);
    if (prepared) {
      const r = roundOf(prepared.assignmentId, prepared.round, ev.createdAt).view;
      r.preparedSeq = ev.seq;
      r.deliverySha = prepared.deliverySha;
      r.at = ev.createdAt;
      return;
    }
    if (ev.kind === 'handoff') {
      const p = ev.payload as HandoffPayload | null;
      if (p?.type === 'assign' && p.assignmentId && !handoffSeq.has(p.assignmentId)) handoffSeq.set(p.assignmentId, ev.seq);
      return;
    }
    if (ev.kind === 'review_request') {
      const p = ev.payload as RequestPayload | null;
      if (!p?.assignmentId || typeof p.round !== 'number') return;
      const facts = roundOf(p.assignmentId, p.round, ev.createdAt);
      facts.checkerSeatIds = ev.to;
      const r = facts.view;
      r.requestSeq = ev.seq;
      r.deliverySha = p.deliverySha ?? null;
      r.preparedSeq = typeof p.verification?.preparedSeq === 'number' ? (p.verification.preparedSeq as BoardSeq) : null;
      r.at = ev.createdAt;
      return;
    }
    if (ev.kind === 'review_verdict') {
      const v = ev.payload as ReviewVerdict | null;
      if (!v?.assignmentId || typeof v.round !== 'number') return;
      const r = roundOf(v.assignmentId, v.round, ev.createdAt).view;
      r.verdictSeq = ev.seq;
      r.at = ev.createdAt;
    }
  }

  for (const verdict of store.workflow.verdictsOfTask(taskId)) {
    const round = rounds.get(verdict.assignmentId)?.get(verdict.round);
    if (round && round.view.deliverySha === verdict.reviewedSha) round.verdicts.push(verdict);
  }
  return assignments.map((a) => {
    const list = [...(rounds.get(a.id)?.values() ?? [])].map(({ view, checkerSeatIds, verdicts }) => {
      const checkers = view.round === a.reviewRound ? a.checkerSeatIds : checkerSeatIds;
      const assigned = verdicts.filter((v) => checkers.includes(v.checkerSeatId));
      view.blockers = collectReviewBlockers(assigned).length;
      view.suggestions = assigned.reduce((count, v) => count + v.suggestions.length, 0);
      const quorum = hasApprovalQuorum({ ...a, checkerSeatIds: checkers, reviewRound: view.round, deliverySha: view.deliverySha }, assigned);
      view.verdict = assigned.some((v) => v.verdict === 'changes_requested') ? 'changes_requested' : quorum ? 'approve' : null;
      return view;
    }).sort((x, y) => x.round - y.round);
    return {
      taskId,
      id: a.id as AssignmentId,
      title: a.title,
      authorSeatId: a.seatId,
      checkerSeatIds: [...a.checkerSeatIds],
      state: a.state,
      reviewRound: a.reviewRound,
      handoffSeq: handoffSeq.get(a.id) ?? null,
      rounds: list,
      totalBlockers: list.reduce((n, r) => n + r.blockers, 0),
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    };
  });
}
