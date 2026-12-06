import { describe, expect, it } from 'vitest';
import type {
  AbsPath,
  BoardEvent,
  ExperienceId,
  ExperienceRecalledEventPayload,
  ExperienceSystemEventPayload,
  SeatId,
  TaskId,
} from '@swarmide/shared';
import {
  eventInvolvesSeat,
  groupTimelineItems,
  isExperienceRecordedEvent,
  isMainlineTimelineEvent,
  parseExperienceRecalledEvent,
  parseExperienceRecordedEvent,
} from './mainline';
import { makeBoardEvent } from '../../test/componentTestHelpers';

const LEAD_ID = 'seat_lead' as SeatId;
const MEMBER_ID = 'seat_dev' as SeatId;
const TASK_ID = 'tsk_1' as TaskId;

const makeEvent = (partial: Omit<Partial<BoardEvent>, 'seq'> & { seq: number; kind: BoardEvent['kind'] }) =>
  makeBoardEvent({ taskId: TASK_ID, ...partial });

function makeExperienceEvent(seq: number, overrides: Partial<ExperienceSystemEventPayload> = {}): BoardEvent {
  const payload: ExperienceSystemEventPayload = {
    type: 'experience_recorded', action: 'created', entryId: 'exp_01' as ExperienceId,
    projectDir: '/tmp/demo-repo' as AbsPath, scope: 'seat', seatHandle: 'ui-core', category: 'pitfall',
    title: '切换工作区时必须校验请求序号防竞态', actorSeatId: MEMBER_ID, actorHandle: 'ui-core', ...overrides,
  };
  return makeEvent({ seq, kind: 'system', body: `已沉淀经验：${payload.title}`, payload });
}

function makeRecalledEvent(
  seq: number,
  overrides: Partial<ExperienceRecalledEventPayload> & Record<string, unknown> = {},
  partial: Partial<BoardEvent> = {},
): BoardEvent {
  const payload = {
    type: 'experience_recalled', projectDir: '/tmp/demo-repo' as AbsPath, seatId: MEMBER_ID,
    seatHandle: 'ui-core', turnId: 'turn_m1',
    entries: [
      { id: 'exp_a', scope: 'shared', seatHandle: null, category: 'pitfall', title: '切换工作区先校验请求序号', matchedBy: 'path' },
      { id: 'exp_b', scope: 'seat', seatHandle: 'ui-core', category: 'playbook', title: '提审前跑 typecheck', matchedBy: 'fts' },
    ],
    ...overrides,
  };
  return makeEvent({ seq, kind: 'system', body: '已为 @ui-core 主动召回 2 条工作区经验', payload, ...partial });
}

describe('parseExperienceRecordedEvent & mainline placement', () => {
  it('parses valid created / updated / expired experience_recorded system events', () => {
    const created = makeExperienceEvent(1, { action: 'created' });
    expect(isExperienceRecordedEvent(created)).toBe(true);
    expect(parseExperienceRecordedEvent(created)).toEqual({
      type: 'experience_recorded', action: 'created', entryId: 'exp_01', projectDir: '/tmp/demo-repo',
      scope: 'seat', seatHandle: 'ui-core', category: 'pitfall', title: '切换工作区时必须校验请求序号防竞态',
      actorSeatId: MEMBER_ID, actorHandle: 'ui-core',
    });

    const parsed = parseExperienceRecordedEvent(makeExperienceEvent(2, {
      action: 'updated', scope: 'shared', seatHandle: null, category: 'convention', undone: true, undoneAt: 1700000005000,
    }));
    expect(parsed).toMatchObject({ scope: 'shared', seatHandle: null, undone: true, undoneAt: 1700000005000 });

    const parsedExpired = parseExperienceRecordedEvent(makeExperienceEvent(3, {
      action: 'expired', category: 'playbook', before: { title: 'legacy-unvalidated' } as unknown as ExperienceSystemEventPayload['before'],
    }));
    expect(parsedExpired?.action).toBe('expired');
    expect(parsedExpired && 'before' in parsedExpired).toBe(false);
  });

  it.each([
    [
      'non-system event',
      () => makeEvent({ seq: 1, kind: 'agent_message', payload: makeExperienceEvent(1).payload }),
    ],
    [
      'unrelated system payload',
      () => makeEvent({ seq: 2, kind: 'system', payload: { type: 'auto_approval_summary', sandboxTotal: 2 } }),
    ],
    [
      'missing entryId',
      () => {
        const { entryId: _omit, ...withoutEntryId } = makeExperienceEvent(3).payload as unknown as Record<string, unknown>;
        return makeEvent({ seq: 3, kind: 'system', payload: withoutEntryId });
      },
    ],
    [
      'invalid action',
      () => makeEvent({
        seq: 4,
        kind: 'system',
        payload: { ...(makeExperienceEvent(4).payload as Record<string, unknown>), action: 'deleted' },
      }),
    ],
    [
      'invalid category',
      () => makeEvent({
        seq: 5,
        kind: 'system',
        payload: { ...(makeExperienceEvent(5).payload as Record<string, unknown>), category: 'unknown' },
      }),
    ],
  ])('returns null for %s', (_label, build) => {
    expect(parseExperienceRecordedEvent(build())).toBeNull();
  });

  it('folds member seat experience_recorded events into collab groups while keeping shared/lead ones on mainline', () => {
    const handoff = makeEvent({ seq: 1, kind: 'handoff', from: { kind: 'seat', seatId: LEAD_ID }, to: [MEMBER_ID], body: '[派活 -> @ui-core] 接入经验状态层' });
    const memberSeatExp = makeExperienceEvent(2);
    const sharedExp = makeExperienceEvent(4, { scope: 'shared', seatHandle: null });
    const leadExp = makeExperienceEvent(5, { actorSeatId: LEAD_ID, actorHandle: '主控' });
    const reviewReq = makeEvent({ seq: 3, kind: 'review_request', from: { kind: 'seat', seatId: MEMBER_ID }, to: [LEAD_ID], body: '提交第 1 轮审查' });

    expect(isMainlineTimelineEvent(handoff, LEAD_ID)).toBe(false);
    expect(isMainlineTimelineEvent(memberSeatExp, LEAD_ID)).toBe(false);
    expect(isMainlineTimelineEvent(sharedExp, LEAD_ID)).toBe(true);
    expect(isMainlineTimelineEvent(leadExp, LEAD_ID)).toBe(true);
    expect(isMainlineTimelineEvent(reviewReq, LEAD_ID)).toBe(false);

    const grouped = groupTimelineItems([handoff, memberSeatExp, reviewReq], LEAD_ID);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({ type: 'collab', key: 1 });
  });

  it('folds internal collab system receipts (arbitration, review check, delivery check) off mainline', () => {
    const types = ['review_arbitration', 'review_check_result', 'delivery_check_prepared', 'delivery_check_failed'] as const;
    const events = types.map((type, i) => makeEvent({ seq: 10 + i, kind: 'system', body: `receipt ${type}`, payload: { type } }));
    for (const ev of events) expect(isMainlineTimelineEvent(ev, LEAD_ID)).toBe(false);
    const grouped = groupTimelineItems(events, LEAD_ID);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({ type: 'collab', key: 10 });
  });
});

