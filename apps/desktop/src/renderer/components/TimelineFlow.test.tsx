import { textTurnDelta } from '../test/componentTestHelpers';
import { Profiler } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardRecord, SeatId } from '@swarmide/shared';
import { Tabs, TooltipProvider } from '@/components/ui';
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
import { makeBoardEvent, renderWithSwarm } from '../test/componentTestHelpers';

const LEAD = 'seat-lead' as SeatId;
const ENG = 'seat-eng' as SeatId;
const REV = 'seat-rev' as SeatId;
const HANDLES: Record<string, string> = { [LEAD]: '主控', [ENG]: 'kernel-eng', [REV]: 'reviewer' };
const handleOf = (id: SeatId) => HANDLES[id];

let n = 0;
const ev = (kind: BoardRecord['kind'], from: BoardRecord['from'], body: string, extra: Partial<BoardRecord> = {}) =>
  makeBoardEvent({ seq: ++n, kind, from, body, createdAt: n, ...extra });
const seat = (id: SeatId) => ({ kind: 'seat', seatId: id }) as const;

describe('isMainlineTimelineEvent', () => {
  it.each([
    ['user message', () => ev('user_message', { kind: 'user' }, 'hi'), true],
    ['lead reply to user', () => ev('agent_message', seat(LEAD), '结论', { to: [] }), true],
    ['kernel notice', () => ev('system', { kind: 'kernel' }, '[额度受阻] @x'), true],
    ['stall system notice', () => ev('system', { kind: 'kernel' }, '[停滞] ...', { payload: { type: 'stall', stage: 1 } }), true],
    ['member ask_user gate', () => ev('gate', seat(ENG), 'q', { payload: { type: 'ask_user', question: '选哪个？', options: [], status: 'pending', seatHandle: 'kernel-eng' } }), true],
    ['lead handoff', () => ev('handoff', seat(LEAD), '[派活 -> @kernel-eng] x', { to: [ENG] }), false],
    ['lead directed message', () => ev('agent_message', seat(LEAD), 'x', { to: [ENG] }), false],
    ['member message', () => ev('agent_message', seat(ENG), 'x'), false],
    ['review_request', () => ev('review_request', seat(ENG), 'x', { to: [REV] }), false],
    ['review_verdict', () => ev('review_verdict', seat(REV), 'x', { to: [ENG] }), false],
    ['member handoff', () => ev('handoff', seat(ENG), 'x', { to: [REV] }), false],
  ])('%s -> %s', (_label, makeEv, expected) => {
    expect(isMainlineTimelineEvent(makeEv(), LEAD)).toBe(expected);
  });
});

describe('isEmptyAgentMessage', () => {
  it.each([
    ['blank agent_message', () => ev('agent_message', seat(ENG), '  '), true],
    ['blank with steps', () => ev('agent_message', seat(ENG), '', { payload: { hasSteps: true } }), false],
    ['non-empty text', () => ev('agent_message', seat(ENG), '内容'), false],
    ['non-agent_message', () => ev('review_request', seat(ENG), ''), false],
  ])('%s -> %s', (_label, makeEv, expected) => {
    expect(isEmptyAgentMessage(makeEv())).toBe(expected);
  });
});

describe('groupTimelineItems + summarizeCollabRun', () => {
  const verdict = (round: number, blockers: number) =>
    ev('review_verdict', seat(REV), 'v', {
      payload: { round, verdict: blockers > 0 ? 'changes_requested' : 'approve', blockers: Array.from({ length: blockers }, () => ({})), suggestions: [] },
    });

  it('merges consecutive collaboration events into one run and keeps mainline events in place', () => {
    const items = groupTimelineItems([
      ev('user_message', { kind: 'user' }, 'a'),
      ev('handoff', seat(LEAD), '[派活 -> @kernel-eng] t', { to: [ENG] }),
      ev('agent_message', seat(ENG), 'w'),
      ev('agent_message', seat(LEAD), '汇报'),
      ev('agent_message', seat(ENG), 'w2'),
    ], LEAD);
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
    expect(summarizeCollabRun(events, handleOf)).toBe('reviewer 退回 · 累计 4 条阻断 · 共 6 条动态');
    expect(describeCollabChain(events, handleOf)).toBe('kernel-eng 提交第 2 轮审查 → reviewer 退回');
  });

  it('falls back to participants when no structured event exists', () => {
    const events = [ev('agent_message', seat(ENG), 'a'), ev('agent_message', seat(REV), 'b')];
    expect(summarizeCollabRun(events, handleOf)).toBe('@kernel-eng、@reviewer 协作 · 2 条动态');
  });

  it('uses a typed handoff title independently of the body', () => {
    expect(handoffTitle({ payload: { title: '修复白名单' } })).toBe('修复白名单');
    expect(handoffTitle({ payload: null })).toBe('');
  });
});

