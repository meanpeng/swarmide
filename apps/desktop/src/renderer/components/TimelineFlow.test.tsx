import { Profiler } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, BoardSeq, SeatId, TaskId } from '@swarmide/shared';
import { Tabs } from '@/components/ui';
import { App } from '../App';
import { SwarmProvider } from '../store/SwarmContext';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { Sidebar } from './Sidebar';
import { TopBar } from './TopBar';
import { Composer } from './Composer';
import { RightPanel } from './RightPanel';
import { BoardView } from './BoardView';
import { TimelineView } from './TimelineView';
import * as PlainMsgMod from './PlainMessageText';
import {
  groupTimelineItems,
  handoffTitle,
  isEmptyAgentMessage,
  isMainlineTimelineEvent,
  summarizeCollabRun,
  describeCollabChain,
} from './timeline/mainline';

const LEAD = 'seat-lead' as SeatId;
const ENG = 'seat-eng' as SeatId;
const REV = 'seat-rev' as SeatId;
const HANDLES: Record<string, string> = { [LEAD]: '主控', [ENG]: 'kernel-eng', [REV]: 'reviewer' };
const handleOf = (id: SeatId) => HANDLES[id];

let n = 0;
function ev(
  kind: BoardEvent['kind'],
  from: BoardEvent['from'],
  body: string,
  extra: Partial<BoardEvent> = {},
): BoardEvent {
  n += 1;
  return {
    taskId: 't' as TaskId,
    seq: n as BoardSeq,
    kind,
    from,
    to: [],
    body,
    refs: [],
    fromSnapshot: null,
    payload: null,
    turnId: null,
    createdAt: n,
    ...extra,
  };
}
const seat = (id: SeatId) => ({ kind: 'seat', seatId: id }) as const;

describe('isMainlineTimelineEvent', () => {
  it('keeps user messages, lead replies to the user and kernel notices', () => {
    expect(isMainlineTimelineEvent(ev('user_message', { kind: 'user' }, 'hi'), LEAD)).toBe(true);
    expect(isMainlineTimelineEvent(ev('agent_message', seat(LEAD), '结论', { to: [] }), LEAD)).toBe(true);
    expect(isMainlineTimelineEvent(ev('system', { kind: 'kernel' }, '[额度受阻] @x'), LEAD)).toBe(true);
    expect(
      isMainlineTimelineEvent(ev('system', { kind: 'kernel' }, '[停滞] ...', { payload: { type: 'stall', stage: 1 } }), LEAD),
    ).toBe(true);
  });

  it('keeps decision gates even when a member raises them', () => {
    const gate = ev('gate', seat(ENG), 'q', {
      payload: { type: 'ask_user', question: '选哪个？', options: [], status: 'pending', seatHandle: 'kernel-eng' },
    });
    expect(isMainlineTimelineEvent(gate, LEAD)).toBe(true);
  });

  it('excludes lead handoff, lead-to-member messages, member messages and review traffic', () => {
    expect(isMainlineTimelineEvent(ev('handoff', seat(LEAD), '[派活 -> @kernel-eng] x', { to: [ENG] }), LEAD)).toBe(false);
    expect(isMainlineTimelineEvent(ev('agent_message', seat(LEAD), 'x', { to: [ENG] }), LEAD)).toBe(false);
    expect(isMainlineTimelineEvent(ev('agent_message', seat(ENG), 'x'), LEAD)).toBe(false);
    expect(isMainlineTimelineEvent(ev('review_request', seat(ENG), 'x', { to: [REV] }), LEAD)).toBe(false);
    expect(isMainlineTimelineEvent(ev('review_verdict', seat(REV), 'x', { to: [ENG] }), LEAD)).toBe(false);
    expect(isMainlineTimelineEvent(ev('handoff', seat(ENG), 'x', { to: [REV] }), LEAD)).toBe(false);
  });
});

