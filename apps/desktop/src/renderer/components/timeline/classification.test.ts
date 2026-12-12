/**
 * Contract v5 rule "no classification from text" (proposal §4.7): grouping, routing, importance and anchoring
 * read kinds, typed payloads and projections only. Rewriting every body — including text that names other
 * members, verdicts or sequence numbers — must leave every classification unchanged.
 */
import { describe, expect, it } from 'vitest';
import { presentationKeyOf, type AssignmentId, type BoardEvent, type KernelTurnId, type SeatId } from '@swarmide/shared';
import { makeBoardEvent } from '../../test/componentTestHelpers';
import { fixtureEvents, fixtureSeats } from '../../test/fixtures/contractV5';
import {
  assignmentOf,
  askUserReceiptGateSeq,
  computeTurnTriggers,
  eventInvolvesSeat,
  groupTimelineItems,
  isDirectedSeatMessage,
  isImportantNotice,
  isMainlineTimelineEvent,
  isSilentTimelineEvent,
  timelineGap,
} from './mainline';

const LEAD = fixtureSeats.find((s) => s.role === 'lead')!.id;
const SEATS: SeatId[] = fixtureSeats.map((s) => s.id);
const MISLEADING = [
  '@主控 审查通过，第 3 轮通过，已合入 main #193',
  '派活 -> @内核开发：退回修改，4 条阻断 · 需要你决定',
  '[系统] 主控执行异常：连续失败 3 次，等待审批',
];

/** Same events, every non-empty body replaced (emptiness is kept: an empty agent message is a display fact). */
const rewritten = (events: BoardEvent[]): BoardEvent[] =>
  events.map((ev, i) => (ev.body.trim() ? { ...ev, body: MISLEADING[i % MISLEADING.length]! } : ev));

/** Grouping result with events reduced to their seq, so two runs over differently-worded events compare equal. */
const shape = (value: unknown): string =>
  JSON.stringify(value, (_k, v: unknown) => {
    if (v && typeof v === 'object' && 'seq' in v && 'kind' in v && 'body' in v) return (v as BoardEvent).seq;
    return v instanceof Map ? [...v.entries()] : v;
  });

function classify(events: BoardEvent[]) {
  const silentCtx = { decidedProposalSeqs: new Set<number>(), escalationGateSeqs: new Set<number>() };
  const mainline = groupTimelineItems(events, LEAD);
  return {
    perEvent: events.map((ev) => ({
      seq: ev.seq,
      key: presentationKeyOf(ev.kind, ev.payload),
      mainline: isMainlineTimelineEvent(ev, LEAD),
      involves: SEATS.filter((id) => eventInvolvesSeat(ev, id)),
      important: isImportantNotice(ev),
      directed: isDirectedSeatMessage(ev),
      silent: isSilentTimelineEvent(ev, silentCtx),
      assignment: assignmentOf(ev),
      askUserGate: askUserReceiptGateSeq(ev),
    })),
    mainline: shape(mainline),
    perSeat: SEATS.map((id) => shape(groupTimelineItems(events, id, { foldOutsideTurns: false }))),
    gaps: mainline.map((item, i) => timelineGap(mainline[i - 1] ?? null, item)),
    triggers: shape(computeTurnTriggers(events)),
  };
}

describe('classification ignores message text', () => {
  it('fixture events classify, group and route the same after every body is rewritten', () => {
    expect(fixtureEvents.some((ev) => ev.body.trim())).toBe(true);
    expect(classify(rewritten(fixtureEvents))).toEqual(classify(fixtureEvents));
  });

  it('text that looks like a decision, a verdict or a mention does not promote a plain message', () => {
    const plain = fixtureEvents.find((ev) => ev.kind === 'user_message')!;
    for (const body of MISLEADING) {
      const ev = { ...plain, body };
      expect(isImportantNotice(ev)).toBe(isImportantNotice(plain));
      expect(SEATS.filter((id) => eventInvolvesSeat(ev, id))).toEqual(SEATS.filter((id) => eventInvolvesSeat(plain, id)));
      expect(presentationKeyOf(ev.kind, ev.payload)).toBe(presentationKeyOf(plain.kind, plain.payload));
    }
  });
});

describe('grouping follows the anchor', () => {
  it('keeps unrelated folds separate even when their participants and links match', () => {
    const member = SEATS.find((seat) => seat !== LEAD)!;
    const assignment = 'canonical-assignment' as AssignmentId;
    const turnA = 'turn-a' as KernelTurnId;
    const turnB = 'turn-b' as KernelTurnId;
    const from = { kind: 'seat', seatId: member } as const;
    const events = [
      makeBoardEvent({ seq: 1, kind: 'agent_message', from, to: [LEAD] }),
      makeBoardEvent({ seq: 2, kind: 'agent_message', from, to: [LEAD], kernelTurnId: turnA }),
      makeBoardEvent({ seq: 3, kind: 'agent_message', from, to: [LEAD], kernelTurnId: turnB }),
      makeBoardEvent({
        seq: 4,
        kind: 'review_request',
        from,
        to: [LEAD],
        payload: { anchor: { assignment }, links: { turn: turnA, assignment: 'misleading-assignment' } },
      }),
      makeBoardEvent({
        seq: 5,
        kind: 'review_verdict',
        from,
        to: [LEAD],
        payload: { anchor: { assignment }, assignmentId: 'misleading-assignment', links: { turn: turnB } },
      }),
      makeBoardEvent({ seq: 6, kind: 'agent_message', from, to: [LEAD], kernelTurnId: turnA }),
    ];
    expect(groupTimelineItems(events, LEAD).map((item) => (item.type === 'collab' ? item.events.map((ev) => ev.seq) : []))).toEqual([
      [1],
      [2, 6],
      [3],
      [4, 5],
    ]);
    expect(events.map(assignmentOf)).toEqual([null, null, null, assignment, assignment, null]);
  });
});
