import { describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import type { BoardEvent, BoardSeq, SeatId, TaskId, TurnId, TurnItemEvent } from '@swarmide/shared';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmStore } from './SwarmStore';
import {
  applyBoardTurnMessage,
  applyTurnItemEvent,
  replayTaskStreamsFromSnapshot,
  stripFlushedSegmentFromStream,
  type LiveSeatStream,
} from './streamState';

const TASK = 'task-stream-test' as TaskId;
const SEAT = 'seat-lead' as SeatId;
const TURN = 'turn-1' as TurnId;

function itemEv(partial: Partial<TurnItemEvent> & Pick<TurnItemEvent, 'itemId' | 'itemKind' | 'phase' | 'at'>): TurnItemEvent {
  return {
    taskId: TASK,
    seatId: SEAT,
    kernelTurnId: 'kt_1',
    turnId: TURN,
    ...partial,
  };
}

function segmentBoardEvent(
  flushedItemIds: string[],
  steps: NonNullable<BoardEvent['payload'] extends unknown ? unknown : never>,
  turnId: TurnId = TURN,
): BoardEvent {
  return {
    taskId: TASK,
    seq: 42 as BoardSeq,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: SEAT },
    to: [],
    body: 'segment',
    refs: [],
    fromSnapshot: null,
    payload: { type: 'turn_message', segment: true, flushedItemIds, hasSteps: Boolean(steps), parts: [] },
    turnId,
    kernelTurnId: null,
    createdAt: 2000,
  };
}

