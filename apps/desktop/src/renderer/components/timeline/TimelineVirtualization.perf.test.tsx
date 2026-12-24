import { Profiler, type ProfilerOnRenderCallback } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  CONTRACT_VERSION,
  PRESENTATION,
  type BoardEvent,
  type BoardSeq,
  type CommandName,
  type CommandParams,
  type CommandResult,
  type MergeGatePayload,
  type EventName,
  type KernelClient,
  type RpcEvents,
  type SeatId,
  type TaskId,
  type TaskSnapshot,
  type TaskSummary,
} from '@swarmide/shared';
import { projectLiveBoardEvent } from '../../../../../../packages/kernel/src/rpc/board-feed';
import { withPlacement } from '../../../../../../packages/kernel/src/util/placement';
import { useSwarmActions } from '../../store/SwarmContext';
import { makeBoardEvent, makeSeat, makeTaskSummary, renderWithSwarm } from '../../test/componentTestHelpers';
import { TimelineView } from '../TimelineView';
import { TIMELINE_RENDERERS } from './eventRenderers';
import {
  DEFAULT_ROW_HEIGHT,
  VIRTUALIZE_THRESHOLD,
  buildHeightOffsets,
  computePrependScrollDelta,
  computeScrollTopForIndex,
  computeVirtualWindow,
  findOffsetIndex,
} from './virtualWindow';

// Provide an inline editor to exercise pinning independently of the retired evaluation card.
vi.mock('../cards/MergePreviewCard', () => ({
  MergePreviewCard: () => <input aria-label="编辑备注" defaultValue="Original summary" />,
}));

const TASK_ID = 'task-perf' as TaskId;
const LEAD_ID = 'seat-perf-lead' as SeatId;
const commandEvent = (seq: number, payload: Record<string, unknown>): BoardEvent =>
  projectLiveBoardEvent({
    taskId: TASK_ID,
    seq: seq as BoardSeq,
    kind: 'system',
    from: { kind: 'kernel' },
    to: [],
    body: `raw #${seq}`,
    refs: [],
    fromSnapshot: null,
    payload: withPlacement('system', payload, null, []),
    kernelTurnId: null,
    turnId: null,
    createdAt: 1_700_000_000_000 + seq * 1000,
  });

function generateEvents(count: number, startSeq = 1): BoardEvent[] {
  const out = new Array<BoardEvent>(count);
  for (let i = 0; i < count; i++) {
    const seq = startSeq + i;
    const isUser = i % 2 === 0;
    out[i] = makeBoardEvent({
      taskId: TASK_ID,
      seq,
      kind: isUser ? 'user_message' : 'agent_message',
      from: isUser ? { kind: 'user' } : { kind: 'seat', seatId: LEAD_ID },
      body: isUser ? `用户消息 #${seq}` : `主控回复 #${seq}`,
      fromSnapshot: isUser ? null : { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' },
      createdAt: 1_700_000_000_000 + seq * 1000,
    });
  }
  return out;
}

function createPerfClient(initialEvents: BoardEvent[]) {
  const listeners = new Map<EventName, Set<(payload: unknown, eventSeq: number) => void>>();
  let eventSeq = 1;
  let events = [...initialEvents];
  const lead = makeSeat({ id: LEAD_ID, taskId: TASK_ID, role: 'lead', handle: '主控' });
  const summary: TaskSummary = makeTaskSummary(TASK_ID, { title: '长列表性能基准任务', projectDir: null });
  const snapshot: TaskSnapshot = {
    task: {
      id: TASK_ID,
      projectId: null,
      title: '长列表性能基准任务',
      projectDir: null,
      status: 'active',
      leadSeatId: LEAD_ID,
      integrationBranch: null,
      baseSha: null,
      contract: null,
      createdAt: 1000,
      updatedAt: 2000,
    },
    seats: [lead],
    sessions: [],
    assignments: [],
    attention: [],
    asOfEventSeq: 0,
    activeTurns: [],
    queue: [],
    turnSummaries: [],
    seatPlans: [],
    seatSessionHints: {},
    idleRosterSeatIds: [],
    activity: { state: 'idle', waitingFor: [], background: {}, compacting: {}, openAssignments: 0, leadStopReason: null },
    worktrees: [],
    headSeq: (events.at(-1)?.seq ?? null) as BoardSeq | null,
  };

  const client: KernelClient = {
    call: (async <M extends CommandName>(method: M, _params: CommandParams<M>): Promise<CommandResult<M>> => {
      switch (method as string) {
        case 'kernel/hello':
          return { contractVersion: CONTRACT_VERSION, backends: [] } as unknown as CommandResult<M>;
        case 'task/list':
          return [summary] as unknown as CommandResult<M>;
        case 'task/get':
          return { ...snapshot, headSeq: (events.at(-1)?.seq ?? null) as BoardSeq | null } as unknown as CommandResult<M>;
        case 'board/page':
          return events as unknown as CommandResult<M>;
        case 'composer/mentionCandidates':
          return [] as unknown as CommandResult<M>;
        case 'models/list':
          return [] as unknown as CommandResult<M>;
        case 'capabilities/list':
          return [] as unknown as CommandResult<M>;
        case 'quota/refresh':
          return [] as unknown as CommandResult<M>;
        case 'experience/list':
          return { entries: [], mirrorDir: null, seatHandles: [], overThreshold: false } as unknown as CommandResult<M>;
        default:
          return undefined as unknown as CommandResult<M>;
      }
    }) as KernelClient['call'],
    on: <E extends EventName>(event: E, listener: (payload: RpcEvents[E], seq: number) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      const wrapped = listener as (payload: unknown, seq: number) => void;
      set.add(wrapped);
      return () => {
        set?.delete(wrapped);
      };
    },
  };

  const emit = <E extends EventName>(event: E, payload: RpcEvents[E]) => {
    const seq = ++eventSeq;
    for (const fn of listeners.get(event) ?? []) fn(payload, seq);
  };

  const appendEvent = (ev: BoardEvent) => {
    events = [...events, ev];
    act(() => {
      emit('board/appended', { event: ev });
    });
  };

  const prependEvents = (older: BoardEvent[]) => {
    events = [...older, ...events];
    act(() => {
      for (const ev of older) emit('board/appended', { event: ev });
    });
  };

  return { client, appendEvent, prependEvents, emit };
}

function JumpHarness({ onReady }: { onReady: (jump: (seq: number) => void) => void }) {
  const { jumpToSeq } = useSwarmActions();
  onReady((seq) => {
    void jumpToSeq(TASK_ID, seq as BoardSeq, 'chat');
  });
  return null;
}

function mockViewportHeight(el: HTMLElement, height: number) {
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: height });
}

