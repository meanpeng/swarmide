import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  parseGatePayload,
  type BoardEvent,
  type BoardSeq,
  type CommandParams,
  type CommandResult,
  type RpcFrame,
  type StaffingProposalPayload,
} from '@swarmide/shared';
import type { DesktopRuntimeInfo, SwarmDesktopApi } from '@shared-desktop/desktopApi';
import { App } from '../App';
import { SwarmProvider } from '../store/SwarmContext';
import { Composer } from './Composer';
import { StaffingCard } from './cards/StaffingCard';
import {
  createKernelTestHarness,
  createTempDir,
  seedStandardWorkspace,
  wrapKernelClient,
} from '../test/kernelTestHarness';
import { expandActionDock } from './actionDockTestUtils';

const asSeq = (n: number) => n as BoardSeq;
const emptyCharter = (responsibility: string) => ({
  responsibility, deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [],
});

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('Round 1 & 3 blocking fixes regression suite (B02-B14)', () => {
  it('B02: switching tasks on DiffView clears previous merge preview and prevents cross-task merge/apply', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client: wrapper, calls } = wrapKernelClient(h.client, async (method, params, fallback) => {
      if (method === 'merge/preview') {
        const tid = (params as CommandParams<'merge/preview'>).taskId;
        return {
          targetBranch: 'main', targetHead: '88dc6ec',
          candidateSha: tid === seed.taskUiId ? 'c4f92a1' : '99aa11b',
          diffStat: '1 file changed, 2 insertions(+)', checks: [],
        } as CommandResult<typeof method>;
      }
      return fallback();
    });
    const user = userEvent.setup();
    render(<App injectedClient={wrapper} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await waitFor(() => expect(screen.getByTestId('merge-candidate-sha')).toHaveTextContent('c4f92a1'));
    expect(calls.filter((c) => c.method === 'merge/preview' && (c.params as { taskId: string }).taskId === seed.taskUiId)).toHaveLength(1);

    await user.click(screen.getByText('快速排查构建缓存问题'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.queryByTestId('merge-candidate-sha')).not.toBeInTheDocument();
    expect(calls.some((c) => c.method === 'merge/preview' && (c.params as { taskId: string }).taskId === seed.taskSoloId)).toBe(false);
    expect(calls.filter((c) => c.method === 'merge/apply')).toHaveLength(0);
  });

  it('B03: switching tasks closes @ popup immediately and dismissing a seat removes it immediately', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const delayedB = createDeferred<CommandResult<'task/get'>>();
    const delayedRefresh = createDeferred<CommandResult<'composer/mentionCandidates'>>();
    let candCalls = 0;
    const { client: wrapper } = wrapKernelClient(h.client, async (method, params, fallback) => {
      if (method === 'task/get' && (params as CommandParams<'task/get'>).taskId === seed.taskSoloId) {
        return (await delayedB.promise) as CommandResult<typeof method>;
      }
      if (method === 'composer/mentionCandidates' && ++candCalls >= 2) {
        return (await delayedRefresh.promise) as CommandResult<typeof method>;
      }
      return fallback();
    });

    const user = userEvent.setup();
    render(<App injectedClient={wrapper} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    await user.click(screen.getByTestId('composer-add-btn'));
    await user.click(screen.getByRole('menuitem', { name: /提及职位/ }));
    await waitFor(() => expect(screen.getByTestId('mention-popup')).toHaveTextContent('点子王'));

    await act(async () => {
      await h.client.call('seat/dismiss', { taskId: seed.taskUiId, seatId: seed.ideaId, discardUnmergedWork: false });
    });
    await waitFor(() => expect(screen.getByTestId('mention-popup')).not.toHaveTextContent('点子王'));

    await user.click(screen.getByText('快速排查构建缓存问题'));
    await waitFor(() => expect(screen.queryByTestId('mention-popup')).not.toBeInTheDocument());
    delayedB.resolve(await h.client.call('task/get', { taskId: seed.taskSoloId }));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
  });

  it('B04 & B05: late send ok does not wipe new typing; timeout retry reuses identical clientMessageId across task switch', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const sendDeferred = createDeferred<CommandResult<'composer/send'>>();
    const { client: w1 } = wrapKernelClient(h.client, async (m, _p, fb) =>
      m === 'composer/send' ? ((await sendDeferred.promise) as CommandResult<typeof m>) : fb(),
    );

    const user = userEvent.setup();
    const { unmount } = render(
      <SwarmProvider injectedClient={w1}>
        <Composer initialDoc={{ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '第一条消息' }] }] }} />
      </SwarmProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('composer-editor')).toHaveTextContent('第一条消息'));
    await user.click(screen.getByTestId('composer-send-btn'));
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('第二条补充');
    await act(async () => { sendDeferred.resolve({ ok: true, seq: asSeq(99), route: { mode: 'lead', mentions: [] } }); });
    expect(screen.getByTestId('composer-editor')).toHaveTextContent('第二条补充');
    unmount();

    const seenIds: string[] = [];
    const { client: w2 } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'composer/send') {
        seenIds.push((params as CommandParams<'composer/send'>).clientMessageId);
        if (seenIds.length === 1) throw new Error('RPC timeout after 30000ms: composer/send');
      }
      return fb();
    });
    render(<App injectedClient={w2} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('跨任务切回幂等测试');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(screen.getByTestId('send-error-banner')).toHaveTextContent('幂等去重'));
    await user.click(screen.getByText('快速排查构建缓存问题'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    await user.click(screen.getByText('打开预览，我要调UI'));
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(seenIds).toHaveLength(2));
    expect(seenIds[0]).toBe(seenIds[1]);
  });

  it('B06: board/appended during in-flight loadTaskBundle is folded and never overwritten', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const entered = createDeferred<void>();
    const candDeferred = createDeferred<CommandResult<'composer/mentionCandidates'>>();
    let delayedOnce = false;
    const { client: wrapper, emit } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'composer/mentionCandidates' && !delayedOnce) {
        delayedOnce = true;
        entered.resolve();
        return (await candDeferred.promise) as CommandResult<typeof m>;
      }
      return fb();
    });
    render(<App injectedClient={wrapper} />);
    await entered.promise;
    emit('board/appended', {
      event: {
        taskId: seed.taskUiId, seq: asSeq(99), kind: 'agent_message',
        from: { kind: 'seat', seatId: seed.leadId }, to: [], body: '并发刷新期间抵达的实时消息B06',
        refs: [], fromSnapshot: { handle: '主理', modelId: 'claude-opus-5-5', backend: 'claude-code' },
        payload: null, turnId: null, createdAt: Date.now(),
      },
    }, 999);
    candDeferred.resolve(await h.client.call('composer/mentionCandidates', { taskId: seed.taskUiId }));
    expect(await screen.findByText('并发刷新期间抵达的实时消息B06')).toBeInTheDocument();
  });

  it('B07: StrictMode double-mount cleans up listeners and surfaces runtime kernel crash status', async () => {
    const frameListeners = new Set<(frame: RpcFrame) => void>();
    const statusListeners = new Set<(info: DesktopRuntimeInfo) => void>();
    const okInfo: DesktopRuntimeInfo = {
      isElectron: true, kernelReady: true, kernelError: null,
      kernelEntryPath: '/fake/entry-electron.js', appVersion: '0.1.0', platform: 'darwin',
    };
    const fakeDesktop: SwarmDesktopApi = {
      getRuntimeInfo: async () => okInfo,
      retryKernel: async () => okInfo,
      requestKernelPort: async () => ({ ok: true }),
      sendKernelFrame: () => {},
      onKernelFrame: (cb) => { frameListeners.add(cb); return () => frameListeners.delete(cb); },
      onKernelStatus: (cb) => { statusListeners.add(cb); return () => statusListeners.delete(cb); },
      selectDirectory: async () => null, openInFinder: async () => ({ ok: true }),
      openInTerminal: async () => ({ ok: true }), notify: async () => {},
    };
    const prev = window.swarmDesktop;
    window.swarmDesktop = fakeDesktop;
    try {
      const { unmount } = render(<React.StrictMode><App /></React.StrictMode>);
      await waitFor(() => { expect(frameListeners.size).toBe(1); expect(statusListeners.size).toBe(1); });
      act(() => {
        for (const cb of statusListeners) cb({ ...okInfo, kernelReady: false, kernelError: 'Tutti 内核进程异常退出（code=1）。' });
      });
      await waitFor(() => {
        expect(screen.getByText(/内核进程异常退出/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: '重试连接' })).toBeInTheDocument();
      });
      unmount();
      expect(frameListeners.size).toBe(0);
      expect(statusListeners.size).toBe(0);
    } finally {
      window.swarmDesktop = prev;
    }
  });

  it('B09: StaffingCard requires double confirmation for full_access, locks read to read_only, and normalizes contradictory proposals', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    const capturedRows: unknown[] = [];
    const { client: wrapper } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'staffing/decide') capturedRows.push((params as CommandParams<'staffing/decide'>).rows);
      return fb();
    });
    const user = userEvent.setup();
    const payload: StaffingProposalPayload = {
      type: 'staffing_proposal', status: 'pending', rationale: '测试权限守卫',
      rows: [
        { handle: '高危执行者', charter: emptyCharter('执行脚本'), model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' }, permission: 'full_access', access: 'write', checks: [], candidateId: null },
        { handle: '只读调研员', charter: emptyCharter('只读调研'), model: { backend: 'antigravity', modelId: 'gemini-4-hydrogen-medium', effort: 'medium' }, permission: 'auto_edit', access: 'read', checks: [], candidateId: null },
      ],
    };

    render(<SwarmProvider injectedClient={wrapper}><StaffingCard taskId={seed.taskUiId} proposalSeq={seed.staffingSeq} payload={payload} /></SwarmProvider>);
    await screen.findByText('招聘计划审批');
    expect(screen.queryByText(/本职位只读由宿主拒绝审批保证/)).not.toBeInTheDocument();
    expect(screen.getByText(/该职位请求「完全放行」/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '调整 高危执行者 配置' }));
    expect((screen.getByLabelText('审批策略') as HTMLSelectElement).value).toBe('full_access');
    await user.click(screen.getByRole('button', { name: '调整 只读调研员 配置' }));
    const readPerm = screen.getByLabelText('审批策略') as HTMLSelectElement;
    expect(readPerm.value).toBe('read_only');
    expect(readPerm.disabled).toBe(true);

    await user.click(screen.getByRole('button', { name: '批准开工' }));
    expect(capturedRows).toHaveLength(0);
    expect(screen.getByRole('dialog', { name: '确认批准完全放行职位' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '确认风险并批准开工' }));
    await waitFor(() => expect(capturedRows).toHaveLength(1));
    const rows = capturedRows[0] as { access: string; permission: string }[];
    expect(rows[1]).toMatchObject({ access: 'read', permission: 'read_only' });
  });

  it('B10: SettingsView renders readOnlyEnforcement="none" honestly as 无只读保障', async () => {
    const h = createKernelTestHarness({ capabilities: { antigravity: { readOnlyEnforcement: 'none' } } });
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const user = userEvent.setup();
    render(<App injectedClient={h.client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });
    await user.click(screen.getByRole('button', { name: '设置' }));
    const diag = screen.queryByTestId('settings-nav-diagnostics');
    if (diag) await user.click(diag);
    expect(await screen.findByText('无只读保障')).toBeInTheDocument();
    expect(screen.queryByText('只读由宿主保证')).not.toBeInTheDocument();
  });

  it('B11 & Round 3 B06: global approval badge persists across tasks and stale task/get cannot resurrect denied approval', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    const staleBgGet = createDeferred<CommandResult<'task/get'>>();
    let bgCalls = 0;
    const { client: wrapper } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'task/get' && (params as CommandParams<'task/get'>).taskId === seed.taskUiId && ++bgCalls === 1) {
        return (await staleBgGet.promise) as CommandResult<typeof m>;
      }
      return fb();
    });
    const staleSnapshot = await h.client.call('task/get', { taskId: seed.taskUiId });

    const user = userEvent.setup();
    render(<App injectedClient={wrapper} />);
    await waitFor(() => expect(screen.getByTestId('composer-action-dock')).toHaveTextContent('待你处理4'));
    expect(screen.queryByTestId('global-approval-badge')).not.toBeInTheDocument();

    await expandActionDock();
    const card1 = await screen.findByTestId(`approval-card-${seed.regularApprovalId}`);
    await user.click(Array.from(card1.querySelectorAll('button')).find((b) => b.textContent === '拒绝')!);
    await waitFor(() => expect(screen.queryByTestId(`approval-card-${seed.regularApprovalId}`)).not.toBeInTheDocument());

    await act(async () => { staleBgGet.resolve(staleSnapshot); });
    await user.click(screen.getByText('快速排查构建缓存问题'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.getByTestId('global-approval-badge')).toHaveTextContent('3');

    await user.click(screen.getByTestId('global-approval-badge'));
    const tray = await screen.findByRole('dialog', { name: /待你处理/ });
    expect(tray).not.toHaveTextContent('运行动效帧率基准测试脚本');
    expect(tray).toHaveTextContent('清理工作树外临时基准目录');
  });

  it('B12: Real kernel diff event renders in DiffView and unifiedDiff: null does not wipe existing patch', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client: wrapper, emit } = wrapKernelClient(h.client);
    const user = userEvent.setup();
    render(<App injectedClient={wrapper} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    emit('engine/event', {
      taskId: seed.taskUiId, seatId: seed.backendId,
      event: { type: 'diff', sessionId: 'sess-t1-backend' as never, backend: 'codex', turnId: null, at: Date.now(), toolCallId: 'tc-1', path: 'src/x.ts', unifiedDiff: '@@ -1,1 +1,2 @@\n+export const keepMe = 1;\n' },
    }, 601);
    emit('engine/event', {
      taskId: seed.taskUiId, seatId: seed.ideaId,
      event: { type: 'diff', sessionId: 'sess-t1-idea' as never, backend: 'antigravity', turnId: null, at: Date.now() + 10, toolCallId: 'tc-2', path: 'src/x.ts', unifiedDiff: null },
    }, 602);

    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-workspace'));
    await waitFor(() => {
      expect(screen.getByText('src/x.ts')).toBeInTheDocument();
      expect(screen.getByTestId('code-diff-viewer').textContent).toContain('export const keepMe = 1;');
    });
  });

  it('B13 & B14: 0% context bar width stays 0% and malformed gate payloads safely fall back', async () => {
    expect(parseGatePayload({ type: 'staffing_proposal' })).toBeNull();
    expect(parseGatePayload({ type: 'brainstorm', topic: 'x' })).toBeNull();
    expect(parseGatePayload({ type: 'review_escalation', round: 2 })).toBeNull();
    expect(parseGatePayload({ type: 'field_record', record: { id: 'fr', seatHandle: 'a', summary: 's', confirmedByUser: false, metrics: {} } })).toBeNull();

    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client: wrapper } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'task/get') {
        const snap = (await fb()) as CommandResult<'task/get'>;
        return {
          ...snap,
          sessions: snap.sessions.map((s) => ({
            ...s,
            context: { usedTokens: 0, windowTokens: 1_000_000, fraction: 0, usedProvenance: 'reported' as const, windowProvenance: 'reported' as const, updatedAt: Date.now() },
          })),
        } as CommandResult<typeof m>;
      }
      if (m === 'board/page') {
        const page = (await fb()) as BoardEvent[];
        return [...page, {
          taskId: (params as CommandParams<'board/page'>).taskId, seq: asSeq(999), kind: 'gate',
          from: { kind: 'kernel' }, to: [], body: '畸形历史载荷回退文本', refs: [], fromSnapshot: null,
          payload: { type: 'staffing_proposal' }, turnId: null, createdAt: Date.now(),
        }] as CommandResult<typeof m>;
      }
      return fb();
    });
    render(<App injectedClient={wrapper} />);
    expect(await screen.findByText('畸形历史载荷回退文本')).toBeInTheDocument();
    expect(screen.getByTestId('context-headline')).toHaveTextContent('已使用 0%');
    expect(screen.getByTestId('context-progress-fill')).toHaveStyle({ width: '0%' });
  });

  it('Round 3 Task Isolation: creating a new task clears Task A liveStreams without leaking', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { projectDir: createTempDir('swarmide-iso-'), withoutPendingItems: true });
    const { client: wrapper, emit } = wrapKernelClient(h.client);
    const user = userEvent.setup();
    render(<App injectedClient={wrapper} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    emit('engine/event', {
      taskId: seed.taskUiId, seatId: seed.leadId,
      event: { type: 'text_delta', sessionId: 'sess-t1-lead' as never, backend: 'claude-code', turnId: null, at: Date.now(), messageId: 'm-1', text: '任务A专属实时流式输出' },
    }, 701);
    expect(await screen.findByText('任务A专属实时流式输出')).toBeInTheDocument();

    await user.click(screen.getByTestId('new-task-btn'));
    await screen.findByRole('heading', { name: '新任务' });
    expect(screen.queryByText('任务A专属实时流式输出')).not.toBeInTheDocument();

    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('全新任务B首条指令');
    await user.click(screen.getByTestId('composer-send-btn'));
    await screen.findByRole('heading', { name: '全新任务B首条指令' });
    expect(screen.queryByText('任务A专属实时流式输出')).not.toBeInTheDocument();
  });
});
