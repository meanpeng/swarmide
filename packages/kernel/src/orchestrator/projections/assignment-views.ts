import type { Assignment, AssignmentId, AssignmentRound, AssignmentView, BoardSeq, ReviewVerdict, SeatId, TaskId } from '@swarmide/shared';
import type { Store } from '../../db/store';
import { collectReviewBlockers, hasApprovalQuorum } from '../assignments/review';

interface RoundFacts {
  view: AssignmentRound;
  checkerSeatIds: SeatId[];
  verdicts: ReviewVerdict[];
}

const emptyRound = (round: number, at: number): AssignmentRound => ({
  round,
  requestSeq: null,
  deliverySha: null,
  verdict: null,
  verdictSeq: null,
  blockers: 0,
  earlierBlockers: 0,
  suggestions: 0,
  at,
});

/**
 * Assignment timeline links to immutable board facts and reads effective review findings from workflow state.
 */
export function buildAssignmentViews(
  store: Store,
  taskId: TaskId,
  source: Assignment[] | ReadonlySet<AssignmentId> = store.workflow.assignmentsOf(taskId),
): AssignmentView[] {
  const ids = Array.isArray(source) ? undefined : source;
  const assignments = Array.isArray(source) ? source : store.workflow.assignmentsByIds(taskId, source);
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
  for (const ev of store.board.collabEvents(taskId, ids)) {
    const { assignmentId, round, seq, createdAt } = ev;
    if (!assignmentId) continue;
    if (ev.kind === 'handoff') {
      if (ev.type === 'assign' && !handoffSeq.has(assignmentId)) handoffSeq.set(assignmentId, seq);
      continue;
    }
    if (round === null) continue;
    const facts = roundOf(assignmentId, round, createdAt);
    facts.view.at = createdAt;
    if (ev.kind === 'review_request') {
      facts.checkerSeatIds = ev.to;
      facts.view.requestSeq = seq;
      facts.view.deliverySha = ev.deliverySha;
    } else facts.view.verdictSeq = seq;
  }

  const verdicts = store.workflow.verdictsOfTask(taskId, ids);
  for (const verdict of verdicts) {
    const round = rounds.get(verdict.assignmentId)?.get(verdict.round);
    if (round && round.view.deliverySha === verdict.reviewedSha) round.verdicts.push(verdict);
  }
  return assignments.map((a) => {
    const list = [...(rounds.get(a.id)?.values() ?? [])]
      .map(({ view, checkerSeatIds, verdicts }) => {
        const checkers = view.round === a.reviewRound ? a.checkerSeatIds : checkerSeatIds;
        const assigned = verdicts.filter((v) => checkers.includes(v.checkerSeatId));
        view.blockers = collectReviewBlockers(assigned).length;
        view.suggestions = assigned.reduce((count, v) => count + v.suggestions.length, 0);
        const quorum = hasApprovalQuorum(
          { ...a, checkerSeatIds: checkers, reviewRound: view.round, deliverySha: view.deliverySha },
          assigned,
        );
        view.verdict = assigned.some((v) => v.verdict === 'changes_requested') ? 'changes_requested' : quorum ? 'approve' : null;
        return view;
      })
      .sort((x, y) => x.round - y.round);
    let totalBlockers = 0;
    for (const round of list) {
      round.earlierBlockers = totalBlockers;
      totalBlockers += round.blockers;
    }
    return {
      taskId,
      id: a.id,
      title: a.title,
      authorSeatId: a.seatId,
      checkerSeatIds: [...a.checkerSeatIds],
      state: a.state,
      reviewRound: a.reviewRound,
      handoffSeq: handoffSeq.get(a.id) ?? null,
      rounds: list,
      totalBlockers,
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
    };
  });
}