describe('Turn/Item streamState lifecycle & exact flushedItemIds deduplication', () => {
  it('assembles thought, text, and tool items across started -> delta -> completed idempotently and resists out-of-order replays', () => {
    let streams: Record<string, LiveSeatStream> = {};

    // Normal thought + text + tool flow
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'thought',
        phase: 'started',
        step: { kind: 'thought', itemId: 'kt_1:1', text: '', startedAt: 100 },
        at: 100,
      }),
    );
    // Duplicate started must not create a second step or wipe accumulated deltas
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:1', itemKind: 'thought', phase: 'delta', delta: '思考A', at: 101 }));
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'thought',
        phase: 'started',
        step: { kind: 'thought', itemId: 'kt_1:1', text: '', startedAt: 100 },
        at: 100,
      }),
    );
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:1', itemKind: 'thought', phase: 'delta', delta: '思考B', at: 102 }));
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'thought',
        phase: 'completed',
        step: { kind: 'thought', itemId: 'kt_1:1', text: '思考A思考B', startedAt: 100, endedAt: 103 },
        at: 103,
      }),
    );
    // Late out-of-order delta after completed must be ignored
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:1', itemKind: 'thought', phase: 'delta', delta: 'STALE', at: 104 }));

    // Out-of-order delta arriving before started for text item
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:2', itemKind: 'text', phase: 'delta', delta: '正文第一段', at: 110 }));
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:2',
        itemKind: 'text',
        phase: 'started',
        step: { kind: 'text', itemId: 'kt_1:2', text: '', startedAt: 109 },
        at: 109,
      }),
    );
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:2',
        itemKind: 'text',
        phase: 'completed',
        step: { kind: 'text', itemId: 'kt_1:2', text: '正文第一段', startedAt: 109, endedAt: 112 },
        at: 112,
      }),
    );

    // Tool lifecycle: started -> delta -> completed -> late delta ignored
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:3',
        itemKind: 'tool',
        phase: 'started',
        at: 120,
        step: {
          kind: 'tool',
          itemId: 'kt_1:3',
          toolCallId: 'tc_1',
          name: 'read_file',
          toolKind: 'read',
          title: 'read_file a.ts',
          status: 'in_progress',
          startedAt: 120,
        },
      }),
    );
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:3',
        itemKind: 'tool',
        phase: 'delta',
        delta: 'part1',
        at: 125,
        step: {
          kind: 'tool',
          itemId: 'kt_1:3',
          toolCallId: 'tc_1',
          name: 'read_file',
          toolKind: 'read',
          title: 'read_file a.ts',
          status: 'in_progress',
          output: 'part1',
          startedAt: 120,
        },
      }),
    );
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:3',
        itemKind: 'tool',
        phase: 'completed',
        at: 140,
        step: {
          kind: 'tool',
          itemId: 'kt_1:3',
          toolCallId: 'tc_1',
          name: 'read_file',
          toolKind: 'read',
          title: 'read_file a.ts',
          status: 'completed',
          output: 'part1\npart2',
          startedAt: 120,
          endedAt: 140,
        },
      }),
    );
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:3',
        itemKind: 'tool',
        phase: 'delta',
        at: 141,
        step: {
          kind: 'tool',
          itemId: 'kt_1:3',
          toolCallId: 'tc_1',
          name: 'read_file',
          toolKind: 'read',
          title: 'read_file a.ts',
          status: 'in_progress',
          output: 'regressed',
          startedAt: 120,
        },
      }),
    );

    // Stale completed event from another kernelTurnId must not disturb current stream
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        kernelTurnId: 'kt_stale',
        itemId: 'kt_stale:9',
        itemKind: 'text',
        phase: 'completed',
        step: { kind: 'text', itemId: 'kt_stale:9', text: '旧回合残余' },
        at: 150,
      }),
    );

    const live = streams[SEAT]!;
    expect(live.steps).toHaveLength(3);
    expect(live.steps.map((s) => s.itemId)).toEqual(['kt_1:1', 'kt_1:2', 'kt_1:3']);
    expect(live.thought).toBe('思考A思考B');
    expect(live.text).toBe('正文第一段');
    expect(live.activeTools).toHaveLength(1);
    expect(live.activeTools[0]?.status).toBe('completed');
    expect(live.activeTools[0]?.output).toBe('part1\npart2');
    expect(live.toolTimings?.tc_1).toEqual({ startedAt: 120, completedAt: 140 });
  });

  it('stripFlushedSegmentFromStream removes ONLY flushedItemIds and never deletes identical repeated text paragraphs', () => {
    const repeatedText = '已收到指令，正在检查依赖状态。';
    let streams: Record<string, LiveSeatStream> = {};
    // Paragraph 1 (kt_1:1)
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'text',
        phase: 'started',
        step: { kind: 'text', itemId: 'kt_1:1', text: '', startedAt: 100 },
        at: 100,
      }),
    );
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:1', itemKind: 'text', phase: 'delta', delta: repeatedText, at: 101 }));
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'text',
        phase: 'completed',
        step: { kind: 'text', itemId: 'kt_1:1', text: repeatedText, startedAt: 100, endedAt: 102 },
        at: 102,
      }),
    );
    // Running tool (kt_1:2)
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:2',
        itemKind: 'tool',
        phase: 'started',
        at: 103,
        step: {
          kind: 'tool',
          itemId: 'kt_1:2',
          toolCallId: 'tc_open',
          name: 'run_command',
          toolKind: 'execute',
          title: 'npm test',
          status: 'in_progress',
          startedAt: 103,
        },
      }),
    );
    // Paragraph 2 (kt_1:3) with IDENTICAL text to Paragraph 1!
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:3',
        itemKind: 'text',
        phase: 'started',
        step: { kind: 'text', itemId: 'kt_1:3', text: '', startedAt: 104 },
        at: 104,
      }),
    );
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:3', itemKind: 'text', phase: 'delta', delta: repeatedText, at: 105 }));

    // Segment flushes ONLY kt_1:1; previously string-prefix matching could mis-strip kt_1:3!
    const segEv = segmentBoardEvent(['kt_1:1'], [{ kind: 'text', itemId: 'kt_1:1', text: repeatedText }]);
    const afterFlush = stripFlushedSegmentFromStream(streams[SEAT]!, segEv);

    expect(afterFlush.steps.map((s) => s.itemId)).toEqual(['kt_1:2', 'kt_1:3']);
    expect(afterFlush.text).toBe(repeatedText);
    expect(afterFlush.activeTools.map((t) => t.toolCallId)).toEqual(['tc_open']);

    // Re-applying the same flush event is idempotent and leaves kt_1:3 completely intact
    const afterReapply = applyBoardTurnMessage({ [SEAT]: afterFlush }, segEv);
    expect(afterReapply[SEAT]!.steps.map((s) => s.itemId)).toEqual(['kt_1:2', 'kt_1:3']);
    expect(afterReapply[SEAT]!.text).toBe(repeatedText);
  });

  it('replay hardening: deduplicates replayed prose delta before completion, blocks flushed item resurrection, and blocks cross-turn stale delta', () => {
    let streams: Record<string, LiveSeatStream> = {};

    // 1) Replaying the same prose delta (same seq) BEFORE completion must NOT double-append
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'text',
        phase: 'started',
        seq: 1,
        step: { kind: 'text', itemId: 'kt_1:1', text: '', startedAt: 100 },
        at: 100,
      }),
    );
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:1', itemKind: 'text', phase: 'delta', seq: 2, delta: '片段A', at: 101 }));
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:1', itemKind: 'text', phase: 'delta', seq: 2, delta: '片段A', at: 101 }));
    streams = applyTurnItemEvent(streams, itemEv({ itemId: 'kt_1:1', itemKind: 'text', phase: 'delta', seq: 3, delta: '片段B', at: 102 }));
    expect(streams[SEAT]!.text).toBe('片段A片段B');

    // 2) Replaying completed (or delta/started) AFTER flushSegment must NOT resurrect the flushed item
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'text',
        phase: 'completed',
        seq: 4,
        step: { kind: 'text', itemId: 'kt_1:1', text: '片段A片段B', startedAt: 100, endedAt: 103 },
        at: 103,
      }),
    );
    const segEv = segmentBoardEvent(['kt_1:1'], [{ kind: 'text', itemId: 'kt_1:1', text: '片段A片段B' }]);
    streams = applyBoardTurnMessage(streams, segEv);
    expect(streams[SEAT]!.steps).toHaveLength(0);
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        itemId: 'kt_1:1',
        itemKind: 'text',
        phase: 'completed',
        seq: 4,
        step: { kind: 'text', itemId: 'kt_1:1', text: '片段A片段B', startedAt: 100, endedAt: 103 },
        at: 103,
      }),
    );
    streams = applyTurnItemEvent(
      streams,
      itemEv({ itemId: 'kt_1:1', itemKind: 'text', phase: 'delta', seq: 5, delta: '复活片段', at: 104 }),
    );
    expect(streams[SEAT]!.steps).toHaveLength(0);
    expect(streams[SEAT]!.text).toBe('');

    // 3) Cross-turn old delta from previous kernelTurnId must NOT replace or pollute the active turn stream
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        kernelTurnId: 'kt_2',
        turnId: 'turn-2' as TurnId,
        itemId: 'kt_2:1',
        itemKind: 'text',
        phase: 'started',
        seq: 1,
        step: { kind: 'text', itemId: 'kt_2:1', text: '', startedAt: 200 },
        at: 200,
      }),
    );
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        kernelTurnId: 'kt_2',
        turnId: 'turn-2' as TurnId,
        itemId: 'kt_2:1',
        itemKind: 'text',
        phase: 'delta',
        seq: 2,
        delta: '新回合内容',
        at: 201,
      }),
    );
    // Stale delta from kt_1 arrives while kt_2 is active
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        kernelTurnId: 'kt_1',
        turnId: 'turn-1' as TurnId,
        itemId: 'kt_1:9',
        itemKind: 'text',
        phase: 'delta',
        seq: 2,
        delta: '旧回合残余',
        at: 202,
      }),
    );
    // Older-timestamp started from kt_1 arrives while kt_2 is active
    streams = applyTurnItemEvent(
      streams,
      itemEv({
        kernelTurnId: 'kt_1',
        turnId: 'turn-1' as TurnId,
        itemId: 'kt_1:10',
        itemKind: 'text',
        phase: 'started',
        seq: 1,
        step: { kind: 'text', itemId: 'kt_1:10', text: '', startedAt: 150 },
        at: 150,
      }),
    );
    expect(streams[SEAT]!.kernelTurnId).toBe('kt_2');
    expect(streams[SEAT]!.text).toBe('新回合内容');
    expect(streams[SEAT]!.steps.map((s) => s.itemId)).toEqual(['kt_2:1']);
  });

  it('replayTaskStreamsFromSnapshot folds buffered turn/item and flushedItemIds segment events in order', () => {
    const rebuilt = replayTaskStreamsFromSnapshot(
      TASK,
      [
        {
          kernelTurnId: 'kt_snap',
          taskId: TASK,
          seatId: SEAT,
          backend: 'claude-code',
          sessionId: null,
          turnId: TURN,
          deliveredSeqs: [],
          steps: [
            {
              kind: 'tool',
              itemId: 'kt_snap:1',
              toolCallId: 'tc_bg',
              name: 'run_command',
              toolKind: 'execute',
              title: 'build',
              status: 'in_progress',
              startedAt: 100,
            },
            { kind: 'text', itemId: 'kt_snap:2', text: '重复段' },
          ],
          startedAt: 100,
          updatedAt: 110,
        },
      ],
      [
        {
          eventSeq: 10,
          kind: 'turn/item',
          taskId: TASK,
          seatId: SEAT,
          kernelTurnId: 'kt_snap',
          turnId: TURN,
          itemId: 'kt_snap:2',
          itemKind: 'text',
          phase: 'completed',
          step: { kind: 'text', itemId: 'kt_snap:2', text: '重复段', startedAt: 105, endedAt: 115 },
          at: 115,
        },
        {
          eventSeq: 11,
          kind: 'board/appended',
          event: segmentBoardEvent(['kt_snap:2'], [{ kind: 'text', itemId: 'kt_snap:2', text: '重复段' }]),
        },
        {
          eventSeq: 12,
          kind: 'turn/item',
          taskId: TASK,
          seatId: SEAT,
          kernelTurnId: 'kt_snap',
          turnId: TURN,
          itemId: 'kt_snap:3',
          itemKind: 'text',
          phase: 'started',
          step: { kind: 'text', itemId: 'kt_snap:3', text: '', startedAt: 120 },
          at: 120,
        },
        {
          eventSeq: 13,
          kind: 'turn/item',
          taskId: TASK,
          seatId: SEAT,
          kernelTurnId: 'kt_snap',
          turnId: TURN,
          itemId: 'kt_snap:3',
          itemKind: 'text',
          phase: 'delta',
          delta: '重复段',
          at: 121,
        },
      ],
    );

    expect(rebuilt[SEAT]?.steps.map((s) => s.itemId)).toEqual(['kt_snap:1', 'kt_snap:3']);
    expect(rebuilt[SEAT]?.text).toBe('重复段');
    expect(rebuilt[SEAT]?.activeTools.map((t) => t.toolCallId)).toEqual(['tc_bg']);
  });

  it('SwarmStore coalesces turn/item prose started+deltas into one rAF flush and drains before completed/segment flush', async () => {
    let cbs: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancel = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => (cbs.push(cb), cbs.length));
    globalThis.cancelAnimationFrame = vi.fn(() => {
      cbs = [];
    });

    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, emit } = wrapKernelClient(h.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'raf' });
    store.start();
    try {
      await waitFor(() => expect(store.getState().activeTaskId).toBe(seed.taskUiId));
      await waitFor(() => expect(store.getState().loading).toBe(false));

      let notifications = 0;
      const unsub = store.subscribe(() => {
        notifications++;
      });
      emit('turn/item', {
        taskId: seed.taskUiId,
        seatId: seed.leadId,
        kernelTurnId: 'kt_raf',
        turnId: TURN,
        itemId: 'kt_raf:1',
        itemKind: 'text',
        phase: 'started',
        step: { kind: 'text', itemId: 'kt_raf:1', text: '', startedAt: 500 },
        at: 500,
        seq: 1,
      });
      for (let i = 0; i < 40; i++) {
        emit('turn/item', {
          taskId: seed.taskUiId,
          seatId: seed.leadId,
          kernelTurnId: 'kt_raf',
          turnId: TURN,
          itemId: 'kt_raf:1',
          itemKind: 'text',
          phase: 'delta',
          delta: `w${i} `,
          at: 501 + i,
          seq: i + 2,
        });
      }
      emit(
        'turn/item',
        itemEv({
          taskId: seed.taskUiId,
          seatId: seed.leadId,
          kernelTurnId: 'kt_raf',
          itemId: 'kt_raf:1',
          itemKind: 'text',
          phase: 'delta',
          seq: 41,
          delta: 'duplicate',
          at: 550,
        }),
      );
      expect(notifications).toBe(0);
      expect(cbs).toHaveLength(1);

      const pending = cbs;
      cbs = [];
      for (const cb of pending) cb(performance.now());
      expect(notifications).toBe(1);
      expect(store.getState().liveStreams[seed.leadId]?.text.trim().split(' ')).toHaveLength(40);
      expect(store.getState().liveStreams[seed.leadId]?.steps[0]?.itemId).toBe('kt_raf:1');
      unsub();
    } finally {
      store.dispose();
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancel;
      await h.dispose();
    }
  });
});

it('reuses untouched tool objects during tool and prose updates', () => {
  const tool = (id: string) =>
    itemEv({
      itemId: id,
      itemKind: 'tool',
      phase: 'started',
      at: 1,
      step: { kind: 'tool', itemId: id, toolCallId: id, name: 'read', toolKind: 'read', title: id, status: 'in_progress' },
    });
  const initial = applyTurnItemEvent(applyTurnItemEvent({}, tool('a')), tool('b'));
  const next = applyTurnItemEvent(initial, itemEv({ itemId: 'a', itemKind: 'tool', phase: 'delta', delta: 'ok', at: 2 }));
  expect(next[SEAT]!.activeTools[0]?.output).toBe('ok');
  expect(next[SEAT]!.activeTools[1]).toBe(initial[SEAT]!.activeTools[1]);
  const text = applyTurnItemEvent(next, itemEv({ itemId: 'c', itemKind: 'text', phase: 'delta', delta: 'abc', at: 3 }));
  expect(text[SEAT]!.activeTools).toBe(next[SEAT]!.activeTools);
  expect(text[SEAT]!.toolTimings).toBe(next[SEAT]!.toolTimings);
});