describe('TimelineEventRow registry & adaptive virtual window unit invariants', () => {
  it('registers an explicit renderer for every presentation key', () => {
    expect(Object.keys(TIMELINE_RENDERERS).sort()).toEqual(Object.keys(PRESENTATION).sort());
  });

  it('computes variable-height offsets, binary search, scroll-to-index, and prepend anchor deltas accurately', () => {
    const keys = Array.from({ length: 1000 }, (_, i) => `ev-${i + 1}`);
    const measured = new Map<string, number>([
      ['ev-1', 120],
      ['ev-2', 60],
      ['ev-500', 240],
    ]);
    const offsets = buildHeightOffsets(keys, measured, DEFAULT_ROW_HEIGHT);

    expect(offsets[0]).toBe(0);
    expect(offsets[1]).toBe(120);
    expect(offsets[2]).toBe(180);
    expect(findOffsetIndex(offsets, 0)).toBe(0);
    expect(findOffsetIndex(offsets, 119)).toBe(0);
    expect(findOffsetIndex(offsets, 120)).toBe(1);
    expect(findOffsetIndex(offsets, 180)).toBe(2);

    const midTop = computeScrollTopForIndex(offsets, 499, 800);
    const slice = computeVirtualWindow({ count: keys.length, offsets, scrollTop: midTop, viewportHeight: 800 });
    expect(slice.virtualized).toBe(true);
    expect(slice.indices).toContain(499);
    expect(slice.indices.length).toBeLessThanOrEqual(60);

    const prepended = [...Array.from({ length: 50 }, (_, i) => `old-${i + 1}`), ...keys];
    expect(computePrependScrollDelta('ev-1', prepended, measured, DEFAULT_ROW_HEIGHT)).toBe(50 * DEFAULT_ROW_HEIGHT);
  });
});