describe('TimelineView information flow (review-replay scenario)', () => {
  beforeEach(() => { window.sessionStorage.clear(); });

  async function openReplay() {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { includeReviewReplay: true, withoutPendingItems: true });
    render(<App injectedClient={h.client} />);
    await user.click((await screen.findAllByText('修复权限白名单并走审查（回放场景）'))[0]!);
    await waitFor(() => expect(screen.getByTestId('timeline-activity-mode-switcher')).toBeInTheDocument());
    return user;
  }

  async function searchAndJump(user: ReturnType<typeof userEvent.setup>, query: string) {
    await user.click(screen.getByRole('button', { name: /搜索/ }));
    await user.type(await screen.findByPlaceholderText(/搜索任务标题/), query);
    await user.click(await screen.findByRole('option'));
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
    // One row per assignment, read from the assignment projection.
    const assignmentBar = bars.find((b) => b.getAttribute('data-assignment-id') === 'asg_rr1');
    expect(assignmentBar).toHaveTextContent('请负责权限白名单修复（packages/kernel）。第 2 轮通过 · 累计 4 条阻断已清');
    // Members' plain replies about the assignment fold into its row instead of a separate 「团队进度」 row.
    expect(bars.filter((b) => !b.getAttribute('data-assignment-id'))).toHaveLength(0);
    expect(text).not.toContain('提交第 2 轮审查');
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
    const arbEv = h.store.board.appendEvent({
      taskId: seed.taskUiId, kind: 'system', from: { kind: 'seat', seatId: seed.leadId },
      body: '主控仲裁（第 2 轮）：已将 1 条阻断项降级为建议\n仲裁理由：这是详细的仲裁说明正文。',
      createdAt: now, payload: { type: 'review_arbitration', round: 2 },
    });
    h.store.board.appendEvent({
      taskId: seed.taskUiId, kind: 'system', from: { kind: 'kernel' },
      body: '审查复跑失败：npm run test (exit 1)\nFAIL detailed stack trace line',
      createdAt: now + 1,
      payload: {
        type: 'review_check_result', assignmentId: 'asg-1', checkerSeatId: seed.reviewerId, round: 2,
        reviewedSha: 'abc1234', script: 'test', result: { command: 'npm run test', status: 'failed', exitCode: 1, output: 'FAIL detailed stack trace line' },
      },
    });

    const { client } = wrapKernelClient(h.client, async (m, _p, fb) =>
      m === 'search/query' ? ([{ taskId: seed.taskUiId, title: '打开预览，我要调UI', seq: arbEv.seq, snippet: '主控仲裁（第 2 轮）' }] as never) : fb(),
    );

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByTestId('timeline-activity-mode-switcher');

    expect(screen.queryByTestId('review-arbitration-card')).not.toBeInTheDocument();
    expect(screen.queryByTestId('review-check-result-card')).not.toBeInTheDocument();

    await searchAndJump(user, '主控仲裁');
    const jumpedArb = await screen.findByTestId('review-arbitration-card');
    expect(jumpedArb.id).toBe(`board-seq-${arbEv.seq}`);
    expect(jumpedArb.tagName).toBe('DETAILS');
    expect(jumpedArb.querySelector('summary')).toHaveTextContent('主控仲裁（第 2 轮）：已将 1 条阻断项降级为建议');
    expect(jumpedArb.querySelector('summary')).not.toHaveTextContent('这是详细的仲裁说明正文');
    expect(within(jumpedArb).queryByTestId('system-notice')).not.toBeInTheDocument();
    await waitFor(() => expect(jumpedArb.className).not.toContain('seq-highlight'), { timeout: 3000 });
    expect(screen.getByTestId('review-arbitration-card')).toBeInTheDocument();

    await user.click(screen.getByTestId('timeline-mode-all'));
    const chkCard = await screen.findByTestId('review-check-result-card');
    expect(chkCard.querySelector('summary')).toHaveTextContent('审查复跑失败：npm run test (exit 1)');
    expect(chkCard.querySelector('summary')).not.toHaveTextContent('FAIL detailed stack trace line');
    expect(chkCard.querySelector('pre')).toHaveTextContent('FAIL detailed stack trace line');

    await user.click(within(document.querySelectorAll('aside')[1]!).getByText('审查官'));
    expect(await screen.findByTestId('focus-seat-header')).toHaveTextContent('@审查官 的会话');
    expect(screen.getByTestId('review-check-result-card')).toBeInTheDocument();
  });

  it('folds a member experience_recalled strip off mainline and reveals, scrolls and highlights it on search jump', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const recallEv = h.store.board.appendEvent({
      taskId: seed.taskUiId, kind: 'system', from: { kind: 'kernel' },
      body: '已为 @审查官 主动召回 1 条工作区经验：「提审前跑 typecheck」', createdAt: Date.now(),
      payload: {
        type: 'experience_recalled', projectDir: '/tmp/recall-repo', seatId: seed.reviewerId, seatHandle: '审查官', turnId: null,
        entries: [{ id: 'exp_recall_1', scope: 'shared', seatHandle: null, category: 'playbook', title: '提审前跑 typecheck', matchedBy: 'fts' }],
      },
    });
    const { client } = wrapKernelClient(h.client, async (m, _p, fb) =>
      m === 'search/query' ? ([{ taskId: seed.taskUiId, title: '打开预览，我要调UI', seq: recallEv.seq, snippet: '主动召回 1 条工作区经验' }] as never) : fb(),
    );
    const scrollSpy = vi.spyOn(Element.prototype, 'scrollIntoView');

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByTestId('timeline-activity-mode-switcher');
    expect(screen.queryByTestId('experience-recalled-row')).not.toBeInTheDocument();

    await searchAndJump(user, '主动召回');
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
        <TooltipProvider><SwarmProvider injectedClient={client} batchMode={batchMode}>
          <Tabs value="chat">
            <Profiler id="sidebar" onRender={bump('sidebar')}><Sidebar /></Profiler>
            <Profiler id="topbar" onRender={bump('topbar')}><TopBar /></Profiler>
            <Profiler id="composer" onRender={bump('composer')}><Composer /></Profiler>
            <Profiler id="rightPanel" onRender={bump('rightPanel')}><RightPanel /></Profiler>
            <Profiler id="board" onRender={bump('board')}><BoardView /></Profiler>
            <Profiler id="timeline" onRender={bump('timeline')}><TimelineView /></Profiler>
          </Tabs>
        </SwarmProvider></TooltipProvider>,
      );
      await screen.findByTestId('timeline-activity-mode-switcher');

      emit('turn/item', textTurnDelta(seed.taskUiId, seed.leadId, 'start ', 1000), 800);
      await screen.findByTestId(`live-stream-${seed.leadId}`);

      const plainSpy = vi.spyOn(PlainMsgMod, 'tokenizePlainMessage');
      counts.sidebar = counts.topbar = counts.composer = counts.rightPanel = counts.board = counts.timeline = 0;

      const deltaCount = 100;
      for (let i = 0; i < deltaCount; i++) {
        act(() => {
          emit('turn/item', textTurnDelta(seed.taskUiId, seed.leadId, `tok${i} `, 1001 + i), 801 + i);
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

    for (const [seatId, body, turnId, key, scope, contextBeforeSeq, offset, durationMs] of [
      [seed.leadId, '主控任务级检查点回复', 'turn-lead-task', 'kt_lead_task', 'task', 1, 4000, 1200],
      [seed.leadId, '主控旧版无 scope 历史检查点回复', 'turn-lead-legacy', 'kt_lead_legacy', undefined, 1, 3000, 700],
      [seed.leadId, '主控成员级检查点回复', 'turn-lead-seat', 'kt_lead_seat', 'seat', 1, 2000, 800],
      [seed.backendId, '成员带检查点的汇报', 'turn-member-seat', 'kt_member_seat', 'seat', 2, 1000, 900],
    ] as const) {
      h.store.board.appendEvent({
        taskId: seed.taskUiId, kind: 'agent_message', from: { kind: 'seat', seatId }, body, turnId: turnId as never, createdAt: now - offset,
        payload: { turnEnd: { stopReason: 'end_turn', durationMs }, checkpoint: { key, ...(scope ? { scope } : {}), contextBeforeSeq, before: true, after: true } },
      });
    }

    renderWithSwarm(h.client, <><TimelineView /><RightPanel /></>);

    expect(await screen.findByText('主控任务级检查点回复')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '回退' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '分叉' })).toHaveLength(1);

    await user.click(screen.getByTestId('timeline-mode-all'));
    expect(await screen.findByText('成员带检查点的汇报')).toBeInTheDocument();
    const memberCard = screen.getByText('成员带检查点的汇报').closest('[data-testid^="member-work-card-"]') as HTMLElement;
    expect(within(memberCard).queryByRole('button', { name: '回退' })).not.toBeInTheDocument();
    expect(within(memberCard).queryByRole('button', { name: '分叉' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '回退' })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: '分叉' })).toHaveLength(1);

    await user.click(within(document.querySelector('aside')!).getByText('后端大师'));
    expect(await screen.findByTestId('focus-seat-header')).toHaveTextContent('@后端大师 的会话');
    expect(screen.getByText('成员带检查点的汇报')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '回退' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '分叉' })).not.toBeInTheDocument();
  });
});