describe('isEmptyAgentMessage', () => {
  it('only treats blank messages without steps or tool calls as empty', () => {
    expect(isEmptyAgentMessage(ev('agent_message', seat(ENG), '  '))).toBe(true);
    expect(
      isEmptyAgentMessage(ev('agent_message', seat(ENG), '', { payload: { steps: [{ kind: 'text', text: 'x' }] } })),
    ).toBe(false);
    expect(isEmptyAgentMessage(ev('agent_message', seat(ENG), '内容'))).toBe(false);
    expect(isEmptyAgentMessage(ev('review_request', seat(ENG), ''))).toBe(false);
  });
});

describe('groupTimelineItems + summarizeCollabRun', () => {
  const verdict = (round: number, blockers: number) =>
    ev('review_verdict', seat(REV), 'v', {
      payload: {
        round,
        verdict: blockers > 0 ? 'changes_requested' : 'approve',
        blockers: Array.from({ length: blockers }, () => ({})),
        suggestions: [],
      },
    });

  it('merges consecutive collaboration events into one run and keeps mainline events in place', () => {
    const items = groupTimelineItems(
      [
        ev('user_message', { kind: 'user' }, 'a'),
        ev('handoff', seat(LEAD), '[派活 -> @kernel-eng] t', { to: [ENG] }),
        ev('agent_message', seat(ENG), 'w'),
        ev('agent_message', seat(LEAD), '汇报'),
        ev('agent_message', seat(ENG), 'w2'),
      ],
      LEAD,
    );
    expect(items.map((i) => i.type)).toEqual(['event', 'collab', 'event', 'collab']);
    const run = items[1]!;
    expect(run.type === 'collab' && run.events).toHaveLength(2);
  });

  it('summarises review round trips with blocker count', () => {
    const events = [
      ev('review_request', seat(ENG), 'r', {
        fromSnapshot: { handle: 'kernel-eng', modelId: 'm', backend: 'claude-code' },
        payload: { round: 2, deliverySha: 'abc', diffStat: '' },
      }),
      ev('agent_message', seat(REV), '我会复测'),
      verdict(2, 4),
      ev('agent_message', seat(REV), '总结'),
      ev('agent_message', seat(ENG), '总结2'),
      ev('agent_message', seat(ENG), '总结3'),
    ];
    // 最新进展在前，完整链路进悬浮提示
    expect(summarizeCollabRun(events, handleOf)).toBe('reviewer 退回 · 累计 4 条阻断 · 共 6 条动态');
    expect(describeCollabChain(events, handleOf)).toBe('kernel-eng 提交第 2 轮审查 → reviewer 退回');
  });

  it('falls back to participants when no structured event exists', () => {
    const events = [ev('agent_message', seat(ENG), 'a'), ev('agent_message', seat(REV), 'b')];
    expect(summarizeCollabRun(events, handleOf)).toBe('@kernel-eng、@reviewer 协作 · 2 条动态');
  });

  it('extracts the first line of a handoff as its title', () => {
    expect(handoffTitle('[派活 -> @kernel-eng] 修复白名单\n细节……')).toBe('修复白名单');
    expect(handoffTitle('[派活 -> @kernel-eng]\n\n## 标题行\n正文')).toBe('标题行');
  });
});

