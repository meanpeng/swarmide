import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  parseGatePayload,
  type ApprovalId,
  type ApprovalRequest,
  type AskUserGatePayload,
  type BackendModelList,
  type BoardEvent,
  type BoardSeq,
  type CommandParams,
  type CommandResult,
  type EngineCapabilities,
  type EngineSession,
  type EngineSessionId,
  type ModelRef,
  type Seat,
  type SeatId,
  type TaskId,
  type TurnId,
} from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import * as SwarmContextMod from '../store/SwarmContext';
import * as StreamStateMod from '../store/streamState';
import * as TaskStateMod from '../store/taskState';
import { Composer } from './Composer';
import { isMainlineTimelineEvent } from './TimelineView';
import { MemberWorkCard, summarizeDiffStatBadge } from './timeline/MemberWorkCard';
import { ModelPicker, resolveBackendFollowUpCapability } from './ModelPicker';
import { AskUserWizard } from './cards/AskUserPanel';
import { SeatRecoveryBanner } from './cards/SeatRecoveryBanner';

const asTaskId = (s: string) => s as TaskId;
const asSeatId = (s: string) => s as SeatId;
const asSeq = (n: number) => n as BoardSeq;
const asTurnId = (s: string) => s as TurnId;
const asApprovalId = (s: string) => s as ApprovalId;
const asSessionId = (s: string) => s as EngineSessionId;

function createDeferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

