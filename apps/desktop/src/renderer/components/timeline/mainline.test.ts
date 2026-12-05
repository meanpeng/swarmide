import { describe, expect, it } from 'vitest';
import type {
  AbsPath,
  BoardEvent,
  BoardSeq,
  ExperienceId,
  ExperienceSystemEventPayload,
  SeatId,
  TaskId,
} from '@swarmide/shared';
import {
  groupTimelineItems,
  isExperienceRecordedEvent,
  isMainlineTimelineEvent,
  parseExperienceRecordedEvent,
} from './mainline';

const LEAD_ID = 'seat_lead' as SeatId;
const MEMBER_ID = 'seat_dev' as SeatId;
const TASK_ID = 'tsk_1' as TaskId;

function makeEvent(
  partial: Omit<Partial<BoardEvent>, 'seq'> & { seq: number; kind: BoardEvent['kind'] },
): BoardEvent {
  return {
    taskId: TASK_ID,
    seq: partial.seq as BoardSeq,
    kind: partial.kind,
    from: partial.from ?? { kind: 'kernel' },
    to: partial.to ?? [],
    body: partial.body ?? '',
    refs: partial.refs ?? [],
    fromSnapshot: partial.fromSnapshot ?? null,
    payload: partial.payload ?? null,
    turnId: partial.turnId ?? null,
    createdAt: partial.createdAt ?? partial.seq * 1000,
  };
}

function makeExperienceEvent(
  seq: number,
  overrides: Partial<ExperienceSystemEventPayload> = {},
): BoardEvent {
  const payload: ExperienceSystemEventPayload = {
    type: 'experience_recorded',
    action: 'created',
    entryId: 'exp_01' as ExperienceId,
    projectDir: '/tmp/demo-repo' as AbsPath,
    scope: 'seat',
    seatHandle: 'ui-core',
    category: 'pitfall',
    title: '切换工作区时必须校验请求序号防竞态',
    actorSeatId: MEMBER_ID,
    actorHandle: 'ui-core',
    ...overrides,
  };
  return makeEvent({
    seq,
    kind: 'system',
    body: `已沉淀经验：${payload.title}`,
    payload,
  });
}

describe('parseExperienceRecordedEvent & mainline placement', () => {
  it('parses valid created / updated / expired experience_recorded system events', () => {
    const created = makeExperienceEvent(1, { action: 'created' });
    expect(isExperienceRecordedEvent(created)).toBe(true);
    expect(parseExperienceRecordedEvent(created)).toEqual({
      type: 'experience_recorded',
      action: 'created',
      entryId: 'exp_01',
      projectDir: '/tmp/demo-repo',
      scope: 'seat',
      seatHandle: 'ui-core',
      category: 'pitfall',
      title: '切换工作区时必须校验请求序号防竞态',
      actorSeatId: MEMBER_ID,
      actorHandle: 'ui-core',
    });

    const sharedUndone = makeExperienceEvent(2, {
      action: 'updated',
      scope: 'shared',
      seatHandle: null,
      category: 'convention',
      undone: true,
      undoneAt: 1700000005000,
    });
    const parsed = parseExperienceRecordedEvent(sharedUndone);
    expect(parsed).not.toBeNull();
    expect(parsed?.scope).toBe('shared');
    expect(parsed?.seatHandle).toBeNull();
    expect(parsed?.undone).toBe(true);
    expect(parsed?.undoneAt).toBe(1700000005000);

    const expired = makeExperienceEvent(3, {
      action: 'expired',
      category: 'playbook',
      before: { title: 'legacy-unvalidated' } as unknown as ExperienceSystemEventPayload['before'],
    });
    const parsedExpired = parseExperienceRecordedEvent(expired);
    expect(parsedExpired?.action).toBe('expired');
    expect(parsedExpired && 'before' in parsedExpired).toBe(false);
  });

  it('returns null for non-system events or malformed payloads', () => {
    expect(
      parseExperienceRecordedEvent(
        makeEvent({
          seq: 1,
          kind: 'agent_message',
          payload: makeExperienceEvent(1).payload,
        }),
      ),
    ).toBeNull();

    expect(
      parseExperienceRecordedEvent(
        makeEvent({
          seq: 2,
          kind: 'system',
          payload: { type: 'auto_approval_summary', sandboxTotal: 2 },
        }),
      ),
    ).toBeNull();

    // Missing required entryId
    expect(
      parseExperienceRecordedEvent(
        makeEvent({
          seq: 3,
          kind: 'system',
          payload: {
            type: 'experience_recorded',
            action: 'created',
            projectDir: '/tmp/repo',
            scope: 'shared',
            seatHandle: null,
            category: 'convention',
            title: 'test',
            actorSeatId: LEAD_ID,
            actorHandle: '主控',
          },
        }),
      ),
    ).toBeNull();

    // Invalid action / category
    expect(
      parseExperienceRecordedEvent(
        makeEvent({
          seq: 4,
          kind: 'system',
          payload: {
            ...(makeExperienceEvent(4).payload as Record<string, unknown>),
            action: 'deleted',
          },
        }),
      ),
    ).toBeNull();

    expect(
      parseExperienceRecordedEvent(
        makeEvent({
          seq: 5,
          kind: 'system',
          payload: {
            ...(makeExperienceEvent(5).payload as Record<string, unknown>),
            category: 'unknown',
          },
        }),
      ),
    ).toBeNull();
  });

  it('keeps experience_recorded system events on the mainline and never folds them into collab groups', () => {
    const handoff = makeEvent({
      seq: 1,
      kind: 'handoff',
      from: { kind: 'seat', seatId: LEAD_ID },
      to: [MEMBER_ID],
      body: '[派活 -> @ui-core] 接入经验状态层',
    });
    const expEv = makeExperienceEvent(2);
    const reviewReq = makeEvent({
      seq: 3,
      kind: 'review_request',
      from: { kind: 'seat', seatId: MEMBER_ID },
      to: [LEAD_ID],
      body: '提交第 1 轮审查',
    });

    expect(isMainlineTimelineEvent(handoff, LEAD_ID)).toBe(false);
    expect(isMainlineTimelineEvent(expEv, LEAD_ID)).toBe(true);
    expect(isMainlineTimelineEvent(reviewReq, LEAD_ID)).toBe(false);

    const grouped = groupTimelineItems([handoff, expEv, reviewReq], LEAD_ID);
    expect(grouped).toHaveLength(3);
    expect(grouped[0]).toMatchObject({ type: 'collab', key: 1 });
    expect(grouped[1]).toEqual({ type: 'event', ev: expEv });
    expect(grouped[2]).toMatchObject({ type: 'collab', key: 3 });
  });

  it('folds internal collab system receipts (arbitration, review check, delivery check) off mainline', () => {
    const types = [
      'review_arbitration',
      'review_check_result',
      'delivery_check_prepared',
      'delivery_check_failed',
    ] as const;
    const events = types.map((type, i) =>
      makeEvent({ seq: 10 + i, kind: 'system', body: `receipt ${type}`, payload: { type } }),
    );
    for (const ev of events) {
      expect(isMainlineTimelineEvent(ev, LEAD_ID)).toBe(false);
    }
    const grouped = groupTimelineItems(events, LEAD_ID);
    expect(grouped).toHaveLength(1);
    expect(grouped[0]).toMatchObject({ type: 'collab', key: 10 });
  });
});
