import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import {
  CONTRACT_VERSION,
  type AttentionItem,
  type BoardEvent,
  type BoardSeq,
  type CommandName,
  type CommandParams,
  type CommandResult,
  type EventName,
  type KernelClient,
  type SeatId,
  type TaskId,
  type TaskSnapshot,
  type TaskSummary,
} from '@swarmide/shared';
import { AskUserPanel } from '../cards/AskUserPanel';
import { TimelineView } from '../TimelineView';
import { useSwarmActions } from '../../store/SwarmContext';
import { requestTimelineScrollToBottom } from '../../lib/timelineScrollBus';
import { clearReadingPosition } from '../../lib/useReadingPosition';
import { attentionFixture, makeBoardEvent, makeSeat, makeTaskSummary, renderWithSwarm } from '../../test/componentTestHelpers';
import { DEFAULT_ROW_HEIGHT } from './virtualWindow';

const TASK_A = 'task-scroll-a' as TaskId;
const TASK_B = 'task-scroll-b' as TaskId;
const LEAD_A = 'seat-scroll-lead-a' as SeatId;
const LEAD_B = 'seat-scroll-lead-b' as SeatId;

function makeEvents(taskId: TaskId, leadId: SeatId, count: number, startSeq = 1): BoardEvent[] {
  return Array.from({ length: count }, (_, i) => {
    const seq = startSeq + i;
    const isUser = i % 2 === 0;
    return makeBoardEvent({
      taskId,
      seq,
      kind: isUser ? 'user_message' : 'agent_message',
      from: isUser ? { kind: 'user' } : { kind: 'seat', seatId: leadId },
      body: isUser ? `用户消息 #${seq}` : `回复 #${seq}`,
      fromSnapshot: isUser ? null : { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' },
      createdAt: 1_700_000_000_000 + seq * 1000,
    });
  });
}

interface MockLayoutController {
  setScrollHeight: (h: number) => void;
  setClientHeight: (h: number) => void;
  getScrollTop: () => number;
  setScrollTop: (t: number) => void;
  triggerContentResize: () => void;
  triggerViewportResize: () => void;
}

function installResizeObserverSpy() {
  const callbacks = new Map<Element, Set<ResizeObserverCallback>>();
  const OriginalRO = globalThis.ResizeObserver;
  class SpyResizeObserver implements ResizeObserver {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) {
      this.cb = cb;
    }
    observe(target: Element) {
      let set = callbacks.get(target);
      if (!set) {
        set = new Set();
        callbacks.set(target, set);
      }
      set.add(this.cb);
    }
    unobserve(target: Element) {
      callbacks.get(target)?.delete(this.cb);
    }
    disconnect() {
      for (const set of callbacks.values()) set.delete(this.cb);
    }
  }
  globalThis.ResizeObserver = SpyResizeObserver;
  return {
    fire: (el: Element) => {
      const set = callbacks.get(el);
      if (!set) return;
      for (const cb of set) cb([], {} as ResizeObserver);
    },
    restore: () => {
      globalThis.ResizeObserver = OriginalRO;
    },
  };
}

function mockScrollLayout(
  scrollEl: HTMLElement,
  contentEl: HTMLElement,
  roSpy: ReturnType<typeof installResizeObserverSpy>,
  initial: { scrollHeight: number; clientHeight: number; scrollTop?: number },
): MockLayoutController {
  let scrollHeight = initial.scrollHeight;
  let clientHeight = initial.clientHeight;
  let scrollTop = initial.scrollTop ?? Math.max(0, scrollHeight - clientHeight);

  Object.defineProperties(scrollEl, {
    scrollHeight: { configurable: true, get: () => scrollHeight },
    clientHeight: { configurable: true, get: () => clientHeight },
    scrollTop: {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, v);
      },
    },
  });

  return {
    setScrollHeight: (h) => {
      scrollHeight = h;
    },
    setClientHeight: (h) => {
      clientHeight = h;
    },
    getScrollTop: () => scrollTop,
    setScrollTop: (t) => {
      scrollTop = t;
    },
    triggerContentResize: () => roSpy.fire(contentEl),
    triggerViewportResize: () => roSpy.fire(scrollEl),
  };
}