describe('TimelineView virtualization performance benchmark (200 / 2,000 / 10,000 events)', () => {
  // Drain uiActions.jumpToSeq's short post-jump scroll timer before jsdom teardown.
  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 120));
  });
  it('benchmarks 200 / 2,000 / 10,000 events with <Profiler>, enforces <=60 mounted rows, seq jump & prepend stability', async () => {
    const benchRows: Array<{ scale: number; virtualized: boolean; mountedRows: number; mountMs: number; appendMs: number }> = [];

    for (const scale of [200, 2000, 10000] as const) {
      const initial = generateEvents(scale, scale === 10000 ? 51 : 1);
      const { client, appendEvent, prependEvents, emit } = createPerfClient(initial);
      const commits: Array<{ phase: string; actualDuration: number }> = [];
      const onRender: ProfilerOnRenderCallback = (_id, phase, actualDuration) => {
        commits.push({ phase, actualDuration });
      };

      let triggerJump: ((seq: number) => void) | null = null;
      const { unmount } = renderWithSwarm(
        client,
        <Profiler id={`timeline-${scale}`} onRender={onRender}>
          <JumpHarness
            onReady={(fn) => {
              triggerJump = fn;
            }}
          />
          <TimelineView />
        </Profiler>,
      );

      const itemsEl = await screen.findByTestId('timeline-items');
      const scrollEl = screen.getByTestId('timeline-scroll-container');
      mockViewportHeight(scrollEl, 800);
      fireEvent.scroll(scrollEl);

      const expectedVirtualized = scale > VIRTUALIZE_THRESHOLD;
      if (expectedVirtualized) {
        expect(itemsEl).toHaveAttribute('data-virtualized', 'true');
        expect(itemsEl).toHaveAttribute('data-total-rows', String(scale));
      } else {
        expect(itemsEl).not.toHaveAttribute('data-virtualized');
      }

      const mountedRows = expectedVirtualized
        ? itemsEl.querySelectorAll('[data-virtual-row="true"]').length
        : itemsEl.querySelectorAll('[id^="board-seq-"]').length;

      if (!expectedVirtualized) {
        expect(mountedRows).toBe(scale);
      } else {
        expect(mountedRows).toBeGreaterThan(0);
        expect(mountedRows).toBeLessThanOrEqual(60);
      }

      const mountMs = commits.reduce((sum, c) => sum + c.actualDuration, 0);

      const beforeHint = commits.length;
      act(() =>
        emit('sessionHint/updated', {
          taskId: TASK_ID,
          seatId: LEAD_ID,
          hint: { resumableSession: null, lastContextResetSeq: null, lastContextResetAt: null },
        }),
      );
      expect(commits.length, 'session hints do not re-render the timeline').toBe(beforeHint);

      // Append 1 new event and measure incremental commit duration.
      const beforeAppendCount = commits.length;
      const nextSeq = (initial.at(-1)?.seq ?? 0) + 1;
      appendEvent(
        makeBoardEvent({
          taskId: TASK_ID,
          seq: nextSeq,
          kind: 'agent_message',
          from: { kind: 'seat', seatId: LEAD_ID },
          body: `增量追加消息 #${nextSeq}`,
          fromSnapshot: { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' },
          createdAt: 1_700_000_000_000 + nextSeq * 1000,
        }),
      );
      await waitFor(() => expect(document.getElementById(`board-seq-${nextSeq}`)).not.toBeNull());
      const appendMs = commits.slice(beforeAppendCount).reduce((sum, c) => sum + c.actualDuration, 0);

      benchRows.push({
        scale,
        virtualized: expectedVirtualized,
        mountedRows,
        mountMs: Number(mountMs.toFixed(2)),
        appendMs: Number(appendMs.toFixed(2)),
      });

      if (scale === 10000) {
        // 1) Jump to middle seq #5000 and verify target row is mounted, highlighted, and window stays <=60 rows.
        act(() => {
          triggerJump?.(5000);
        });
        await waitFor(() => {
          const midEl = document.getElementById('board-seq-5000');
          expect(midEl).not.toBeNull();
          expect(midEl?.className).toContain('seq-highlight');
        });
        expect(itemsEl.querySelectorAll('[data-virtual-row="true"]').length).toBeLessThanOrEqual(60);

        // 2) Jump to near-top historical seq #80 (index 29) and verify target row is mounted and highlighted.
        act(() => {
          triggerJump?.(80);
        });
        await waitFor(() => {
          const farEl = document.getElementById('board-seq-80');
          expect(farEl).not.toBeNull();
          expect(farEl?.className).toContain('seq-highlight');
        });
        expect(itemsEl.querySelectorAll('[data-virtual-row="true"]').length).toBeLessThanOrEqual(60);

        // 3) Manual scroll to a mid-list offset and verify prepend preserves scroll anchor offset.
        scrollEl.scrollTop = 20_000;
        fireEvent.scroll(scrollEl);
        await waitFor(() => expect(scrollEl.scrollTop).toBe(20_000));
        const beforePrependTop = scrollEl.scrollTop;
        const olderBatch = generateEvents(50, 1);
        prependEvents(olderBatch);
        await waitFor(() => {
          expect(scrollEl.scrollTop).toBe(beforePrependTop + 50 * DEFAULT_ROW_HEIGHT);
        });
        expect(itemsEl).toHaveAttribute('data-total-rows', String(scale + 1 + 50));
        expect(itemsEl.querySelectorAll('[data-virtual-row="true"]').length).toBeLessThanOrEqual(60);

        // 4) Jump to prepended early seq #20 to confirm newly prepended history is also reachable.
        act(() => {
          triggerJump?.(20);
        });
        await waitFor(() => {
          const earlyEl = document.getElementById('board-seq-20');
          expect(earlyEl).not.toBeNull();
          expect(earlyEl?.className).toContain('seq-highlight');
        });
      }

      unmount();
    }

    console.info('[TimelineVirtualization Benchmark (React Profiler actualDuration, not browser layout)]', JSON.stringify(benchRows));
    expect(benchRows).toHaveLength(3);
  }, 30_000);

  it('BLOCKER #0: TurnMinimap rail click and keyboard/prev-turn navigation jump into offscreen virtualized rows', async () => {
    const initial = generateEvents(400, 1);
    const { client } = createPerfClient(initial);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <TimelineView />);

    const itemsEl = await screen.findByTestId('timeline-items');
    expect(itemsEl).toHaveAttribute('data-virtualized', 'true');
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);
    fireEvent.scroll(scrollEl);

    // At the bottom of 400 rows, middle turn #201 is offscreen and unmounted.
    expect(document.getElementById('board-seq-201')).toBeNull();
    const beforeScrollTop = scrollEl.scrollTop;

    const railBtn = screen.getByRole('button', { name: '按回合跳转' });
    railBtn.getBoundingClientRect = () => ({
      top: 100,
      bottom: 300,
      left: 0,
      right: 28,
      width: 28,
      height: 200,
      x: 0,
      y: 100,
      toJSON: () => ({}),
    });

    // Click middle of the minimap rail (200 turns -> index ~100 -> seq 201).
    fireEvent.click(railBtn, { clientY: 200 });
    await waitFor(() => {
      expect(scrollEl.scrollTop).not.toBe(beforeScrollTop);
      expect(document.getElementById('board-seq-201')).not.toBeNull();
    });
    const midScrollTop = scrollEl.scrollTop;

    // Prev-turn button also navigates across virtualized turns to an earlier turn (#199) and lower scrollTop.
    const prevBtn = screen.getByRole('button', { name: '上一个回合' });
    expect(prevBtn).toBeEnabled();
    await user.click(prevBtn);
    await waitFor(() => {
      expect(scrollEl.scrollTop).toBeLessThan(midScrollTop);
      expect(document.getElementById('board-seq-199')).not.toBeNull();
    });
    unmount();
  });

  it('BLOCKER #1: interactive timeline row preserves uncommitted draft edits when scrolled offscreen and back', async () => {
    const initial = generateEvents(400, 1);
    const preview: MergeGatePayload = {
      type: 'merge_preview',
      status: 'ready',
      targetBranch: 'main',
      targetHead: 'a',
      candidateSha: 'b',
      diffStat: '',
      checks: [],
    };
    const gateSeq = 401;
    const gateEvent = makeBoardEvent({
      taskId: TASK_ID,
      seq: gateSeq,
      kind: 'gate',
      from: { kind: 'seat', seatId: LEAD_ID },
      body: '合入预览',
      payload: preview,
      createdAt: 1_700_000_000_000 + gateSeq * 1000,
    });
    const { client } = createPerfClient([...initial, gateEvent]);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <TimelineView />);

    const itemsEl = await screen.findByTestId('timeline-items');
    expect(itemsEl).toHaveAttribute('data-virtualized', 'true');
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);

    // Gate card is at the bottom (index 400) and initially visible.
    const nameInput = await screen.findByRole<HTMLInputElement>('textbox', { name: '编辑备注' });
    await user.clear(nameInput);
    await user.type(nameInput, 'Edited draft');
    expect(nameInput.value).toBe('Edited draft');

    // Scroll all the way to the top so row 400 leaves the active window.
    scrollEl.scrollTop = 0;
    fireEvent.scroll(scrollEl);
    await waitFor(() => expect(document.getElementById('board-seq-1')).not.toBeNull());
    const offscreenWrapper = document.querySelector(`[data-virtual-key="ev-${gateSeq}"]`);
    expect(offscreenWrapper).toHaveAttribute('data-virtual-pinned-offscreen', 'true');

    // Scroll back to the bottom and verify the edited draft is still intact.
    scrollEl.scrollTop = 401 * DEFAULT_ROW_HEIGHT;
    fireEvent.scroll(scrollEl);
    await waitFor(() => {
      const visibleWrapper = document.querySelector(`[data-virtual-key="ev-${gateSeq}"]`);
      expect(visibleWrapper).toHaveAttribute('data-virtual-row', 'true');
    });
    expect(screen.getByDisplayValue('Edited draft')).toBeInTheDocument();
    unmount();
  });

  it('BLOCKER #1b (d57421c0): crossing 300->301 threshold keeps the exact DOM instance and uncommitted draft without remounting', async () => {
    const first297 = generateEvents(297, 1);
    const gateSeq = 298;
    const preview: MergeGatePayload = {
      type: 'merge_preview',
      status: 'ready',
      targetBranch: 'main',
      targetHead: 'a',
      candidateSha: 'b',
      diffStat: '',
      checks: [],
    };
    const gateEvent = makeBoardEvent({
      taskId: TASK_ID,
      seq: gateSeq,
      kind: 'gate',
      from: { kind: 'seat', seatId: LEAD_ID },
      body: '合入预览',
      payload: preview,
      createdAt: 1_700_000_000_000 + gateSeq * 1000,
    });
    const tail2 = generateEvents(2, 299);
    const { client, appendEvent } = createPerfClient([...first297, gateEvent, ...tail2]);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <TimelineView />);

    const itemsEl = await screen.findByTestId('timeline-items');
    expect(itemsEl).not.toHaveAttribute('data-virtualized');

    const nameInput = await screen.findByRole<HTMLInputElement>('textbox', { name: '编辑备注' });
    await user.clear(nameInput);
    await user.type(nameInput, 'Edited draft');
    expect(nameInput.value).toBe('Edited draft');

    // Receive row 301 while editing -> crosses VIRTUALIZE_THRESHOLD without remounting row 298.
    appendEvent(
      makeBoardEvent({
        taskId: TASK_ID,
        seq: 301,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: LEAD_ID },
        body: '触发阈值的第 301 条消息',
        fromSnapshot: { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' },
        createdAt: 1_700_000_000_000 + 301 * 1000,
      }),
    );

    await waitFor(() => expect(itemsEl).toHaveAttribute('data-virtualized', 'true'));
    const afterInput = screen.getByDisplayValue('Edited draft');
    expect(afterInput).toBe(nameInput);
    unmount();
  });

  it('BLOCKER #2: crossing the 300->301 threshold while reading history keeps scrollTop anchored instead of jumping to bottom', async () => {
    const initial = generateEvents(300, 1);
    const { client, appendEvent } = createPerfClient(initial);
    const { unmount } = renderWithSwarm(client, <TimelineView />);

    const itemsEl = await screen.findByTestId('timeline-items');
    expect(itemsEl).not.toHaveAttribute('data-virtualized');
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);

    // User reads history at scrollTop=1000 while still below the 300-row threshold.
    scrollEl.scrollTop = 1000;
    fireEvent.scroll(scrollEl);
    expect(scrollEl.scrollTop).toBe(1000);

    // Append row 301 to cross VIRTUALIZE_THRESHOLD.
    appendEvent(
      makeBoardEvent({
        taskId: TASK_ID,
        seq: 301,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: LEAD_ID },
        body: '第 301 条新消息',
        fromSnapshot: { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' },
        createdAt: 1_700_000_000_000 + 301 * 1000,
      }),
    );

    await waitFor(() => expect(itemsEl).toHaveAttribute('data-virtualized', 'true'));
    expect(scrollEl.scrollTop).toBe(1000);
    expect(document.getElementById('board-seq-301')).toBeNull();
    unmount();
  });

  it('BLOCKER #2b (5e0461ea): expanding a small collab group below threshold consumes anchorRequest so a later 300->301 append keeps reading scrollTop', async () => {
    const memberId = 'seat-perf-member' as SeatId;
    const events: BoardEvent[] = [
      makeBoardEvent({
        taskId: TASK_ID,
        seq: 1,
        kind: 'user_message',
        from: { kind: 'user' },
        body: '开场问题',
        createdAt: 1_700_000_001_000,
      }),
      makeBoardEvent({
        taskId: TASK_ID,
        seq: 2,
        kind: 'handoff',
        payload: { type: 'handoff' },
        from: { kind: 'seat', seatId: memberId },
        to: [LEAD_ID],
        body: '单条团队交接',
        fromSnapshot: { handle: '协作成员', modelId: 'gpt-6.2-astra', backend: 'codex' },
        createdAt: 1_700_000_002_000,
      }),
      ...generateEvents(297, 3),
    ];
    const { client, appendEvent } = createPerfClient(events);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <TimelineView />);

    const itemsEl = await screen.findByTestId('timeline-items');
    expect(itemsEl).not.toHaveAttribute('data-virtualized');
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);

    // Expand the 1-item collab group (effective count becomes 300, still below virtualization threshold).
    await user.click(screen.getByTestId('collab-run-toggle'));
    expect(itemsEl).not.toHaveAttribute('data-virtualized');

    // User scrolls away to read history at scrollTop=1000.
    scrollEl.scrollTop = 1000;
    fireEvent.scroll(scrollEl);
    expect(scrollEl.scrollTop).toBe(1000);

    // An unrelated append crosses the 300-row threshold; stale anchorRequest must NOT snap back to 88px.
    appendEvent(
      makeBoardEvent({
        taskId: TASK_ID,
        seq: 300,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: LEAD_ID },
        body: '跨阈值的普通追加消息',
        fromSnapshot: { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' },
        createdAt: 1_700_000_300_000,
      }),
    );

    await waitFor(() => expect(itemsEl).toHaveAttribute('data-virtualized', 'true'));
    expect(scrollEl.scrollTop).toBe(1000);
    unmount();
  });

  it('BLOCKER #3: expanding a 2,000-event collab run activates virtualization (<=60 mounted rows) and supports in-group seq jump', async () => {
    const memberId = 'seat-perf-member' as SeatId;
    const events: BoardEvent[] = [
      makeBoardEvent({
        taskId: TASK_ID,
        seq: 1,
        kind: 'user_message',
        from: { kind: 'user' },
        body: '发起长团队协作',
        createdAt: 1_700_000_001_000,
      }),
    ];
    for (let i = 2; i <= 2001; i++) {
      events.push(
        makeBoardEvent({
          taskId: TASK_ID,
          seq: i,
          kind: 'handoff',
          payload: { type: 'handoff' },
          from: { kind: 'seat', seatId: memberId },
          to: [LEAD_ID],
          body: `协作交接 #${i}`,
          fromSnapshot: { handle: '协作成员', modelId: 'gpt-6.2-astra', backend: 'codex' },
          createdAt: 1_700_000_000_000 + i * 1000,
        }),
      );
    }

    const { client } = createPerfClient(events);
    let triggerJump: ((seq: number) => void) | null = null;
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(
      client,
      <>
        <JumpHarness
          onReady={(fn) => {
            triggerJump = fn;
          }}
        />
        <TimelineView />
      </>,
    );

    const itemsEl = await screen.findByTestId('timeline-items');
    // Collapsed: only user message + collab run bar (2 rows, not virtualized).
    expect(itemsEl).not.toHaveAttribute('data-virtualized');

    // Expand the 2,000-event collab run -> flattened to 2,002 rows -> virtualized with <=60 mounted rows,
    // anchored at the clicked group header so the toggle/collapse button stays visible instead of jumping to bottom.
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);
    await user.click(screen.getByTestId('collab-run-toggle'));
    await waitFor(() => expect(itemsEl).toHaveAttribute('data-virtualized', 'true'));
    expect(itemsEl).toHaveAttribute('data-total-rows', '2002');
    const mountedAfterExpand = itemsEl.querySelectorAll('[data-virtual-row="true"]').length;
    expect(mountedAfterExpand).toBeGreaterThan(0);
    expect(mountedAfterExpand).toBeLessThanOrEqual(60);
    expect(scrollEl.scrollTop).toBeLessThanOrEqual(2 * DEFAULT_ROW_HEIGHT);
    const expandedToggle = screen.getByTestId('collab-run-toggle');
    expect(expandedToggle).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById('board-seq-2')).not.toBeNull();

    // Jump to an in-group historical handoff #1000.
    act(() => {
      triggerJump?.(1000);
    });
    await waitFor(() => {
      const target = document.getElementById('board-seq-1000');
      expect(target).not.toBeNull();
      expect(target?.className).toContain('seq-highlight');
    });
    expect(itemsEl.querySelectorAll('[data-virtual-row="true"]').length).toBeLessThanOrEqual(60);
    unmount();
  });

  it('two-phase jump: a result chip on a folded run in an already virtualized timeline scrolls again after the run expands, landing on the card', async () => {
    const memberId = 'seat-perf-member' as SeatId;
    const asg = 'asg-perf-1';
    const request = (seq: number, requestId: string) =>
      commandEvent(seq, {
        type: 'command_request',
        requestId,
        seatId: memberId,
        assignmentId: asg,
        command: `npm run step-${seq}`,
        cwd: '/wt',
        reason: 'r',
        review: { minScore: null, scores: null, note: '' },
      });
    const events: BoardEvent[] = [
      makeBoardEvent({ taskId: TASK_ID, seq: 1, kind: 'user_message', from: { kind: 'user' }, body: '开始', createdAt: 1_700_000_001_000 }),
    ];
    // One assignment run of 120 command cards; the target sits deep inside it.
    for (let seq = 2; seq <= 121; seq++) events.push(request(seq, seq === 100 ? 'cmd_target' : `cmd_${seq}`));
    // 320 mainline rows after the run: the collapsed timeline is already virtualized.
    for (let seq = 122; seq <= 441; seq++) {
      events.push(
        makeBoardEvent({
          taskId: TASK_ID,
          seq,
          kind: 'user_message',
          from: { kind: 'user' },
          body: `用户消息 #${seq}`,
          createdAt: 1_700_000_000_000 + seq * 1000,
        }),
      );
    }
    events.push(
      commandEvent(442, {
        type: 'command_response',
        requestId: 'cmd_target',
        requestSeq: 100,
        seatId: memberId,
        assignmentId: asg,
        approverSeatId: LEAD_ID,
        decision: 'allow',
        outcome: 'completed',
        network: false,
        reason: 'ok',
        exitCode: 0,
        timedOut: false,
        output: 'TARGET_OUTPUT',
      }),
    );

    const { client } = createPerfClient(events);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <TimelineView />);
    const itemsEl = await screen.findByTestId('timeline-items');
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);
    await waitFor(() => expect(itemsEl).toHaveAttribute('data-virtualized', 'true'));

    // The late result leaves a folded run at the bottom whose header carries the keyboard result chip.
    const chip = await screen.findByTestId('collab-run-command-result-cmd_target', {}, { timeout: 5000 });
    expect(document.getElementById('board-seq-100')).toBeNull();
    chip.focus();
    await user.keyboard('{Enter}');

    // Phase 1 lands on the folded run, phase 2 follows the target into its own row after expansion.
    await waitFor(
      () => {
        const card = document.getElementById('board-seq-100');
        expect(card).not.toBeNull();
        expect(card?.className).toContain('seq-highlight');
      },
      { timeout: 5000 },
    );
    const row = document.getElementById('board-seq-100')!.closest('[data-virtual-index]') as HTMLElement;
    const index = Number(row.getAttribute('data-virtual-index'));
    expect(scrollEl.scrollTop).toBeGreaterThan((index - 12) * DEFAULT_ROW_HEIGHT);
    expect(scrollEl.scrollTop).toBeLessThanOrEqual(index * DEFAULT_ROW_HEIGHT);
    expect(itemsEl.querySelectorAll('[data-virtual-row="true"]').length).toBeLessThanOrEqual(60);
    unmount();
  });

  it('late in an expanded run: with the run open and the user at the bottom, a same-turn result leaves a pointer at the result point that jumps to the off-screen card', async () => {
    const memberId = 'seat-perf-member' as SeatId;
    const asg = 'asg-perf-2';
    const base = { seatId: memberId, assignmentId: asg };
    const events: BoardEvent[] = [
      makeBoardEvent({ taskId: TASK_ID, seq: 1, kind: 'user_message', from: { kind: 'user' }, body: '开始', createdAt: 1_700_000_001_000 }),
    ];
    // The assignment run is the last thing on screen; the target card is its first record, 319 records above the bottom.
    for (let seq = 2; seq <= 321; seq++) {
      events.push(
        commandEvent(seq, {
          type: 'command_request',
          requestId: seq === 2 ? 'cmd_far' : `cmd_${seq}`,
          ...base,
          command: `npm run step-${seq}`,
          cwd: '/wt',
          reason: 'r',
          review: { minScore: null, scores: null, note: '' },
        }),
      );
    }
    const { client, appendEvent } = createPerfClient(events);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <TimelineView />);
    const itemsEl = await screen.findByTestId('timeline-items');
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);
    await user.click(screen.getByTestId('collab-run-toggle'));
    await waitFor(() => expect(itemsEl).toHaveAttribute('data-virtualized', 'true'));
    // The user scrolls to the bottom of the expanded run: the target card is now far off screen.
    scrollEl.scrollTop = 400 * DEFAULT_ROW_HEIGHT;
    fireEvent.scroll(scrollEl);
    await waitFor(() => expect(document.getElementById('board-seq-2')).toBeNull());

    // No other message separates the card from the result: only the run's own later records do.
    appendEvent(
      commandEvent(322, {
        type: 'command_response',
        requestId: 'cmd_far',
        requestSeq: 2,
        ...base,
        approverSeatId: LEAD_ID,
        decision: 'allow',
        outcome: 'completed',
        network: false,
        reason: 'ok',
        exitCode: 0,
        timedOut: false,
        output: 'FAR_OUTPUT',
      }),
    );
    const pointer = await screen.findByTestId('command-late-response-cmd_far', {}, { timeout: 5000 });
    expect(pointer).toHaveTextContent('已返回结果：已完成 · 退出码 0');
    expect(screen.queryByText('FAR_OUTPUT')).toBeNull();

    within(pointer).getByRole('button').focus();
    await user.keyboard('{Enter}');
    await waitFor(
      () => {
        const card = document.getElementById('board-seq-2');
        expect(card).not.toBeNull();
        expect(card?.className).toContain('seq-highlight');
      },
      { timeout: 5000 },
    );
    expect(screen.getAllByTestId('command-request-summary-cmd_far')).toHaveLength(1);
    unmount();
  });

  it("cross-assignment gap: another assignment's long expanded run between card A and its result still leaves a jump at the result point", async () => {
    const memberA = 'seat-perf-a' as SeatId;
    const memberB = 'seat-perf-b' as SeatId;
    const req = (seq: number, requestId: string, seatId: SeatId, assignmentId: string) =>
      commandEvent(seq, {
        type: 'command_request',
        requestId,
        seatId,
        assignmentId,
        command: `npm run ${requestId}`,
        cwd: '/wt',
        reason: 'r',
        review: { minScore: null, scores: null, note: '' },
      });
    const events: BoardEvent[] = [
      makeBoardEvent({ taskId: TASK_ID, seq: 1, kind: 'user_message', from: { kind: 'user' }, body: '开始', createdAt: 1_700_000_001_000 }),
      req(2, 'cmd_a', memberA, 'asg-a'),
    ];
    for (let seq = 3; seq <= 322; seq++) events.push(req(seq, `cmd_b_${seq}`, memberB, 'asg-b'));
    const { client, appendEvent } = createPerfClient(events);
    const user = userEvent.setup();
    const { unmount } = renderWithSwarm(client, <TimelineView />);
    const itemsEl = await screen.findByTestId('timeline-items');
    const scrollEl = screen.getByTestId('timeline-scroll-container');
    mockViewportHeight(scrollEl, 800);
    const runB = screen.getAllByTestId('collab-run').find((el) => el.textContent?.includes('320'))!;
    await user.click(within(runB).getByTestId('collab-run-toggle'));
    await waitFor(() => expect(itemsEl).toHaveAttribute('data-virtualized', 'true'));
    scrollEl.scrollTop = 400 * DEFAULT_ROW_HEIGHT;
    fireEvent.scroll(scrollEl);
    await waitFor(() => expect(document.getElementById('board-seq-2')).toBeNull());

    appendEvent(
      commandEvent(323, {
        type: 'command_response',
        requestId: 'cmd_a',
        requestSeq: 2,
        seatId: memberA,
        assignmentId: 'asg-a',
        approverSeatId: LEAD_ID,
        decision: 'allow',
        outcome: 'completed',
        network: false,
        reason: 'ok',
        exitCode: 0,
        timedOut: false,
        output: 'A_OUTPUT',
      }),
    );
    const chip = await screen.findByTestId('collab-run-command-result-cmd_a', {}, { timeout: 5000 });
    const chipRow = chip.closest('[data-virtual-index]') as HTMLElement;
    expect(Number(chipRow.getAttribute('data-virtual-index'))).toBeGreaterThan(300);
    expect(screen.queryByText('A_OUTPUT')).toBeNull();

    chip.focus();
    await user.keyboard('{Enter}');
    await waitFor(
      () => {
        const card = document.getElementById('board-seq-2');
        expect(card).not.toBeNull();
        expect(card?.className).toContain('seq-highlight');
      },
      { timeout: 5000 },
    );
    expect(screen.getAllByTestId('command-request-summary-cmd_a')).toHaveLength(1);
    unmount();
  });

  it('updates virtualized spacer offsets when ResizeObserver reports non-default row heights', async () => {
    const callbacks = new Map<Element, ResizeObserverCallback>();
    const OrigRO = globalThis.ResizeObserver;
    class ControlledResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        callbacks.set(target, this.cb);
      }
      unobserve(target: Element) {
        callbacks.delete(target);
      }
      disconnect() {
        for (const [el, fn] of [...callbacks.entries()]) {
          if (fn === this.cb) callbacks.delete(el);
        }
      }
    }
    globalThis.ResizeObserver = ControlledResizeObserver as unknown as typeof ResizeObserver;
    try {
      const initial = generateEvents(400, 1);
      const { client } = createPerfClient(initial);
      const { unmount } = renderWithSwarm(client, <TimelineView />);

      const itemsEl = await screen.findByTestId('timeline-items');
      expect(itemsEl).toHaveAttribute('data-virtualized', 'true');
      const scrollEl = screen.getByTestId('timeline-scroll-container');
      mockViewportHeight(scrollEl, 800);
      scrollEl.scrollTop = 0;
      fireEvent.scroll(scrollEl);

      const bottomSpacerBefore = Number.parseFloat(screen.getByTestId('timeline-virtual-bottom-spacer').style.height || '0');
      const firstRow = itemsEl.querySelector('[data-virtual-index="0"]') as HTMLElement;
      expect(firstRow).not.toBeNull();
      const cb = callbacks.get(firstRow);
      expect(cb).toBeDefined();

      // Report a measured height of 240px (vs 88px default -> +152px), shifting offsets accurately.
      await act(async () => {
        cb!(
          [{ target: firstRow, contentRect: { height: 240 } as DOMRectReadOnly } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      // Scroll past row 0 and verify top spacer reflects measured 240px rather than default 88px.
      scrollEl.scrollTop = 20 * DEFAULT_ROW_HEIGHT;
      fireEvent.scroll(scrollEl);
      await waitFor(() => {
        const topSpacer = Number.parseFloat(screen.getByTestId('timeline-virtual-top-spacer').style.height || '0');
        expect(topSpacer % DEFAULT_ROW_HEIGHT).toBe((240 - DEFAULT_ROW_HEIGHT) % DEFAULT_ROW_HEIGHT);
      });
      expect(bottomSpacerBefore).toBeGreaterThan(0);
      unmount();
    } finally {
      globalThis.ResizeObserver = OrigRO;
    }
  });
});