describe('TimelineView information flow (review-replay scenario)', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  async function openReplay() {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { includeReviewReplay: true, withoutPendingItems: true });
    render(<App injectedClient={h.client} />);
    await user.click((await screen.findAllByText('修复权限白名单并走审查（回放场景）'))[0]!);
    await waitFor(() => expect(screen.getByTestId('timeline-activity-mode-switcher')).toBeInTheDocument());
    return user;
  }

  it('defaults to mainline, hides handoff / review raw events and shows folded team progress bars', async () => {
    await openReplay();
    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('把权限白名单的问题修一下，需要的话分工协作')).toBeInTheDocument();
    expect(screen.getByText(/白名单修复已经过两轮独立审查/)).toBeInTheDocument();
    expect(screen.queryByText(/针对第 1 个子问题/)).not.toBeInTheDocument();
    expect(screen.queryByTestId('compact-handoff')).not.toBeInTheDocument();
    expect(screen.getByTestId('timeline-activity-mode-switcher')).not.toHaveTextContent('已收起');

    const bars = screen.getAllByTestId('collab-run');
    expect(bars.length).toBeGreaterThanOrEqual(1);
    const text = bars.map((b) => b.textContent).join('\n');
    expect(text).toContain('reviewer 通过');
    expect(text).toContain('累计 4 条阻断');
    const chains = bars.map((b) => b.querySelector('[data-testid="collab-run-toggle"]')?.getAttribute('title') ?? '').join('\n');
    expect(chains).toContain('派活 → @kernel-eng');
    expect(chains).toContain('kernel-eng 提交第 1 轮审查 → reviewer 退回');
  });

  it('expands a team progress bar in place with the compact all-activity components', async () => {
    const user = await openReplay();
    const toggle = screen.getAllByTestId('collab-run-toggle')[0]!;
    await user.click(toggle);
    const run = toggle.closest('[data-testid="collab-run"]') as HTMLElement;
    expect(within(run).getByTestId('compact-handoff')).toBeInTheDocument();
    expect(within(run).getAllByTestId('compact-review_request').length).toBeGreaterThan(0);
    await user.click(toggle);
    expect(screen.queryByTestId('compact-handoff')).not.toBeInTheDocument();
  });

  it('filters all-activity mode by source and resets to everything', async () => {
    const user = await openReplay();
    expect(screen.queryByTestId('timeline-source-filter')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('timeline-mode-all'));
    const filter = screen.getByTestId('timeline-source-filter');
    await user.click(within(filter).getByRole('button', { name: '@kernel-eng' }));
    expect(within(filter).getByRole('button', { name: '@kernel-eng' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getAllByTestId('compact-review_request').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('compact-review_verdict')).not.toBeInTheDocument();
    expect(screen.queryByTestId('compact-handoff')).not.toBeInTheDocument();
    await user.click(within(filter).getByRole('button', { name: '全部' }));
    expect(screen.getByTestId('compact-handoff')).toBeInTheDocument();
    expect(screen.getAllByTestId('compact-review_verdict').length).toBeGreaterThan(0);
  });

  it('all-activity mode renders review / handoff events as expandable one-liners and drops empty member cards', async () => {
    const user = await openReplay();
    await user.click(screen.getByTestId('timeline-mode-all'));

    const handoff = screen.getByTestId('compact-handoff');
    expect(handoff).toHaveTextContent('派活 → @kernel-eng：请负责权限白名单修复（packages/kernel）。');
    expect(within(handoff).queryByText(/针对第 1 个子问题/)).not.toBeInTheDocument();
    await user.click(within(handoff).getByRole('button'));
    expect(within(handoff).getByText(/针对第 1 个子问题/)).toBeInTheDocument();

    const requests = screen.getAllByTestId('compact-review_request');
    expect(requests).toHaveLength(2);
    expect(requests[0]).toHaveTextContent('kernel-eng 提交第 1 轮审查');
    expect(requests[0]).not.toHaveTextContent('assignment=');
    await user.click(within(requests[0]!).getByRole('button'));
    expect(within(requests[0]!).getByText(/assignment=asg_rr1/)).toBeInTheDocument();

    const verdicts = screen.getAllByTestId('compact-review_verdict');
    expect(verdicts[0]).toHaveTextContent('reviewer 退回 第 1 轮 · 4 条阻断');
    expect(verdicts[1]).toHaveTextContent('reviewer 第 2 轮 审查通过');
    expect(within(verdicts[0]!).queryByText(/\[BLOCKER\]/)).not.toBeInTheDocument();

    // 空正文成员/主控消息不渲染（seq 2 为主控空消息，seq 5 为 kernel-eng 空消息）
    expect(document.getElementById('board-seq-2')).toBeNull();
    expect(document.getElementById('board-seq-5')).toBeNull();
  });

  it('integrates the lightweight activity mode switcher inline at the top of timeline content', async () => {
    await openReplay();
    const switcher = screen.getByTestId('timeline-activity-mode-switcher');
    expect(screen.getByTestId('timeline-content').contains(switcher)).toBe(true);
  });

  it('renders review_arbitration/review_check_result cleanly, expands collab group on search jump, and keeps checker receipt visible in focused view', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const now = Date.now();
    const arbEv = h.store.appendEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      from: { kind: 'seat', seatId: seed.leadId },
      body: '主控仲裁（第 2 轮）：已将 1 条阻断项降级为建议\n仲裁理由：这是详细的仲裁说明正文。',
      createdAt: now,
      payload: { type: 'review_arbitration', round: 2 },
    });
    h.store.appendEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: '审查复跑失败：npm run test (exit 1)\nFAIL detailed stack trace line',
      createdAt: now + 1,
      payload: {
        type: 'review_check_result',
        assignmentId: 'asg-1',
        checkerSeatId: seed.reviewerId,
        round: 2,
        reviewedSha: 'abc1234',
        script: 'test',
        result: { command: 'npm run test', status: 'failed', exitCode: 1, output: 'FAIL detailed stack trace line' },
      },
    });

    const { client } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'search/query') {
        return [{ taskId: seed.taskUiId, title: '打开预览，我要调UI', seq: arbEv.seq, snippet: '主控仲裁（第 2 轮）' }] as never;
      }
      return fb();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByTestId('timeline-activity-mode-switcher');

    // Mainline hides both internal collaboration receipts
    expect(screen.queryByTestId('review-arbitration-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-check-result-card')).not.toBeInTheDocument();

    // Global search jump into collapsed collab group auto-expands and mounts #board-seq-<arbEv.seq>
    await user.click(screen.getByRole('button', { name: /搜索/ }));
    const searchInput = await screen.findByPlaceholderText(/搜索任务标题/);
    await user.type(searchInput, '主控仲裁');
    await user.click(await screen.findByRole('option'));
    const jumpedArb = await screen.findByTestId('review-arbitration-card');
    expect(jumpedArb.id).toBe(`board-seq-${arbEv.seq}`);
    expect(jumpedArb.tagName).toBe('DETAILS');
    expect(jumpedArb.querySelector('summary')).toHaveTextContent('主控仲裁（第 2 轮）：已将 1 条阻断项降级为建议');
    expect(jumpedArb.querySelector('summary')).not.toHaveTextContent('这是详细的仲裁说明正文');
    expect(within(jumpedArb).queryByTestId('system-notice')).not.toBeInTheDocument();
    // Stays persistently expanded even after the 1.8s highlight clears, and remains manually collapsible
    await waitFor(() => expect(jumpedArb.className).not.toContain('seq-highlight'), { timeout: 3000 });
    expect(screen.getByTestId('review-arbitration-card')).toBeInTheDocument();

    // All-activity mode renders review_check_result with first-line summary only
    await user.click(screen.getByTestId('timeline-mode-all'));
    const chkCard = await screen.findByTestId('review-check-result-card');
    expect(chkCard.querySelector('summary')).toHaveTextContent('审查复跑失败：npm run test (exit 1)');
    expect(chkCard.querySelector('summary')).not.toHaveTextContent('FAIL detailed stack trace line');
    expect(chkCard.querySelector('pre')).toHaveTextContent('FAIL detailed stack trace line');

    // Focusing the checker seat (@审查官) keeps review_check_result visible via payload.checkerSeatId
    await user.click(within(document.querySelectorAll('aside')[1]!).getByText('审查官'));
    expect(await screen.findByTestId('focus-seat-header')).toHaveTextContent('@审查官 的会话');
    expect(screen.getByTestId('review-check-result-card')).toBeInTheDocument();
  });

  it('folds a member experience_recalled strip off mainline and reveals, scrolls and highlights it on search jump', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const recallEv = h.store.appendEvent({
      taskId: seed.taskUiId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: '已为 @审查官 主动召回 1 条工作区经验：「提审前跑 typecheck」',
      createdAt: Date.now(),
      payload: {
        type: 'experience_recalled', projectDir: '/tmp/recall-repo', seatId: seed.reviewerId, seatHandle: '审查官', turnId: null,
        entries: [{ id: 'exp_recall_1', scope: 'shared', seatHandle: null, category: 'playbook', title: '提审前跑 typecheck', matchedBy: 'fts' }],
      },
    });
    const { client } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'search/query') {
        return [{ taskId: seed.taskUiId, title: '打开预览，我要调UI', seq: recallEv.seq, snippet: '主动召回 1 条工作区经验' }] as never;
      }
      return fb();
    });
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByTestId('timeline-activity-mode-switcher');
    expect(screen.queryByTestId('experience-recalled-row')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /搜索/ }));
    await user.type(await screen.findByPlaceholderText(/搜索任务标题/), '主动召回');
    await user.click(await screen.findByRole('option'));
    const row = await screen.findByTestId('experience-recalled-row');
    expect(row.id).toBe(`board-seq-${recallEv.seq}`);
    expect(row).toHaveTextContent('@审查官 命中 1 条经验');
    await waitFor(() => expect(row.className).toContain('seq-highlight'));
    expect(scrollSpy.mock.contexts).toContain(row);
    scrollSpy.mockRestore();
  });

  it('per-delta streaming (sync & rAF) triggers 0 re-renders in BoardView, Sidebar, TopBar, Composer, RightPanel & historical rows', async () => {
    for (const batchMode of ['sync', 'raf'] as const) {
      const h = createKernelTestHarness();
      const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
      const { client, emit } = wrapKernelClient(h.client);
      const counts = { sidebar: 0, topbar: 0, composer: 0, rightPanel: 0, board: 0, timeline: 0 };
      const bump = (k: keyof typeof counts) => () => { counts[k] += 1; };

      const { unmount } = render(
        <SwarmProvider injectedClient={client} batchMode={batchMode}>
          <Tabs value="chat">
            <Profiler id="sidebar" onRender={bump('sidebar')}><Sidebar /></Profiler>
            <Profiler id="topbar" onRender={bump('topbar')}><TopBar /></Profiler>
            <Profiler id="composer" onRender={bump('composer')}><Composer /></Profiler>
            <Profiler id="rightPanel" onRender={bump('rightPanel')}><RightPanel /></Profiler>
            <Profiler id="board" onRender={bump('board')}><BoardView /></Profiler>
            <Profiler id="timeline" onRender={bump('timeline')}><TimelineView /></Profiler>
          </Tabs>
        </SwarmProvider>,
      );
      await screen.findByTestId('timeline-activity-mode-switcher');

      emit('engine/event', {
        taskId: seed.taskUiId, seatId: seed.leadId,
        event: { type: 'text_delta', sessionId: 'sess-b' as never, backend: 'claude-code', turnId: null, at: 1000, messageId: 'm-b', text: 'start ' },
      }, 800);
      await screen.findByTestId(`live-stream-${seed.leadId}`);

      const plainSpy = vi.spyOn(PlainMsgMod, 'tokenizePlainMessage');
      counts.sidebar = counts.topbar = counts.composer = counts.rightPanel = counts.board = counts.timeline = 0;

      const deltaCount = 100;
      for (let i = 0; i < deltaCount; i++) {
        act(() => {
          emit('engine/event', {
            taskId: seed.taskUiId, seatId: seed.leadId,
            event: { type: 'text_delta', sessionId: 'sess-b' as never, backend: 'claude-code', turnId: null, at: 1001 + i, messageId: 'm-b', text: `tok${i} ` },
          }, 801 + i);
        });
      }

      await waitFor(() => expect(screen.getByTestId(`live-stream-${seed.leadId}`)).toHaveTextContent(`tok${deltaCount - 1}`));
      expect(counts.sidebar).toBe(0);
      expect(counts.topbar).toBe(0);
      expect(counts.composer).toBe(0);
      expect(counts.rightPanel).toBe(0);
      expect(counts.board).toBe(0);
      expect(plainSpy).toHaveBeenCalledTimes(0);
      if (batchMode === 'sync') expect(counts.timeline).toBe(deltaCount);
      else expect(counts.timeline).toBeLessThan(deltaCount);
      plainSpy.mockRestore();
      unmount();
    }
  }, 15_000);

  it('renders rollback/fork actions only on lead task checkpoints, never on member cards or member focus view', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const now = Date.now();

    h.store.appendEvent({
      taskId: seed.taskUiId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: seed.leadId },
      body: '主控任务级检查点回复',
      turnId: 'turn-lead-task' as never,
      createdAt: now - 4000,
      payload: {
        turnEnd: { stopReason: 'end_turn', durationMs: 1200 },
        checkpoint: { key: 'kt_lead_task', scope: 'task', contextBeforeSeq: 1, before: true, after: true },
      },
    });
    h.store.appendEvent({
      taskId: seed.taskUiId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: seed.leadId },
      body: '主控旧版无 scope 历史检查点回复',
      turnId: 'turn-lead-legacy' as never,
      createdAt: now - 3000,
      payload: {
        turnEnd: { stopReason: 'end_turn', durationMs: 700 },
        checkpoint: { key: 'kt_lead_legacy', contextBeforeSeq: 1, before: true, after: true },
      },
    });
    h.store.appendEvent({
      taskId: seed.taskUiId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: seed.leadId },
      body: '主控成员级检查点回复',
      turnId: 'turn-lead-seat' as never,
      createdAt: now - 2000,
      payload: {
        turnEnd: { stopReason: 'end_turn', durationMs: 800 },
        checkpoint: { key: 'kt_lead_seat', scope: 'seat', contextBeforeSeq: 1, before: true, after: true },
      },
    });
    h.store.appendEvent({
      taskId: seed.taskUiId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: seed.backendId },
      body: '成员带检查点的汇报',
      turnId: 'turn-member-seat' as never,
      createdAt: now - 1000,
      payload: {
        turnEnd: { stopReason: 'end_turn', durationMs: 900 },
        checkpoint: { key: 'kt_member_seat', scope: 'seat', contextBeforeSeq: 2, before: true, after: true },
      },
    });

    render(
      <SwarmProvider injectedClient={h.client}>
        <TimelineView />
        <RightPanel />
      </SwarmProvider>,
    );

    // 主线视图：主控消息展示 1 组回退/分叉入口
    expect(await screen.findByText('主控任务级检查点回复')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '回退' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '分叉' })).toHaveLength(1);

    // 切到「全部动态」：成员卡片不展示回退/分叉按钮，仍只有主控那 1 组
    await user.click(screen.getByTestId('timeline-mode-all'));
    expect(await screen.findByText('成员带检查点的汇报')).toBeInTheDocument();
    const memberCard = screen.getByText('成员带检查点的汇报').closest('[data-testid^="member-work-card-"]')!;
    expect(within(memberCard as HTMLElement).queryByRole('button', { name: '回退' })).not.toBeInTheDocument();
    expect(within(memberCard as HTMLElement).queryByRole('button', { name: '分叉' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '回退' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '分叉' })).toHaveLength(1);

    // 切到成员聚焦视图：成员回合不显示回退/分叉按钮
    await user.click(within(document.querySelector('aside')!).getByText('后端大师'));
    expect(await screen.findByTestId('focus-seat-header')).toHaveTextContent('@后端大师 的会话');
    expect(screen.getByText('成员带检查点的汇报')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '回退' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '分叉' })).not.toBeInTheDocument();
  });
});