const makeSeat = (overrides: Partial<Seat> = {}): Seat => ({
  id: asSeatId('seat-worker-1'), taskId: asTaskId('task-1'), handle: 'ui-eng', role: 'member',
  charter: { responsibility: '负责前端页面', deliverables: [], ownedPaths: ['apps/desktop/'], forbidden: [], autoApproveCommands: [] },
  model: { backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' },
  permission: 'auto_edit', access: 'write', lifecycle: 'active', runtime: 'idle', checks: [],
  candidateId: null, currentSessionId: null, worktree: null, lastReadSeq: null, statusReason: null,
  createdAt: 1000, dismissedAt: null, ...overrides,
});

const SAMPLE_MODEL_LISTS: BackendModelList[] = [
  { backend: 'claude-code', fetchedAt: 1000, error: null, models: [{ modelId: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high'], isDefault: true }] },
  { backend: 'codex', fetchedAt: 1000, error: null, models: [{ modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high'], isDefault: true }] },
  { backend: 'antigravity', fetchedAt: 1000, error: null, models: [{ modelId: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['medium', 'high'], isDefault: true }] },
];

const capBase = { streaming: true, interrupt: true, interruptKillsTools: true, compact: 'native' as const, resume: true, hostApprovals: true, mcpInjection: true, liveModelSwitch: true };
const SAMPLE_CAPABILITIES: EngineCapabilities[] = [
  { ...capBase, backend: 'claude-code', cliVersion: '2.0.0', protocolVersion: null, steer: 'native', contextUsage: 'reported', contextWindow: 'reported', quota: 'push', readOnlyEnforcement: 'cli' },
  { ...capBase, backend: 'codex', cliVersion: '0.5.0', protocolVersion: '2', steer: 'native', interruptKillsTools: false, contextUsage: 'reported', contextWindow: 'reported', quota: 'poll', readOnlyEnforcement: 'cli' },
  { ...capBase, backend: 'antigravity', cliVersion: '1.5.25', protocolVersion: '1', steer: 'native', contextUsage: 'estimated', contextWindow: 'table', quota: 'poll', readOnlyEnforcement: 'host_only' },
];

describe('Wave 1: SwarmContext split, TimelineView activityMode, ModelPicker, AskUserWizard, SeatRecoveryBanner & Notices', () => {
  beforeEach(() => { window.localStorage.clear(); window.sessionStorage.clear(); });

  it('SwarmContext preserves state & stream re-exports with exact pure behavior', () => {
    expect(SwarmContextMod.applyNormEvent).toBe(StreamStateMod.applyNormEvent);
    expect(SwarmContextMod.applySegmentFlushToStreams).toBe(StreamStateMod.applySegmentFlushToStreams);
    expect(SwarmContextMod.replayTaskStreamsFromSnapshot).toBe(StreamStateMod.replayTaskStreamsFromSnapshot);
    expect(SwarmContextMod.mergeBoardEvents).toBe(TaskStateMod.mergeBoardEvents);
    expect(SwarmContextMod.upsertSeat).toBe(TaskStateMod.upsertSeat);
    expect(SwarmContextMod.applyApprovalToPending).toBe(TaskStateMod.applyApprovalToPending);

    const taskId = asTaskId('task-split');
    const lead = makeSeat({ id: asSeatId('s-lead'), taskId, role: 'lead', handle: '主控' });
    const member = makeSeat({ id: asSeatId('s-mem'), taskId, role: 'member', handle: '后端' });
    const dismissed = makeSeat({ id: asSeatId('s-old'), taskId, lifecycle: 'dismissed', handle: '旧岗' });

    const seats = TaskStateMod.upsertSeat(TaskStateMod.upsertSeat([lead], member), { ...member, runtime: 'running' });
    expect(seats).toHaveLength(2);
    expect(seats[1]?.runtime).toBe('running');
    expect(TaskStateMod.deriveCandidatesFromSeats(taskId, [lead, member, dismissed]).map((c) => c.handle)).toEqual(['后端']);

    const sessionA: EngineSession = { id: asSessionId('sess-1'), taskId, seatId: member.id, backend: 'antigravity', nativeId: 'n1', model: member.model, cwd: '/tmp' as never, state: 'ready', successionReason: null, previousSessionId: null, context: null, rate: null, pid: null, createdAt: 100, closedAt: null };
    expect(TaskStateMod.upsertSession([sessionA], { ...sessionA, state: 'closed' })[0]?.state).toBe('closed');

    const ap: ApprovalRequest = { id: asApprovalId('ap-1'), taskId, seatId: member.id, sessionId: sessionA.id, backend: 'antigravity', nativeRequestId: 'nr-1', kind: 'command', title: 'Run test', command: 'npm test', paths: [], cwd: '/tmp' as never, hardGate: false, rawInput: {}, state: 'pending', decidedBy: null, createdAt: 100, decidedAt: null };
    expect(TaskStateMod.applyApprovalToPending(TaskStateMod.applyApprovalToPending([], ap), { ...ap, state: 'approved', decidedBy: 'user' })).toHaveLength(0);

    let streams = StreamStateMod.applyNormEvent({}, taskId, member.id, { type: 'turn_started', backend: 'antigravity', sessionId: sessionA.id, turnId: asTurnId('t1'), at: 1000 });
    streams = StreamStateMod.applyNormEvent(streams, taskId, member.id, { type: 'text_delta', backend: 'antigravity', sessionId: sessionA.id, turnId: asTurnId('t1'), messageId: null, text: 'Hello', at: 1050 });
    expect(streams[member.id]?.text).toBe('Hello');
    streams = StreamStateMod.applyNormEvent(streams, taskId, member.id, { type: 'turn_end', backend: 'antigravity', sessionId: sessionA.id, turnId: asTurnId('t1'), stopReason: 'end_turn', totals: null, durationMs: 100, at: 1100 });
    expect(streams[member.id]).toBeUndefined();
  });

  it('TimelineView activityMode persists across tabs/nav/remount, hides lead board_post to members, and isolates per-task modes', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const leadId = asSeatId('seat-t1-lead');
    const backendId = asSeatId('seat-t1-backend');
    const mkEv = (taskId: TaskId, seq: number, fromSeat: SeatId, to: SeatId[], body: string, handle: string): BoardEvent => ({
      taskId, seq: asSeq(seq), kind: 'agent_message', from: { kind: 'seat', seatId: fromSeat }, to, body, refs: [],
      fromSnapshot: { handle, modelId: 'gpt-6.2-astra', backend: 'codex' }, payload: null, turnId: null, createdAt: Date.now() + seq,
    });
    const leadPost = mkEv(asTaskId('task-ui-polish'), 960, leadId, [backendId], '[派活 -> @后端大师] 请实现契约', '主理');
    const leadReply = mkEv(asTaskId('task-ui-polish'), 961, leadId, [], '主理正常回复用户的结论_961', '主理');
    const memMsg = mkEv(asTaskId('task-ui-polish'), 950, backendId, [], '成员协作动态卡片内容_950', '后端大师');
    expect(isMainlineTimelineEvent(leadPost, leadId)).toBe(false);
    expect(isMainlineTimelineEvent(leadReply, leadId)).toBe(true);

    const makeClient = () => wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'board/page') {
        const page = (await fb()) as BoardEvent[];
        const tid = (params as CommandParams<'board/page'>).taskId as TaskId;
        if (tid === asTaskId('task-ui-polish')) return [...page, memMsg, leadPost, leadReply] as CommandResult<typeof m>;
        if (tid === asTaskId('task-solo-cache')) return [...page, mkEv(tid, 962, asSeatId('seat-t2-helper'), [], '任务B协作成员消息_962', '排查助手')] as CommandResult<typeof m>;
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
    await user.click(screen.getByRole('tab', { name: '看板' }));
    await user.click(screen.getByRole('tab', { name: 'Diff' }));
    await user.click(screen.getByRole('tab', { name: '对话' }));
    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /职位/ }));
    await user.click(screen.getByText('打开预览，我要调UI'));
    expect(screen.getByTestId('timeline-mode-main')).toHaveAttribute('aria-pressed', 'true');
    expect(window.sessionStorage.getItem(TaskStateMod.TIMELINE_ACTIVITY_MODE_KEY)).toContain('"task-ui-polish":"main"');

    // Task B independent mode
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

  it('ModelPicker shows plain model versions without steer badges and MemberWorkCard summarizes diff stat cleanly', () => {
    expect(resolveBackendFollowUpCapability('claude-code', SAMPLE_CAPABILITIES).supportsNativeSteer).toBe(true);
    expect(resolveBackendFollowUpCapability('antigravity', SAMPLE_CAPABILITIES).supportsNativeSteer).toBe(true);

    const { rerender, unmount } = render(
      <ModelPicker value={{ backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' }} modelLists={SAMPLE_MODEL_LISTS} open onOpenChange={() => {}} onChange={() => {}} />,
    );
    const popover = screen.getByTestId('model-picker-popover');
    expect(popover).not.toHaveTextContent('插话');
    expect(within(popover).getByRole('button', { name: /^Opus 5\.5\s*Claude Code$/ })).toBeInTheDocument();
    rerender(<ModelPicker value={{ backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }} modelLists={SAMPLE_MODEL_LISTS} open onOpenChange={() => {}} onChange={() => {}} />);
    expect(screen.getByTestId('model-picker-trigger')).toHaveTextContent('Opus 5.5');
    expect(within(screen.getByTestId('model-picker-popover')).getByRole('button', { name: /^Opus 5\.5/ })).toHaveAttribute('aria-pressed', 'true');
    unmount();

    const raw = ' a.ts | 25 +-\n 3 files changed, 72 insertions(+), 12 deletions(-)';
    expect(summarizeDiffStatBadge(raw)).toBe('3 文件 +72 -12');
    const ev: BoardEvent = { taskId: asTaskId('t1'), seq: asSeq(960), kind: 'review_request', from: { kind: 'seat', seatId: asSeatId('s1') }, to: [], body: '提交审查', refs: [], fromSnapshot: { handle: '后端大师', modelId: 'gpt-6.2-astra', backend: 'codex' }, payload: { diffStat: raw }, turnId: null, createdAt: Date.now() };
    render(<MemberWorkCard ev={ev} senderSeatId={asSeatId('s1')} handle="后端大师" backend="codex" modelId="gpt-6.2-astra" runtime="idle" diffStat={raw} isHighlighted={false} onOpenDrawer={() => {}} />);
    const badge = screen.getByTestId('member-work-card-diffstat');
    expect(badge).toHaveTextContent('3 文件 +72 -12');
    expect(badge.className).toContain('truncate');
    expect(badge.closest('#board-seq-960')?.className).toContain('overflow-hidden');
  });

  it('AskUserWizard supports single/multi-select, Other input, busy lock, error recovery, and parseGatePayload', async () => {
    const user = userEvent.setup();
    const deferred = createDeferred<void>();
    let attempt = 0;
    const onSubmit = vi.fn(async () => {
      if (++attempt === 1) { await deferred.promise; throw new Error('网络暂不可用'); }
    });
    const { unmount } = render(
      <AskUserWizard payload={{ type: 'ask_user', status: 'pending', question: '要使用哪种缓存方案？', options: ['内存 LRU', 'SQLite 持久化'] }} askerHandle="kernel-eng" onSubmit={onSubmit} onCancel={vi.fn()} />,
    );
    expect(screen.getByTestId('ask-user-submit-btn')).toBeDisabled();
    await user.click(screen.getByTestId('ask-user-option-0'));
    await user.click(screen.getByTestId('ask-user-option-1'));
    expect(screen.getByTestId('ask-user-option-0')).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByTestId('ask-user-option-1')).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByTestId('ask-user-submit-btn'));
    await user.click(screen.getByTestId('ask-user-submit-btn'));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith([{ questionIndex: 0, selectedOptions: ['SQLite 持久化'] }]);

    await act(async () => { deferred.resolve(); });
    expect(await screen.findByTestId('ask-user-error')).toHaveTextContent('网络暂不可用');
    await user.type(screen.getByTestId('ask-user-custom-input'), '并保留 7 天 TTL');
    expect(screen.getByTestId('ask-user-option-1')).toHaveAttribute('aria-checked', 'false');
    await user.click(screen.getByTestId('ask-user-submit-btn'));
    expect(onSubmit).toHaveBeenLastCalledWith([{ questionIndex: 0, selectedOptions: [], customText: '并保留 7 天 TTL' }]);
    unmount();

    const parsed = parseGatePayload({ type: 'ask_user', question: '覆盖平台？', options: ['macOS', 'Windows', 'Linux'], multiSelect: true }) as AskUserGatePayload;
    const onMulti = vi.fn();
    render(<AskUserWizard payload={parsed} askerHandle="主控" onSubmit={onMulti} onCancel={vi.fn()} />);
    await user.click(screen.getByTestId('ask-user-option-0'));
    await user.click(screen.getByTestId('ask-user-option-2'));
    await user.type(screen.getByTestId('ask-user-custom-input'), 'FreeBSD');
    await user.click(screen.getByTestId('ask-user-submit-btn'));
    await waitFor(() => expect(onMulti).toHaveBeenCalledWith([{ questionIndex: 0, selectedOptions: ['macOS', 'Linux'], customText: 'FreeBSD' }]));
  });

  it('SeatRecoveryBanner renders only for failed/quota_blocked seats and wires retry + inline model switch', async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(<SeatRecoveryBanner seat={makeSeat({ runtime: 'idle' })} onRetry={vi.fn()} onSwitchModel={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();

    const retryDef = createDeferred<void>();
    const onRetry = vi.fn(() => retryDef.promise);
    const onSwitch = vi.fn();
    const failed = makeSeat({ id: asSeatId('seat-503'), runtime: 'failed', statusReason: '503 No capacity' });
    rerender(<SeatRecoveryBanner seat={failed} onRetry={onRetry} onSwitchModel={onSwitch} />);
    expect(screen.getByTestId('seat-recovery-transient-badge')).toHaveTextContent('服务瞬时繁忙 · 可重试');
    await user.click(screen.getByTestId('seat-retry-btn-seat-503'));
    await user.click(screen.getByTestId('seat-retry-btn-seat-503'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () => { retryDef.resolve(); });
    await user.click(screen.getByTestId('seat-switch-model-btn-seat-503'));
    expect(onSwitch).toHaveBeenCalledWith(failed);

    const onSelectModel = vi.fn(async (_s: Seat, _m: ModelRef) => {});
    const quota = makeSeat({ id: asSeatId('seat-q'), runtime: 'quota_blocked', statusReason: '5 小时额度已用尽' });
    rerender(<SeatRecoveryBanner seat={quota} compact modelLists={SAMPLE_MODEL_LISTS} onSelectModel={onSelectModel} />);
    await user.click(screen.getByTestId('seat-switch-model-btn-seat-q'));
    await user.click(within(await screen.findByTestId('model-picker-popover')).getByText('Opus 5.5'));
    await waitFor(() => expect(onSelectModel).toHaveBeenCalledWith(quota, { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }));
  });

  it('Blocker 4: Composer computes send-time followUpMode synchronously even when previewRoute is delayed', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    await h.startRunningTurn(seed.taskUiId, seed.ideaId, '点子王运行中');
    h.store.updateSeat(seed.taskUiId, seed.backendId, { runtime: 'idle' });
    await h.startRunningTurn(seed.taskUiId, seed.backendId, '后端大师运行中');

    const delayedPreview = createDeferred<CommandResult<'composer/previewRoute'>>();
    const sent: CommandParams<'composer/send'>[] = [];
    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'composer/previewRoute' && (params as CommandParams<'composer/previewRoute'>).mentions.some((x) => x.seatId === seed.backendId)) {
        return (await delayedPreview.promise) as CommandResult<typeof m>;
      }
      if (m === 'composer/send') sent.push(params as CommandParams<'composer/send'>);
      return fb();
    });

    const user = userEvent.setup();
    render(
      <SwarmContextMod.SwarmProvider injectedClient={client}>
        <Composer initialDoc={{ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'seat-t1-idea', label: '点子王' } }, { type: 'text', text: ' 草稿' }] }] }} />
      </SwarmContextMod.SwarmProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('直接插话'));

    await user.click(screen.getByTestId('composer-editor'));
    await user.keyboard('{Control>}a{/Control}{Meta>}a{/Meta}{Backspace}');
    await user.click(screen.getByTestId('composer-add-btn'));
    await user.click(screen.getByRole('menuitem', { name: /提及职位/ }));
    await user.click(within(await screen.findByTestId('mention-popup')).getByRole('option', { name: /后端大师/ }));
    await user.keyboard('立刻插话到 Codex');

    expect(screen.getByTestId('steer-mode-badge')).toHaveTextContent('直接插话');
    await user.click(screen.getByTestId('composer-send-btn'));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.followUpMode).toBe('steer');
    delayedPreview.resolve({ route: { mode: 'direct', seatId: asSeatId('seat-t1-backend') }, rejections: [] });
  });

  it('Notices auto-dismiss by severity, pause on hover, deduplicate, and filter by activeTaskId', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, emit } = wrapKernelClient(h.client);
    render(<App injectedClient={client} />);
    await screen.findByRole('heading', { name: '打开预览，我要调UI' });

    vi.useFakeTimers();
    try {
      emit('kernel/notice', { level: 'info', message: '已同步上下文', taskId: asTaskId('task-ui-polish') }, 701);
      emit('kernel/notice', { level: 'info', message: '已同步上下文', taskId: asTaskId('task-ui-polish') }, 702);
      emit('kernel/notice', { level: 'warn', message: '仅属于任务B的告警', taskId: asTaskId('task-solo-cache') }, 703);
      emit('kernel/notice', { level: 'warn', message: '全局连接提示', taskId: null }, 704);

      const stack = screen.getByTestId('notice-toast-stack');
      expect(stack).toHaveTextContent('×2');
      expect(stack).toHaveTextContent('全局连接提示');
      expect(stack).not.toHaveTextContent('仅属于任务B的告警');

      const infoToast = screen.getByText('已同步上下文').closest('[data-testid^="notice-toast-"]')!;
      act(() => { infoToast.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
      emit('kernel/notice', { level: 'info', message: '已同步上下文', taskId: asTaskId('task-ui-polish') }, 705);
      act(() => { vi.advanceTimersByTime(5000); });
      expect(infoToast).toHaveTextContent('×3');

      act(() => { infoToast.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })); });
      act(() => { vi.advanceTimersByTime(4500); });
      expect(screen.queryByText('已同步上下文')).not.toBeInTheDocument();
      expect(screen.queryByText('全局连接提示')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
