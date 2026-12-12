import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  parseGatePayload,
  type BoardEvent,
  type BoardSeq,
  type CommandParams,
  type CommandResult,
  type SeatId,
  type TaskId,
  type TurnId,
  type TurnStep,
} from '@swarmide/shared';
import { App } from '../App';
import * as TaskStateMod from '../store/taskState';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { makeBoardEvent, makeTurnFeedFixtures } from '../test/componentTestHelpers';
import { MarkdownContent } from './MarkdownContent';
import { isMainlineTimelineEvent } from './TimelineView';

const asSeq = (n: number) => n as BoardSeq;

describe('Timeline activity modes, progressive tool disclosure, Markdown & fallback rendering', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('MarkdownContent renders GFM tables, TimelineView keeps persisted steps, and slow models/quota never block startup', async () => {
    render(
      <MarkdownContent
        content={'## 排查摘要\n\n| 后端 | 状态 |\n| --- | --- |\n| Claude Code | 正常 |\n\n```ts\nexport const ok = true;\n```'}
      />,
    );
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制' })).toBeInTheDocument();

    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const feed = makeTurnFeedFixtures();
    const never = new Promise<never>(() => {});
    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'models/list') return (await never) as CommandResult<typeof m>;
      if (m === 'quota/refresh') throw new Error('RPC timeout: quota/refresh');
      if (m === 'board/page') {
        const page = (await fb()) as BoardEvent[];
        return [
          ...page,
          feed.event({
            taskId: (params as CommandParams<'board/page'>).taskId as TaskId,
            seq: asSeq(998),
            kind: 'agent_message',
            kernelTurnId: null,
            from: { kind: 'seat', seatId: seed.leadId },
            to: [],
            body: '前置段落\n\n收尾总结',
            refs: [],
            fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
            payload: {
              steps: [
                { kind: 'thought', text: '先检查' },
                { kind: 'text', text: '前置段落' },
                {
                  kind: 'tool',
                  toolCallId: 'tc-1',
                  name: 'Read',
                  toolKind: 'read',
                  title: '读取 persisted-config.json',
                  status: 'completed',
                  output: '{"ok":true}',
                },
                { kind: 'text', text: '收尾总结' },
              ],
              turnEnd: { stopReason: 'end_turn', durationMs: 3000 },
            },
            turnId: 'lead-turn' as TurnId,
            createdAt: Date.now(),
          }),
        ] as CommandResult<typeof m>;
      }
      return fb();
    });
    render(<App injectedClient={client} />);
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '打开预览，我要调UI' })).toBeInTheDocument();
      expect(screen.getByText('前置段落')).toBeInTheDocument();
      expect(screen.getByText('收尾总结')).toBeInTheDocument();
      expect(screen.getAllByTestId('turn-process-toggle').map((t) => t.textContent)).toEqual(['3 秒 · 查阅 1 项']);
    });
    expect(screen.queryByText('未能连接到 Tutti 内核')).not.toBeInTheDocument();
  });

  it('MarkdownContent streams incomplete fences, highlights @handle, ignores emails/code, and copies code', async () => {
    const user = userEvent.setup();
    render(
      <MarkdownContent
        content={
          '请 @ui-eng 和 @审查官 看看，联系 dev@example.com。\n\n```ts\nconst handle = "@not_a_mention";\nexport const ready = true;'
        }
        streaming
      />,
    );
    expect(screen.getAllByTestId('markdown-mention').map((el) => el.textContent)).toEqual(['@ui-eng', '@审查官']);
    const block = screen.getByTestId('markdown-code-block');
    expect(block).toHaveTextContent('export const ready = true;');
    await user.click(within(block).getByRole('button', { name: '复制' }));
    expect(within(block).getByText('已复制')).toBeInTheDocument();
  });

  it('Progressive tool disclosure & step timings across WorkLog, Shell tail, Multi-Edit, Swarm MCP & ToolInspector', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const shellLines = Array.from({ length: 20 }, (_, i) => `log-line-${i + 1}`).join('\n');
    const bigBody = Array.from({ length: 60 }, (_, i) => `const secretLine_${i + 1} = ${i + 1};`).join('\n');
    const leadSteps: TurnStep[] = [
      {
        kind: 'tool',
        toolCallId: 'tc-r',
        name: 'read_file',
        toolKind: 'read',
        title: 'read_file',
        input: { Path: '/repo/src/App.tsx', StartLine: 10, EndLine: 50 },
        output: bigBody,
        status: 'completed',
        startedAt: 1000,
        endedAt: 1450,
      },
      {
        kind: 'tool',
        toolCallId: 'tc-g',
        name: 'grep',
        toolKind: 'search',
        title: 'grep',
        input: { pattern: 'WorkLogFold', path: '/repo/src' },
        output: 'a:1\nb:2\nc:3',
        status: 'completed',
        startedAt: 1500,
        endedAt: 1620,
      },
      {
        kind: 'tool',
        toolCallId: 'tc-e',
        name: 'edit_file',
        toolKind: 'edit',
        title: 'edit_file',
        input: {
          Path: '/repo/src/Multi.ts',
          Edits: [
            { Target: 'const a = 1;', Replacement: 'const a = 10;' },
            { Target: 'const b = 2;', Replacement: 'const b = 20;' },
          ],
        },
        status: 'completed',
        startedAt: 2000,
        endedAt: 2300,
      },
      {
        kind: 'tool',
        toolCallId: 'tc-s',
        name: 'run_command',
        toolKind: 'execute',
        title: 'npm test',
        input: { CommandLine: 'npm run test -- --run' },
        output: shellLines,
        status: 'completed',
        startedAt: 3000,
        endedAt: 5200,
      },
      {
        kind: 'tool',
        toolCallId: 'tc-m1',
        name: 'mcp_swarm_propose_staffing',
        toolKind: 'mcp',
        title: 'propose_staffing',
        input: { rationale: '拆分', rows: [{ handle: 'ui-eng' }, { handle: 'reviewer' }] },
        output: '{"ok":true,"proposalSeq":7}',
        status: 'completed',
        startedAt: 6000,
        endedAt: 6150,
      },
      {
        kind: 'tool',
        toolCallId: 'tc-m2',
        name: 'mcp_swarm_propose_staffing',
        toolKind: 'mcp',
        title: 'propose_staffing',
        input: { rationale: '重试', rows: [{ handle: 'ui-eng' }, { handle: 'reviewer' }] },
        error: 'quota exhausted',
        status: 'failed',
        startedAt: 6200,
        endedAt: 6300,
      },
      {
        kind: 'tool',
        toolCallId: 'tc-m3',
        name: 'swarm.seat_context',
        toolKind: 'mcp',
        title: 'seat_context',
        input: {},
        output: '{"ok":true}',
        status: 'completed',
        startedAt: 6400,
        endedAt: 6450,
      },
      { kind: 'text', text: '已完成全部排查与改动。' },
    ];
    const memberSteps: TurnStep[] = [
      {
        kind: 'tool',
        toolCallId: 'tc-mr',
        name: 'read_file',
        toolKind: 'read',
        title: 'read_file',
        input: { Path: '/repo/src/server.ts' },
        output: 'export const port = 3000;',
        status: 'completed',
        startedAt: 8000,
        endedAt: 9500,
      },
      { kind: 'text', text: '后端契约检查完毕' },
    ];

    const feed = makeTurnFeedFixtures();
    const { client, calls } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'turn/steps') return feed.steps(params as CommandParams<'turn/steps'>) as CommandResult<typeof m>;
      if (m === 'board/page') {
        const page = (await fb()) as BoardEvent[];
        const taskId = (params as CommandParams<'board/page'>).taskId as TaskId;
        return [
          ...page,
          feed.event(
            makeBoardEvent({
              taskId,
              seq: 990,
              kind: 'agent_message',
              from: { kind: 'seat', seatId: 'seat-t1-lead' as SeatId },
              body: '已完成全部排查与改动。',
              fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
              payload: { steps: leadSteps, turnEnd: { stopReason: 'end_turn', durationMs: 6000 } },
              turnId: 'lead-turn' as TurnId,
              createdAt: Date.now(),
            }),
          ),
          feed.event(
            makeBoardEvent({
              taskId,
              seq: 991,
              kind: 'agent_message',
              from: { kind: 'seat', seatId: 'seat-t1-backend' as SeatId },
              body: '后端契约检查完毕',
              fromSnapshot: { handle: '后端大师', modelId: 'gpt-6.2-astra', backend: 'codex' },
              payload: { steps: memberSteps, turnEnd: { stopReason: 'end_turn', durationMs: 1500 } },
              turnId: 'member-turn' as TurnId,
              createdAt: Date.now() + 10,
            }),
          ),
        ] as CommandResult<typeof m>;
      }
      return fb();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findAllByTestId('turn-process-toggle');
    await user.click(screen.getByTestId('timeline-mode-all'));
    expect(calls.filter(({ method }) => method === 'turn/steps')).toHaveLength(0);
    await user.click(screen.getAllByTestId('turn-process-toggle')[0]!);

    const readList = await screen.findByTestId('read-tool-list');
    expect(calls.filter(({ method }) => method === 'turn/steps')).toHaveLength(1);
    for (const txt of ['App.tsx', 'L10-50', '450ms', '3 条结果']) expect(readList).toHaveTextContent(txt);
    expect(document.body).not.toHaveTextContent('secretLine_1');

    await user.click(within(within(readList).getByTestId('tool-row-read')).getByTestId('tool-inspect-btn'));
    const insp = await screen.findByTestId('tool-inspector-drawer');
    expect(within(insp).getByTestId('tool-inspector-duration')).toHaveTextContent('耗时 450ms');
    expect(within(insp).getByTestId('tool-inspector-output')).toHaveTextContent('secretLine_1');
    await user.click(within(insp).getByRole('button', { name: '关闭工具详情' }));

    const editCard = screen.getByTestId('tool-card-edit');
    expect(editCard).toHaveTextContent('2 处');
    await user.click(editCard.querySelector('button')!);
    await waitFor(() => {
      expect(screen.getByTestId('code-diff-viewer')).toHaveTextContent('+const a = 10;');
      expect(screen.getByTestId('code-diff-viewer')).toHaveTextContent('+const b = 20;');
    });

    const shellCard = screen.getByTestId('tool-card-shell');
    expect(shellCard).toHaveTextContent('2.2s');
    await user.click(shellCard.querySelector('button')!);
    expect(screen.getByTestId('shell-tail-notice')).toHaveTextContent('显示最后 8 / 共 20 行');
    expect(screen.getByTestId('shell-tail-preview')).toHaveTextContent('log-line-20');

    const swarmRows = screen.getAllByTestId('tool-row-swarm');
    expect(swarmRows).toHaveLength(2);
    expect(swarmRows[0]).toHaveTextContent('失败');
    expect(swarmRows[1]).toHaveTextContent('查看成员状态');
    expect(document.body).not.toHaveTextContent('"proposalSeq":7');

    await user.click(within(document.querySelectorAll('aside')[1]!).getByText('后端大师'));
    const focused = screen.getByTestId('timeline-content');
    await user.click(await within(focused).findByTestId('turn-process-toggle'));
    const mRow = await within(focused).findByTestId('tool-row-read');
    expect(mRow).toHaveTextContent('1.5s');
    await user.click(within(mRow).getByTestId('tool-inspect-btn'));
    expect(await screen.findByTestId('tool-inspector-output')).toHaveTextContent('port = 3000');
  });

  it('TimelineView activityMode persists across tabs/nav/remount, hides lead board_post to members, and isolates per-task modes', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const leadId = 'seat-t1-lead' as SeatId;
    const backendId = 'seat-t1-backend' as SeatId;
    const mkEv = (taskId: TaskId, seq: number, fromSeat: SeatId, to: SeatId[], body: string, handle: string) =>
      makeBoardEvent({
        taskId,
        seq,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: fromSeat },
        to,
        body,
        fromSnapshot: { handle, modelId: 'gpt-6.2-astra', backend: 'codex' },
        createdAt: Date.now() + seq,
      });
    const leadPost = mkEv('task-ui-polish' as TaskId, 960, leadId, [backendId], '[派活 -> @后端大师] 请实现契约', '主理');
    const leadReply = mkEv('task-ui-polish' as TaskId, 961, leadId, [], '主理正常回复用户的结论_961', '主理');
    const memMsg = mkEv('task-ui-polish' as TaskId, 950, backendId, [], '成员协作动态卡片内容_950', '后端大师');
    expect(isMainlineTimelineEvent(leadPost, leadId)).toBe(false);
    expect(isMainlineTimelineEvent(leadReply, leadId)).toBe(true);

    const makeClient = () =>
      wrapKernelClient(h.client, async (m, params, fb) => {
        if (m === 'board/page') {
          const page = (await fb()) as BoardEvent[];
          const tid = (params as CommandParams<'board/page'>).taskId as TaskId;
          if (tid === ('task-ui-polish' as TaskId)) return [...page, memMsg, leadPost, leadReply] as CommandResult<typeof m>;
          if (tid === ('task-solo-cache' as TaskId))
            return [...page, mkEv(tid, 962, 'seat-t2-helper' as SeatId, [], '任务B协作成员消息_962', '排查助手')] as CommandResult<
              typeof m
            >;
        }
        return fb();
      }).client;

    const user = userEvent.setup();
    const { unmount } = render(<App injectedClient={makeClient()} />);
    await screen.findByTestId('timeline-activity-mode-switcher');

    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('主理正常回复用户的结论_961')).toBeInTheDocument();
    expect(screen.queryByText('成员协作动态卡片内容_950')).not.toBeInTheDocument();
    expect(screen.queryByText(/请实现契约/)).not.toBeInTheDocument();

    await user.click(screen.getAllByTestId('collab-run-toggle').at(-1)!);
    expect(screen.getByText('成员协作动态卡片内容_950')).toBeInTheDocument();
    await user.click(screen.getByTestId('timeline-mode-all'));
    expect(screen.getByText(/请实现契约/)).toBeInTheDocument();

    await user.click(screen.getByTestId('timeline-mode-main'));
    for (const tab of ['看板', 'Diff', '对话']) await user.click(screen.getByRole('tab', { name: tab }));
    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /成员/ }));
    await user.click(screen.getByText('打开预览，我要调UI'));
    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');
    expect(window.sessionStorage.getItem(TaskStateMod.TIMELINE_ACTIVITY_MODE_KEY)).toContain('"task-ui-polish":"main"');

    await user.click(screen.getByText('快速排查构建缓存问题'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');
    await user.click(screen.getByTestId('timeline-mode-all'));
    expect(screen.getByText('任务B协作成员消息_962')).toBeInTheDocument();

    unmount();
    render(<App injectedClient={makeClient()} />);
    await screen.findByTestId('timeline-activity-mode-switcher');
    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');
  });

  it('0% context bar width stays 0% and malformed gate payloads safely fall back', async () => {
    for (const raw of [
      { type: 'staffing_proposal' },
      { type: 'roster_change', status: 'pending', rationale: 'x', seatIds: [], items: [], fingerprints: [] },
      { type: 'review_escalation', round: 2 },
      { type: 'field_record', record: { id: 'fr', seatHandle: 'a', summary: 's', confirmedByUser: false, metrics: {} } },
    ])
      expect(parseGatePayload(raw)).toBeNull();

    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client: wrapper } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'task/get') {
        const snap = (await fb()) as CommandResult<'task/get'>;
        return {
          ...snap,
          sessions: snap.sessions.map((s) => ({
            ...s,
            context: {
              usedTokens: 0,
              windowTokens: 1_000_000,
              fraction: 0,
              usedProvenance: 'reported' as const,
              windowProvenance: 'reported' as const,
              updatedAt: Date.now(),
            },
          })),
        } as CommandResult<typeof m>;
      }
      if (m === 'board/page') {
        const page = (await fb()) as BoardEvent[];
        return [
          ...page,
          makeBoardEvent({
            taskId: (params as CommandParams<'board/page'>).taskId,
            seq: 999,
            kind: 'gate',
            body: '畸形历史载荷回退文本',
            payload: { type: 'staffing_proposal' },
            createdAt: Date.now(),
          }),
        ] as CommandResult<typeof m>;
      }
      return fb();
    });
    render(<App injectedClient={wrapper} />);
    expect(await screen.findByText('畸形历史载荷回退文本')).toBeInTheDocument();
    expect(screen.getByTestId('context-headline')).toHaveTextContent('已使用 0%');
    expect(screen.getByTestId('context-progress-fill')).toHaveStyle({ width: '0%' });
  });
});