function createTwoTaskClient(opts: {
  eventsA: BoardEvent[];
  eventsB?: BoardEvent[];
  attentionA?: AttentionItem[];
  onAnswerAskUser?: () => Promise<void> | void;
}) {
  const listeners = new Map<EventName, Set<(payload: unknown, eventSeq: number) => void>>();
  let eventSeq = 1;
  const eventsByTask = new Map<TaskId, BoardEvent[]>([
    [TASK_A, [...opts.eventsA]],
    [TASK_B, [...(opts.eventsB ?? makeEvents(TASK_B, LEAD_B, 20))]],
  ]);
  const summaryA: TaskSummary = makeTaskSummary(TASK_A, { title: '任务 A', projectDir: null });
  const summaryB: TaskSummary = makeTaskSummary(TASK_B, { title: '任务 B', projectDir: null });

  const makeSnap = (taskId: TaskId, leadId: SeatId, title: string, attention: AttentionItem[] = []): TaskSnapshot => {
    const evs = eventsByTask.get(taskId) ?? [];
    return {
      task: {
        id: taskId,
        projectId: null,
        title,
        projectDir: null,
        status: 'active',
        leadSeatId: leadId,
        integrationBranch: null,
        baseSha: null,
        contract: null,
        createdAt: 1000,
        updatedAt: 2000,
      },
      seats: [makeSeat({ id: leadId, taskId, role: 'lead', handle: '主控' })],
      sessions: [],
      assignments: [],
      attention,
      asOfEventSeq: 0,
      activeTurns: [],
      queue: [],
      turnSummaries: [],
      seatPlans: [],
      seatSessionHints: {},
      idleRosterSeatIds: [],
      activity: { state: 'idle', waitingFor: [], background: {}, compacting: {}, openAssignments: 0, leadStopReason: null },
      worktrees: [],
      headSeq: (evs.at(-1)?.seq ?? null) as BoardSeq | null,
    };
  };

  const client: KernelClient = {
    call: (async <M extends CommandName>(method: M, params: CommandParams<M>): Promise<CommandResult<M>> => {
      switch (method as string) {
        case 'kernel/hello':
          return { contractVersion: CONTRACT_VERSION, backends: [] } as unknown as CommandResult<M>;
        case 'task/list':
          return [summaryA, summaryB] as unknown as CommandResult<M>;
        case 'task/get': {
          const tid = (params as { taskId: TaskId }).taskId;
          return (tid === TASK_B
            ? makeSnap(TASK_B, LEAD_B, '任务 B')
            : makeSnap(TASK_A, LEAD_A, '任务 A', opts.attentionA ?? [])) as unknown as CommandResult<M>;
        }
        case 'board/page': {
          const { taskId } = params as { taskId: TaskId };
          return (eventsByTask.get(taskId) ?? []) as unknown as CommandResult<M>;
        }
        case 'composer/mentionCandidates':
        case 'models/list':
        case 'capabilities/list':
        case 'quota/refresh':
          return [] as unknown as CommandResult<M>;
        case 'experience/list':
          return { entries: [], mirrorDir: null, seatHandles: [], overThreshold: false } as unknown as CommandResult<M>;
        case 'gate/answerAskUser':
          await opts.onAnswerAskUser?.();
          return { ok: true, receiptSeq: 999 } as unknown as CommandResult<M>;
        default:
          return undefined as unknown as CommandResult<M>;
      }
    }) as KernelClient['call'],
    on: (<E extends EventName>(event: E, cb: (payload: unknown, eventSeq: number) => void) => {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(cb);
      return () => set?.delete(cb);
    }) as KernelClient['on'],
  };

  const emit = (event: EventName, payload: unknown) => {
    eventSeq += 1;
    for (const cb of listeners.get(event) ?? []) cb(payload, eventSeq);
  };

  const appendEvent = (taskId: TaskId, ev: BoardEvent) => {
    const list = eventsByTask.get(taskId) ?? [];
    list.push(ev);
    eventsByTask.set(taskId, list);
    emit('board/appended', { event: ev });
  };

  return { client, appendEvent };
}

function TaskSwitcher() {
  const { selectTask, jumpToSeq } = useSwarmActions();
  return (
    <div>
      <button type="button" onClick={() => void selectTask(TASK_A)}>
        切到任务A
      </button>
      <button type="button" onClick={() => void selectTask(TASK_B)}>
        切到任务B
      </button>
      <button type="button" onClick={() => void jumpToSeq(TASK_A, 1 as BoardSeq, 'chat')}>
        跳到消息1
      </button>
    </div>
  );
}

