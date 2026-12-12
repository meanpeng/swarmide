import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { BoardEvent, BoardSeq, KernelTurnId, SeatId, TurnSummary } from '@swarmide/shared';
import { makeBoardEvent } from '../../test/componentTestHelpers';
import { fixtureTurnSummaries, fixtureAssignments } from '../../test/fixtures/contractV5';
import { groupTimelineItems, isImportantNotice, isEmptyAgentMessage } from './mainline';
import { requestActivity } from './requestActivity';
import { RequestProgress } from './RequestProgress';
import { buildFlatTimelineRows, findFlatRowIndexBySeq } from './virtualRows';
import { minimapEntries, currentRequest } from './TurnMinimap';

const lead = 'lead' as SeatId,
  dev = 'dev' as SeatId;
const from = { kind: 'seat', seatId: lead } as const;
const turn = (seq: number, id = seq, stop = 'end_turn') =>
  makeBoardEvent({
    seq,
    kind: 'agent_message',
    from,
    kernelTurnId: ('k' + id) as KernelTurnId,
    payload: { type: 'turn_message', hasSteps: true, parts: [], turnEnd: { stopReason: stop, durationMs: 1200 } },
  });
const summary = (id: number, answer: number | null = null): TurnSummary => ({
  ...fixtureTurnSummaries[0]!,
  seatId: lead,
  kernelTurnId: ('k' + id) as KernelTurnId,
  answerSeq: answer as BoardSeq | null,
});
const check = (seq: number, status = 'passed') =>
  makeBoardEvent({ seq, kind: 'system', payload: { type: 'integration_check_result', results: [{ status }] } });
const user = (seq: number) => makeBoardEvent({ seq, kind: 'user_message', body: '问题' + seq });
const group = (events: BoardEvent[], summaries: TurnSummary[] = []) => requestActivity(groupTimelineItems(events, lead), summaries, lead);

describe('request activity', () => {
  it('retains the lead introduction and answer, folding internal turns, directed replies and passed checks once', () => {
    const intro = makeBoardEvent({ seq: 2, from, kind: 'agent_message', kernelTurnId: 'k3' as KernelTurnId, body: '分工' });
    const directed = makeBoardEvent({
      seq: 5,
      from,
      to: [dev],
      kind: 'agent_message',
      kernelTurnId: 'k6' as KernelTurnId,
      body: '内部指令',
    });
    const events = [user(1), intro, turn(3), check(4), directed, turn(6), turn(7), check(8), turn(9), user(10)];
    const summaries = [summary(3, 2), summary(6, 5), summary(7), summary(9, 9)];
    const items = group(events, summaries);
    expect(items.map((i) => i.type)).toEqual(['event', 'turn', 'activity', 'turn', 'event']);
    expect(items[2]).toMatchObject({ members: [dev], checks: 2, turns: 2, seqs: [4, 5, 6, 7, 8] });
    expect(
      group(
        events.map((e) => ({ ...e, body: '异常 #123' })),
        summaries,
      ).map((i) => i.type),
    ).toEqual(items.map((i) => i.type));
    const closed = buildFlatTimelineRows(items, events, new Set());
    expect(findFlatRowIndexBySeq(closed, 6)).toBe(2);
    const open = buildFlatTimelineRows(items, events, new Set([-4]));
    expect(open[findFlatRowIndexBySeq(open, 6)!]?.kind).toBe('turn');
    expect(open.flatMap((row) => row.seqs)).toEqual(events.map((e) => e.seq));
    const nav = minimapEntries(events, lead);
    expect(nav[0]?.assistantText).toBe('分工');
    expect(currentRequest(nav, open, 2)).toBe(0);
    expect(currentRequest(nav, open, open.length - 1)).toBe(1);
  });
  it('keeps failures, questions, user boundaries and turns missing summaries visible', () => {
    const failure = check(3, 'timed_out');
    const gate = makeBoardEvent({ seq: 5, kind: 'gate', payload: { type: 'ask_user', status: 'pending' } });
    expect(isImportantNotice(failure)).toBe(true);
    expect(isImportantNotice(check(1))).toBe(false);
    expect(
      isEmptyAgentMessage(
        makeBoardEvent({ kind: 'agent_message', payload: { type: 'turn_message', hasSteps: false, turnEnd: { stopReason: 'error' } } }),
      ),
    ).toBe(false);
    expect(
      group([check(1), user(2), failure, check(4), gate, turn(6), turn(7, 7, 'interrupted')], [summary(7)]).map((i) => i.type),
    ).toEqual(['activity', 'event', 'event', 'activity', 'event', 'turn', 'turn']);
  });
  it('refreshes assignment status in place as work finishes', () => {
    const a = { ...fixtureAssignments[0]!, state: 'in_review' as const, authorSeatId: dev };
    const items = group([
      makeBoardEvent({ seq: 1, kind: 'handoff', to: [dev], payload: { type: 'assign', anchor: { assignment: a.id } } }),
      check(2),
    ]);
    const activity = items[0];
    if (activity?.type !== 'activity') throw Error('expected activity');
    const props = { activity, handleOf: () => '开发', open: false, toggle: () => undefined };
    const view = render(<RequestProgress {...props} assignments={new Map([[a.id, a]])} />);
    const button = screen.getByRole('button');
    expect(button).toHaveTextContent('@开发');
    expect(button).toHaveTextContent('审查中');
    view.rerender(<RequestProgress {...props} assignments={new Map([[a.id, { ...a, state: 'accepted' }]])} />);
    expect(screen.getByRole('button')).toBe(button);
    expect(button).not.toHaveTextContent('审查中');
    expect(button).toHaveTextContent('1 次交付检查通过');
  });
});
