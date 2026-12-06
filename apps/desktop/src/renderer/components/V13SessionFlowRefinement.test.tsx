import { beforeEach, describe, expect, it } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type {
  BoardEvent,
  BoardSeq,
  CommandParams,
  CommandResult,
  SeatId,
  TaskId,
  TaskSnapshot,
  TaskSummary,
  TurnId,
  TurnStep,
} from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { MarkdownContent } from './MarkdownContent';
import { groupTasksByWorkspace, PURE_CHAT_GROUP_KEY } from './Sidebar';

const asTaskId = (s: string) => s as TaskId;
const asSeq = (n: number) => n as BoardSeq;
const asSeatId = (s: string) => s as SeatId;
const asTurnId = (s: string) => s as TurnId;

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe('V1.3 Session Flow, Tool Disclosure, Stream Persistence, Queue 0.2.0 & Workspace Sidebar', () => {
  beforeEach(() => { window.localStorage.clear(); });

  it('MarkdownContent streams incomplete fences, highlights @handle, ignores emails/code, and copies code', async () => {
    const user = userEvent.setup();
    render(
      <MarkdownContent
        content={'请 @ui-eng 和 @审查官 看看，联系 dev@example.com。\n\n```ts\nconst handle = "@not_a_mention";\nexport const ready = true;'}
        streaming
      />,
    );
    expect(screen.getAllByTestId('markdown-mention').map((el) => el.textContent)).toEqual(['@ui-eng', '@审查官']);
    const block = screen.getByTestId('markdown-code-block');
    expect(block).toHaveTextContent('export const ready = true;');
    await user.click(within(block).getByRole('button', { name: '复制' }));
    expect(within(block).getByText('已复制')).toBeInTheDocument();
  });

  it('Progressive tool disclosure & 0.2.0 step timings across WorkLog, Shell tail, Multi-Edit, Swarm MCP & ToolInspector', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const shellLines = Array.from({ length: 20 }, (_, i) => `log-line-${i + 1}`).join('\n');
    const bigBody = Array.from({ length: 60 }, (_, i) => `const secretLine_${i + 1} = ${i + 1};`).join('\n');
    const leadSteps: TurnStep[] = [
      { kind: 'tool', toolCallId: 'tc-r', name: 'read_file', toolKind: 'read', title: 'read_file', input: { Path: '/repo/src/App.tsx', StartLine: 10, EndLine: 50 }, output: bigBody, status: 'completed', startedAt: 1000, endedAt: 1450 },
      { kind: 'tool', toolCallId: 'tc-g', name: 'grep', toolKind: 'search', title: 'grep', input: { pattern: 'WorkLogFold', path: '/repo/src' }, output: 'a:1\nb:2\nc:3', status: 'completed', startedAt: 1500, endedAt: 1620 },
      { kind: 'tool', toolCallId: 'tc-e', name: 'edit_file', toolKind: 'edit', title: 'edit_file', input: { Path: '/repo/src/Multi.ts', Edits: [{ Target: 'const a = 1;', Replacement: 'const a = 10;' }, { Target: 'const b = 2;', Replacement: 'const b = 20;' }] }, status: 'completed', startedAt: 2000, endedAt: 2300 },
      { kind: 'tool', toolCallId: 'tc-s', name: 'run_command', toolKind: 'execute', title: 'npm test', input: { CommandLine: 'npm run test -- --run' }, output: shellLines, status: 'completed', startedAt: 3000, endedAt: 5200 },
      { kind: 'tool', toolCallId: 'tc-m1', name: 'mcp_swarm_propose_staffing', toolKind: 'mcp', title: 'propose_staffing', input: { rationale: '拆分', rows: [{ handle: 'ui-eng' }, { handle: 'reviewer' }] }, output: '{"ok":true,"proposalSeq":7}', status: 'completed', startedAt: 6000, endedAt: 6150 },
      { kind: 'tool', toolCallId: 'tc-m2', name: 'mcp_swarm_propose_staffing', toolKind: 'mcp', title: 'propose_staffing', input: { rationale: '重试', rows: [{ handle: 'ui-eng' }, { handle: 'reviewer' }] }, error: 'quota exhausted', status: 'failed', startedAt: 6200, endedAt: 6300 },
      { kind: 'tool', toolCallId: 'tc-m3', name: 'swarm.seat_context', toolKind: 'mcp', title: 'seat_context', input: {}, output: '{"ok":true}', status: 'completed', startedAt: 6400, endedAt: 6450 },
      { kind: 'text', text: '已完成全部排查与改动。' },
    ];
    const memberSteps: TurnStep[] = [
      { kind: 'tool', toolCallId: 'tc-mr', name: 'read_file', toolKind: 'read', title: 'read_file', input: { Path: '/repo/src/server.ts' }, output: 'export const port = 3000;', status: 'completed', startedAt: 8000, endedAt: 9500 },
      { kind: 'text', text: '后端契约检查完毕' },
    ];

    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'board/page') {
        const page = (await fb()) as BoardEvent[];
        const taskId = (params as CommandParams<'board/page'>).taskId as TaskId;
        return [
          ...page,
          { taskId, seq: asSeq(990), kind: 'agent_message', from: { kind: 'seat', seatId: asSeatId('seat-t1-lead') }, to: [], body: '已完成全部排查与改动。', refs: [], fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' }, payload: { steps: leadSteps, turnEnd: { stopReason: 'end_turn', durationMs: 6000 } }, turnId: asTurnId('lead-turn'), createdAt: Date.now() },
          { taskId, seq: asSeq(991), kind: 'agent_message', from: { kind: 'seat', seatId: asSeatId('seat-t1-backend') }, to: [], body: '后端契约检查完毕', refs: [], fromSnapshot: { handle: '后端大师', modelId: 'gpt-6.2-astra', backend: 'codex' }, payload: { steps: memberSteps, turnEnd: { stopReason: 'end_turn', durationMs: 1500 } }, turnId: asTurnId('member-turn'), createdAt: Date.now() + 10 },
        ] as CommandResult<typeof m>;
      }
      return fb();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findAllByTestId('turn-process-toggle');
    await user.click(screen.getByTestId('timeline-mode-all'));
    await user.click(screen.getAllByTestId('turn-process-toggle')[0]!);

    const readList = screen.getByTestId('read-tool-list');
    expect(readList).toHaveTextContent('App.tsx');
    expect(readList).toHaveTextContent('L10-50');
    expect(readList).toHaveTextContent('450ms');
    expect(readList).toHaveTextContent('3 条结果');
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

  it('Queue E2E: explicit queue, snapshot restore, edit, send now, and remove across engines', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    await h.startRunningTurn(seed.taskUiId, seed.leadId, '主理运行中');
    await h.startRunningTurn(seed.taskUiId, seed.ideaId, '点子王运行中');

    const rpcLog: { method: string; params: unknown }[] = [];
    const { client } = wrapKernelClient(h.client, async (m, p, fb) => { rpcLog.push({ method: m as string, params: p }); return fb(); });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    const initialUserMsgs = (await h.client.call('board/page', { taskId: asTaskId('task-ui-polish'), limit: 200 })).filter((e) => e.kind === 'user_message').length;

    await user.click(await screen.findByTestId('composer-editor'));
    await user.keyboard('显式排队任务一');
    await user.click(await screen.findByTestId('followup-mode-toggle'));
    expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('已选排队');
    await user.click(screen.getByTestId('composer-send-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('显式排队任务一');
      expect(screen.getByTestId('queue-count-badge')).toHaveTextContent('1');
    });
    expect((rpcLog.find((r) => r.method === 'composer/send')!.params as { followUpMode?: string }).followUpMode).toBe('queue');
    expect((await h.client.call('board/page', { taskId: asTaskId('task-ui-polish'), limit: 200 })).filter((e) => e.kind === 'user_message')).toHaveLength(initialUserMsgs);

    // Switch tasks & restore queue
    await user.click(screen.getByTestId('sidebar-task-task-solo-cache'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.queryByTestId('composer-queue-bar')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await waitFor(() => expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('显式排队任务一'));

    // Edit & sendNow
    const qId1 = screen.getByTestId('composer-queue-bar').querySelector('li[data-testid^="queue-item-"]')!.getAttribute('data-testid')!.replace('queue-item-', '');
    await user.click(screen.getByTestId(`queue-edit-btn-${qId1}`));
    const editInput = screen.getByTestId(`queue-edit-input-${qId1}`);
    await user.clear(editInput);
    await user.type(editInput, '显式排队任务一（已修改）');
    await user.click(screen.getByTestId(`queue-save-btn-${qId1}`));
    await waitFor(() => expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('显式排队任务一（已修改）'));
    expect(rpcLog.some((r) => r.method === 'queue/update')).toBe(true);

    const sendsBefore = rpcLog.filter((r) => r.method === 'composer/send').length;
    await user.click(screen.getByTestId(`queue-send-now-btn-${qId1}`));
    await waitFor(() => {
      expect(screen.queryByTestId('composer-queue-bar')).not.toBeInTheDocument();
      expect(screen.getByText('显式排队任务一（已修改）')).toBeInTheDocument();
      expect(screen.getByTestId('steer-message-tag')).toHaveTextContent('中途插话');
    });
    expect(rpcLog.filter((r) => r.method === 'composer/send')).toHaveLength(sendsBefore);

    await user.click(within(document.querySelectorAll('aside')[1]!).getByText('点子王'));
    await waitFor(() => expect(screen.getByTestId('focus-seat-header')).toHaveTextContent('@点子王 的会话'));
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('给点子王的插话');
    expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('直接插话');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(h.agy.steered.some(({ input }) => input.text.includes('给点子王的插话'))).toBe(true));
    expect(h.agy.interrupts).toHaveLength(0);

    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('给点子王的排队消息');
    await user.click(screen.getByTestId('followup-mode-toggle'));
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(screen.getByTestId('composer-queue-bar')).toHaveTextContent('给点子王的排队消息'));
    const qId2 = screen.getByTestId('composer-queue-bar').querySelector('li[data-testid^="queue-item-"]')!.getAttribute('data-testid')!.replace('queue-item-', '');
    await user.click(screen.getByTestId(`queue-delete-btn-${qId2}`));
    await waitFor(() => expect(screen.queryByTestId('composer-queue-bar')).not.toBeInTheDocument());
    expect(rpcLog.some((r) => r.method === 'queue/remove')).toBe(true);
  });

  it('Delayed task/get replays post-asOfEventSeq turn_end, text_delta (dropping stale <=seq), and segment flush accurately', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    let delayedGet: ReturnType<typeof createDeferred<CommandResult<'task/get'>>> | null = null;
    let interceptB = false;

    const { client, emit } = wrapKernelClient(h.client, async (m, p, fb) => {
      if (m === 'task/get' && interceptB && (p as CommandParams<'task/get'>).taskId === asTaskId('task-solo-cache')) {
        delayedGet = createDeferred<CommandResult<'task/get'>>();
        return (await delayedGet.promise) as CommandResult<typeof m>;
      }
      return fb();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    interceptB = true;
    const baseB = await h.client.call('task/get', { taskId: asTaskId('task-solo-cache') });
    const leadB = baseB.task.leadSeatId;
    const switchToB = async () => {
      delayedGet = null;
      await user.click(screen.getByTestId('sidebar-task-task-solo-cache'));
      await waitFor(() => expect(delayedGet).not.toBeNull());
    };

    // A) turn_end > asOfEventSeq prevents ghost turn resurrection
    await switchToB();
    emit('engine/event', { taskId: asTaskId('task-solo-cache'), seatId: leadB, event: { type: 'turn_end', sessionId: 'sess-b' as never, backend: 'claude-code', turnId: asTurnId('t1'), at: 2000, stopReason: 'end_turn', totals: null, durationMs: 800 } }, 105);
    await act(async () => {
      delayedGet!.resolve({ ...baseB, asOfEventSeq: 100, activeTurns: [{ taskId: asTaskId('task-solo-cache'), seatId: leadB, backend: 'claude-code', sessionId: null, turnId: asTurnId('t1'), deliveredSeqs: [], segmentSeqs: [], steps: [{ kind: 'text', text: '幽灵回合T1' }], startedAt: 1000, updatedAt: 1500 }] } as TaskSnapshot);
    });
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.queryByText('幽灵回合T1')).not.toBeInTheDocument();

    // B) <= asOfEventSeq dropped, > asOfEventSeq replayed
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await switchToB();
    emit('engine/event', { taskId: asTaskId('task-solo-cache'), seatId: leadB, event: { type: 'text_delta', sessionId: 'sess-b' as never, backend: 'claude-code', turnId: asTurnId('t2'), at: 3050, messageId: 'm1', text: 'STALE_DUPE' } }, 199);
    emit('engine/event', { taskId: asTaskId('task-solo-cache'), seatId: leadB, event: { type: 'text_delta', sessionId: 'sess-b' as never, backend: 'claude-code', turnId: asTurnId('t2'), at: 3200, messageId: 'm2', text: ' after' } }, 201);
    await act(async () => {
      delayedGet!.resolve({
        ...baseB, asOfEventSeq: 200,
        activeTurns: [{
          taskId: asTaskId('task-solo-cache'), seatId: leadB, backend: 'claude-code', sessionId: null, turnId: asTurnId('t2'),
          deliveredSeqs: [], segmentSeqs: [],
          steps: [{ kind: 'tool', toolCallId: 'tc-r', name: 'read_file', toolKind: 'read', title: 'read_file', input: { Path: '/repo/src/cache.ts' }, output: 'ok', status: 'completed', startedAt: 2000, endedAt: 2650 }, { kind: 'text', text: 'before' }],
          startedAt: 2000, updatedAt: 3100,
        }],
      });
    });
    await waitFor(() => {
      const live = screen.getByTestId(`live-stream-${leadB}`);
      expect(live).toHaveTextContent('before after');
      expect(live).not.toHaveTextContent('STALE_DUPE');
    });
    // Once the lead writes, the tools before it fold away; their timing survives inside the fold.
    await user.click(within(screen.getByTestId(`live-stream-${leadB}`)).getByTestId('turn-process-toggle'));
    expect(screen.getByTestId(`live-stream-${leadB}`)).toHaveTextContent('650ms');

    // C) segment flush strips flushed text while keeping open tool and post-segment tail
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await switchToB();
    emit('board/appended', { event: { taskId: asTaskId('task-solo-cache'), seq: asSeq(88), kind: 'agent_message', from: { kind: 'seat', seatId: leadB }, to: [], body: 'flushed-prefix', refs: [], fromSnapshot: { handle: '主理', modelId: 'opus', backend: 'claude-code' }, payload: { segment: true, steps: [{ kind: 'text', text: 'flushed-prefix' }] }, turnId: asTurnId('t3'), createdAt: 4100 } }, 301);
    emit('engine/event', { taskId: asTaskId('task-solo-cache'), seatId: leadB, event: { type: 'text_delta', sessionId: 'sess-b' as never, backend: 'claude-code', turnId: asTurnId('t3'), at: 4200, messageId: 'm3', text: 'post-segment-tail' } }, 302);
    await act(async () => {
      delayedGet!.resolve({
        ...baseB, asOfEventSeq: 300,
        activeTurns: [{
          taskId: asTaskId('task-solo-cache'), seatId: leadB, backend: 'claude-code', sessionId: null, turnId: asTurnId('t3'),
          deliveredSeqs: [], segmentSeqs: [],
          steps: [{ kind: 'tool', toolCallId: 'tc-o', name: 'read_file', toolKind: 'read', title: 'read_file', input: { Path: '/repo/src/still-open.ts' }, status: 'in_progress', startedAt: 4000 }, { kind: 'text', text: 'flushed-prefix' }],
          startedAt: 4000, updatedAt: 4050,
        }],
      });
    });
    // The open lead turn renders in place: the flushed segment and the live tail share one turn block.
    await waitFor(() => {
      expect(screen.queryByTestId(`live-stream-${leadB}`)).not.toBeInTheDocument();
      const turn = screen.getAllByTestId('timeline-turn').at(-1)!;
      expect(within(turn).getByTestId('turn-process-tail')).toHaveTextContent('still-open.ts');
      const texts = within(turn).getAllByTestId('turn-text');
      expect(texts.at(-1)).toHaveTextContent('post-segment-tail');
      expect(texts.at(-1)).not.toHaveTextContent('flushed-prefix');
      expect(within(turn).getAllByText('flushed-prefix')).toHaveLength(1);
    });
  });

  it('Live streams & segment flushes preserve open tools across foreground, background, nav & tab switches', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    let omitActiveOnce = false;
    const { client } = wrapKernelClient(h.client, async (m, p, fb) => {
      if (m === 'task/get' && omitActiveOnce && (p as CommandParams<'task/get'>).taskId === seed.taskUiId) {
        omitActiveOnce = false;
        const { activeTurns: _omit, ...rest } = (await fb()) as CommandResult<'task/get'>;
        return rest as CommandResult<typeof m>;
      }
      return fb();
    });

    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    const turn = await h.startRunningTurn(seed.taskUiId, seed.leadId, '前景与后台流测试');
    act(() => {
      h.claude.emitNorm({ type: 'tool_call', sessionId: turn.handle.sessionId, backend: 'claude-code', turnId: turn.turnId, at: 1000, toolCallId: 'tc-fg', name: 'read_file', kind: 'read', title: 'read_file', input: { Path: '/repo/src/alpha.ts', StartLine: 1, EndLine: 25 }, status: 'in_progress' });
      h.claude.emitNorm({ type: 'text_delta', sessionId: turn.handle.sessionId, backend: 'claude-code', turnId: turn.turnId, at: 1100, messageId: 'm1', text: '段前文本' });
      h.claude.emitNorm({ type: 'steer_accepted', sessionId: turn.handle.sessionId, backend: 'claude-code', turnId: turn.turnId, at: 1150, text: '插话' });
    });
    await act(async () => {
      await h.orch.handleMcpTool({ taskId: seed.taskUiId, seatId: seed.leadId, role: 'lead' }, 'board_post', { silent: true, text: '同步' });
    });
    await waitFor(() => {
      const live = screen.getByTestId(`live-stream-${seed.leadId}`);
      expect(live).toHaveTextContent('alpha.ts');
      expect(live).toHaveTextContent('L1-25');
      expect(live).not.toHaveTextContent('段前文本');
      expect(screen.getByTestId('live-steered-badge')).toHaveTextContent('已接收插话');
    });

    // Survives nav & center tab switches
    await user.click(screen.getByRole('button', { name: '职位' }));
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(screen.getByRole('tab', { name: '对话' }));
    expect(screen.getByTestId(`live-stream-${seed.leadId}`)).toHaveTextContent('alpha.ts');

    // Switch to Task B -> emit completion + delta on Task A in background -> switch back without activeTurns
    await user.click(screen.getByTestId('sidebar-task-task-solo-cache'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    act(() => {
      h.claude.emitNorm({ type: 'tool_update', sessionId: turn.handle.sessionId, backend: 'claude-code', turnId: turn.turnId, at: 1350, toolCallId: 'tc-fg', status: 'completed', output: 'export const alphaResult = "ok";' });
      h.claude.emitNorm({ type: 'text_delta', sessionId: turn.handle.sessionId, backend: 'claude-code', turnId: turn.turnId, at: 1500, messageId: 'm2', text: '后台增量回复已保留' });
    });
    omitActiveOnce = true;
    await user.click(screen.getByTestId('sidebar-task-task-ui-polish'));
    await waitFor(() => {
      expect(screen.getByTestId(`live-stream-${seed.leadId}`)).toHaveTextContent('后台增量回复已保留');
    });
    await user.click(within(screen.getByTestId(`live-stream-${seed.leadId}`)).getByTestId('turn-process-toggle'));
    expect(screen.getByTestId(`live-stream-${seed.leadId}`)).toHaveTextContent('350ms');
    await user.click(within(screen.getByTestId(`live-stream-${seed.leadId}`)).getByTestId('tool-inspect-btn'));
    expect(await screen.findByTestId('tool-inspector-output')).toHaveTextContent('alphaResult');
  });

  it('Sidebar groups tasks by workspace with collapse, pure-chat bucket, path tooltip, and quick-create', async () => {
    const sampleTasks: TaskSummary[] = [
      { id: asTaskId('t-a'), title: '修复路由', status: 'active', projectDir: '/Users/dev/repos/swarmIDE', memberHandles: [], anyRunning: true, pendingApprovals: 1, updatedAt: 300 },
      { id: asTaskId('t-b'), title: '纯聊讨论', status: 'active', projectDir: null, memberHandles: [], anyRunning: false, pendingApprovals: 0, updatedAt: 400 },
      { id: asTaskId('t-c'), title: '已结束', status: 'completed', projectDir: '/Users/dev/repos/swarmIDE/', memberHandles: [], anyRunning: false, pendingApprovals: 0, updatedAt: 100 },
    ];
    const groups = groupTasksByWorkspace(sampleTasks);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ label: 'swarmIDE', anyRunning: true, pendingApprovals: 1 });
    expect(groups[1]).toMatchObject({ key: PURE_CHAT_GROUP_KEY, label: '纯对话' });

    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    await h.client.call('task/create', { title: '周末旅行计划纯聊', projectDir: null, lead: { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'medium' }, permission: 'auto_edit' });
    h.store.touchTask(seed.taskUiId, Date.now() + 200);

    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    const castGroup = await screen.findByTestId('workspace-group-cast');
    expect(within(castGroup).getByTestId('workspace-group-header')).toHaveAttribute('title', '/Users/dev/code/cast');
    expect(screen.getByTestId('workspace-group-pure-chat')).toHaveTextContent('周末旅行计划纯聊');

    await user.click(screen.getByTestId('workspace-toggle-cast'));
    expect(screen.queryByTestId('sidebar-task-task-solo-cache')).not.toBeInTheDocument();
    expect(within(castGroup).getByTestId('workspace-pending-badge')).toHaveTextContent('4');
    await user.click(screen.getByTestId('workspace-toggle-cast'));
    expect(screen.getByTestId('sidebar-task-task-solo-cache')).toBeInTheDocument();

    await user.click(screen.getByTestId('workspace-new-task-cast'));
    await screen.findByRole('heading', { name: '新任务' });
    expect(within(screen.getByRole('main')).getByTitle('/Users/dev/code/cast')).toBeInTheDocument();
    await user.click(screen.getByTestId('workspace-new-task-pure-chat'));
    expect(await screen.findByTestId('draft-pick-dir-btn')).toBeInTheDocument();
  });
});