describe('Timeline scroll follow (normal & virtualized)', () => {
  afterEach(() => {
    clearReadingPosition(TASK_A);
    clearReadingPosition(TASK_B);
    vi.restoreAllMocks();
  });

  for (const mode of [
    { label: 'normal list (<= 300 rows)', count: 24, initialHeight: 2000 },
    { label: 'virtualized list (> 300 rows)', count: 340, initialHeight: 340 * DEFAULT_ROW_HEIGHT },
  ]) {
    describe(mode.label, () => {
      it('shows button when detached within 70px, shows unread count on new messages, and scrolls to bottom on send / button click', async () => {
        const roSpy = installResizeObserverSpy();
        try {
          const { client, appendEvent } = createTwoTaskClient({ eventsA: makeEvents(TASK_A, LEAD_A, mode.count) });
          const { unmount } = renderWithSwarm(client, <TimelineView />);

          const scrollEl = await screen.findByTestId('timeline-scroll-container');
          const contentEl = screen.getByTestId('timeline-content');
          const maxTop = mode.initialHeight - 400;
          const layout = mockScrollLayout(scrollEl, contentEl, roSpy, {
            scrollHeight: mode.initialHeight,
            clientHeight: 400,
            scrollTop: maxTop,
          });

          // Initial state: following, button hidden
          act(() => {
            fireEvent.scroll(scrollEl);
          });
          expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull();

          // Rule 5: Scroll up 40px (within old 70px dead zone) -> detaches AND button is visible!
          act(() => {
            layout.setScrollTop(maxTop - 40);
            fireEvent.scroll(scrollEl);
          });
          const btn = await screen.findByTestId('timeline-scroll-to-bottom');
          expect(btn).toBeVisible();
          expect(screen.queryByTestId('timeline-unread-indicator')).toBeNull();

          // Rule 5: New messages arrive while detached -> unread indicator appears, scrollTop is NOT pulled back
          const nextSeq1 = mode.count + 1;
          const nextSeq2 = mode.count + 2;
          act(() => {
            appendEvent(TASK_A, makeEvents(TASK_A, LEAD_A, 1, nextSeq1)[0]!);
            appendEvent(TASK_A, makeEvents(TASK_A, LEAD_A, 1, nextSeq2)[0]!);
            layout.setScrollHeight(mode.initialHeight + 176);
            layout.triggerContentResize();
          });
          expect(layout.getScrollTop()).toBe(maxTop - 40);
          expect(await screen.findByTestId('timeline-unread-indicator')).toHaveTextContent('2 条新消息');

          // Rule 1: Sending a message immediately scrolls to bottom & re-arms follow (hides button)
          act(() => {
            requestTimelineScrollToBottom(TASK_A);
          });
          await waitFor(() => expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull());
          expect(layout.getScrollTop()).toBeGreaterThanOrEqual(mode.initialHeight + 176 - 400);

          // Rule 2: While following, streaming content growth and viewport resize keep scrollTop pinned
          act(() => {
            layout.setScrollHeight(mode.initialHeight + 400);
            layout.triggerContentResize();
          });
          expect(layout.getScrollTop()).toBe(mode.initialHeight + 400 - 400);
          expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull();

          act(() => {
            layout.setClientHeight(300); // e.g. composer or bottom bar grew taller
            layout.triggerViewportResize();
          });
          expect(layout.getScrollTop()).toBe(mode.initialHeight + 400 - 300);
          expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull();

          // Rule 3: Streaming + wheel up -> detaches and subsequent streaming does NOT pull back
          act(() => {
            fireEvent.wheel(scrollEl, { deltaY: -60 });
            layout.setScrollTop(layout.getScrollTop() - 60);
            fireEvent.scroll(scrollEl);
          });
          const detachedTop = layout.getScrollTop();
          expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();

          act(() => {
            layout.setScrollHeight(mode.initialHeight + 800);
            layout.triggerContentResize();
          });
          expect(layout.getScrollTop()).toBe(detachedTop);

          // Rule 1: Clicking "回到底部" button scrolls back and hides button
          act(() => {
            fireEvent.click(screen.getByTestId('timeline-scroll-to-bottom'));
          });
          await waitFor(() => expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull());
          expect(layout.getScrollTop()).toBe(mode.initialHeight + 800 - 300);

          unmount();
        } finally {
          roSpy.restore();
        }
      });

      it('does not detach when scrolling inside a nested scrollable code block, and does not pull back while scrolling up near bottom', async () => {
        const roSpy = installResizeObserverSpy();
        try {
          const { client } = createTwoTaskClient({ eventsA: makeEvents(TASK_A, LEAD_A, mode.count) });
          const { unmount } = renderWithSwarm(client, <TimelineView />);

          const scrollEl = await screen.findByTestId('timeline-scroll-container');
          const contentEl = screen.getByTestId('timeline-content');
          const maxTop = mode.initialHeight - 400;
          const layout = mockScrollLayout(scrollEl, contentEl, roSpy, {
            scrollHeight: mode.initialHeight,
            clientHeight: 400,
            scrollTop: maxTop,
          });

          // Inject a scrollable code block inside the timeline content
          const pre = document.createElement('pre');
          pre.style.overflowY = 'auto';
          Object.defineProperties(pre, {
            scrollHeight: { value: 600, configurable: true },
            clientHeight: { value: 200, configurable: true },
            scrollTop: { value: 100, writable: true, configurable: true },
          });
          contentEl.appendChild(pre);

          // Rule 3: Wheel up inside nested code block must NOT detach outer follow
          act(() => {
            fireEvent.wheel(pre, { deltaY: -50 });
          });
          expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull();
          act(() => {
            layout.setScrollHeight(mode.initialHeight + 120);
            layout.triggerContentResize();
          });
          expect(layout.getScrollTop()).toBe(mode.initialHeight + 120 - 400);

          // Rule 4: Scrolling up 8px (within 16px re-arm band) and continuing up to 14px must NOT pull back
          const newMax = mode.initialHeight + 120 - 400;
          act(() => {
            fireEvent.wheel(scrollEl, { deltaY: -8 });
            layout.setScrollTop(newMax - 8);
            fireEvent.scroll(scrollEl);
          });
          expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();

          act(() => {
            layout.setScrollTop(newMax - 14);
            fireEvent.scroll(scrollEl);
          });
          expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();

          // Scrolling back down into 16px band re-arms follow and hides button
          act(() => {
            layout.setScrollTop(newMax - 6);
            fireEvent.scroll(scrollEl);
          });
          await waitFor(() => expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull());

          unmount();
        } finally {
          roSpy.restore();
        }
      });
    });
  }

  it('Rule 1 & 7: AskUserPanel submit scrolls current task to bottom; switching task during send never scrolls the other task', async () => {
    const roSpy = installResizeObserverSpy();
    try {
      const askGate = attentionFixture({
        taskId: TASK_A,
        seq: 10 as BoardSeq,
        kind: 'ask_user',
        lane: 'decision',
        status: 'pending',
        owner: 'user',
        title: '确认方案',
        createdAt: 1000,
        updatedAt: 1000,
        fromSnapshot: { handle: '主控', modelId: 'claude-opus-5-5', backend: 'claude-code' },
        payload: {
          type: 'ask_user',
          status: 'pending',
          questions: [{ question: '继续吗？', options: ['继续', '取消'] }],
        },
      });
      const { client } = createTwoTaskClient({
        eventsA: makeEvents(TASK_A, LEAD_A, 20),
        eventsB: makeEvents(TASK_B, LEAD_B, 20),
        attentionA: [askGate],
      });
      const { unmount } = renderWithSwarm(
        client,
        <>
          <TaskSwitcher />
          <TimelineView />
          <AskUserPanel />
        </>,
      );

      const scrollEl = await screen.findByTestId('timeline-scroll-container');
      const contentEl = screen.getByTestId('timeline-content');
      const layout = mockScrollLayout(scrollEl, contentEl, roSpy, {
        scrollHeight: 2000,
        clientHeight: 400,
        scrollTop: 1600,
      });

      // Sync initial bottom geometry
      act(() => {
        fireEvent.scroll(scrollEl);
      });

      // Scroll up on Task A
      act(() => {
        layout.setScrollTop(500);
        fireEvent.scroll(scrollEl);
      });
      expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();

      // Submit AskUserPanel answer -> immediately scrolls Task A to bottom
      fireEvent.click(screen.getByTestId('ask-user-option-0'));
      fireEvent.click(screen.getByTestId('ask-user-submit-btn'));
      await waitFor(() => expect(layout.getScrollTop()).toBe(1600));
      expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull();

      // Switch to Task B and read history at scrollTop = 300
      fireEvent.click(screen.getByRole('button', { name: '切到任务B' }));
      await waitFor(() => expect(screen.getByTestId('timeline-scroll-container')).not.toBe(scrollEl));
      const scrollElB = screen.getByTestId('timeline-scroll-container');
      const contentElB = screen.getByTestId('timeline-content');
      const layoutB = mockScrollLayout(scrollElB, contentElB, roSpy, {
        scrollHeight: 2000,
        clientHeight: 400,
        scrollTop: 1600,
      });
      act(() => {
        fireEvent.scroll(scrollElB);
      });
      act(() => {
        layoutB.setScrollTop(300);
        fireEvent.scroll(scrollElB);
      });
      expect(layoutB.getScrollTop()).toBe(300);
      expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();

      // Rule 7: A late scroll-to-bottom request for Task A must NOT affect Task B
      act(() => {
        requestTimelineScrollToBottom(TASK_A);
      });
      expect(layoutB.getScrollTop()).toBe(300);
      expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();

      unmount();
    } finally {
      roSpy.restore();
    }
  });

  it('Rule 6: switching tasks restores historical position for detached task and opens bottom task in follow mode', async () => {
    const roSpy = installResizeObserverSpy();
    try {
      const { client } = createTwoTaskClient({
        eventsA: makeEvents(TASK_A, LEAD_A, 20),
        eventsB: makeEvents(TASK_B, LEAD_B, 20),
      });
      const { unmount } = renderWithSwarm(
        client,
        <>
          <TaskSwitcher />
          <TimelineView />
        </>,
      );

      const scrollElA1 = await screen.findByTestId('timeline-scroll-container');
      const contentElA1 = screen.getByTestId('timeline-content');
      const layoutA1 = mockScrollLayout(scrollElA1, contentElA1, roSpy, {
        scrollHeight: 2000,
        clientHeight: 400,
        scrollTop: 1600,
      });
      act(() => {
        fireEvent.scroll(scrollElA1);
      });

      // Detach Task A at scrollTop = 420
      act(() => {
        layoutA1.setScrollTop(420);
        fireEvent.scroll(scrollElA1);
      });
      expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();

      // Switch to Task B (no saved position -> opens at bottom in follow mode)
      fireEvent.click(screen.getByRole('button', { name: '切到任务B' }));
      await waitFor(() => expect(screen.getByTestId('timeline-scroll-container')).not.toBe(scrollElA1));
      const scrollElB = screen.getByTestId('timeline-scroll-container');
      expect(screen.queryByTestId('timeline-scroll-to-bottom')).toBeNull();

      // Switch back to Task A -> restores historical position 420
      fireEvent.click(screen.getByRole('button', { name: '切到任务A' }));
      await waitFor(() => expect(screen.getByTestId('timeline-scroll-container')).not.toBe(scrollElB));
      const scrollElA2 = screen.getByTestId('timeline-scroll-container');
      expect(scrollElA2.scrollTop).toBe(420);

      unmount();
    } finally {
      roSpy.restore();
    }
  });

  it('Rule 3 & 8: jumpToSeq detaches follow and prefers-reduced-motion disables smooth scroll', async () => {
    const roSpy = installResizeObserverSpy();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const { client } = createTwoTaskClient({ eventsA: makeEvents(TASK_A, LEAD_A, 20) });
      const { unmount } = renderWithSwarm(
        client,
        <>
          <TaskSwitcher />
          <TimelineView />
        </>,
      );

      const scrollEl = await screen.findByTestId('timeline-scroll-container');
      const contentEl = screen.getByTestId('timeline-content');
      const scrollToSpy = vi.fn();
      scrollEl.scrollTo = scrollToSpy;
      const layout = mockScrollLayout(scrollEl, contentEl, roSpy, {
        scrollHeight: 2000,
        clientHeight: 400,
        scrollTop: 1600,
      });
      act(() => {
        fireEvent.scroll(scrollEl);
      });

      // Jump to seq 1 -> detaches follow
      fireEvent.click(screen.getByRole('button', { name: '跳到消息1' }));
      await waitFor(() => {
        act(() => {
          layout.setScrollTop(200);
          fireEvent.scroll(scrollEl);
        });
        expect(screen.getByTestId('timeline-scroll-to-bottom')).toBeVisible();
      });

      // Clicking "回到底部" with prefers-reduced-motion: reduce uses instant scrollTop, not smooth scrollTo
      fireEvent.click(screen.getByTestId('timeline-scroll-to-bottom'));
      expect(scrollToSpy).not.toHaveBeenCalled();
      expect(layout.getScrollTop()).toBe(1600);

      unmount();
    } finally {
      window.matchMedia = originalMatchMedia;
      roSpy.restore();
    }
  });
});