describe('parseExperienceRecalledEvent & mainline placement', () => {
  it('parses a valid experience_recalled payload', () => {
    expect(parseExperienceRecalledEvent(makeRecalledEvent(1))).toEqual({
      type: 'experience_recalled', projectDir: '/tmp/demo-repo', seatId: MEMBER_ID, seatHandle: 'ui-core', turnId: 'turn_m1',
      entries: [
        { id: 'exp_a', scope: 'shared', seatHandle: null, category: 'pitfall', title: '切换工作区先校验请求序号', matchedBy: 'path' },
        { id: 'exp_b', scope: 'seat', seatHandle: 'ui-core', category: 'playbook', title: '提审前跑 typecheck', matchedBy: 'fts' },
      ],
    });
    expect(parseExperienceRecalledEvent(makeRecalledEvent(2, { turnId: undefined }))?.turnId).toBeNull();
  });

  it('drops malformed and duplicate entries, and rejects events with no valid entries', () => {
    const parsed = parseExperienceRecalledEvent(makeRecalledEvent(1, {
      entries: [
        { id: 'exp_a', scope: 'shared', seatHandle: null, category: 'pitfall', title: 'A', matchedBy: 'path' },
        { id: 'exp_a', scope: 'shared', seatHandle: null, category: 'pitfall', title: 'A dup', matchedBy: 'fts' },
        { id: 'exp_bad_match', scope: 'shared', seatHandle: null, category: 'pitfall', title: 'X', matchedBy: 'vector' },
        { id: 'exp_bad_cat', scope: 'shared', seatHandle: null, category: 'unknown', title: 'X', matchedBy: 'path' },
        { id: '', scope: 'shared', seatHandle: null, category: 'pitfall', title: 'X', matchedBy: 'path' },
        null,
      ] as unknown as ExperienceRecalledEventPayload['entries'],
    }));
    expect(parsed?.entries.map((e) => e.id)).toEqual(['exp_a']);
    expect(parsed?.entries[0]?.title).toBe('A');

    for (const bad of [
      makeRecalledEvent(2, { entries: [] }),
      makeRecalledEvent(3, { seatId: '' as SeatId }),
      makeRecalledEvent(4, { entries: 'nope' as unknown as [] }),
      makeRecalledEvent(5, {}, { kind: 'agent_message' }),
      makeEvent({ seq: 99, kind: 'system', payload: { type: 'experience_recorded', entries: [] } }),
    ]) expect(parseExperienceRecalledEvent(bad)).toBeNull();
  });

  it('keeps lead recalls on mainline, folds member recalls into collab, and links them to the recalling seat', () => {
    const leadRecall = makeRecalledEvent(1, { seatId: LEAD_ID, seatHandle: '主控' });
    const memberRecall = makeRecalledEvent(2);
    expect(isMainlineTimelineEvent(leadRecall, LEAD_ID)).toBe(true);
    expect(isMainlineTimelineEvent(memberRecall, LEAD_ID)).toBe(false);
    expect(eventInvolvesSeat(memberRecall, MEMBER_ID)).toBe(true);
    expect(eventInvolvesSeat(memberRecall, LEAD_ID)).toBe(false);

    const grouped = groupTimelineItems([leadRecall, memberRecall], LEAD_ID);
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ type: 'event', ev: { seq: 1 } });
    expect(grouped[1]).toMatchObject({ type: 'collab', key: 2 });
  });
});
