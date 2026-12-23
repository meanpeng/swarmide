import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  parseGatePayload,
  type AskUserGatePayload,
  type BackendModelList,
  type BoardSeq,
  type CommandParams,
  type ModelRef,
  type Seat,
  type SeatId,
  type StaffingProposalPayload,
  type TaskId,
} from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { expandActionDock, pageDockTo } from './actionDockTestUtils';
import { bootStandardApp, createDeferred, makeSeat, makeStaffingRow, renderWithSwarm } from '../test/componentTestHelpers';
import { AskUserWizard } from './cards/AskUserPanel';
import { SeatRecoveryBanner } from './cards/SeatRecoveryBanner';
import { StaffingCard } from './cards/StaffingCard';

const SAMPLE_MODEL_LISTS: BackendModelList[] = [
  {
    backend: 'claude-code',
    fetchedAt: 1000,
    error: null,
    models: [{ modelId: 'claude-opus-5-5', label: 'Opus 5.5', efforts: ['low', 'medium', 'high'], isDefault: true }],
  },
  {
    backend: 'codex',
    fetchedAt: 1000,
    error: null,
    models: [{ modelId: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high'], isDefault: true }],
  },
  {
    backend: 'antigravity',
    fetchedAt: 1000,
    error: null,
    models: [{ modelId: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['medium', 'high'], isDefault: true }],
  },
];

describe('Gate cards, ActionDock, recovery banners, global approvals & notices', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it('ActionDock surfaces pending staffing and resolved staffing renders as 1-line receipt in chronological order', async () => {
    const h = createKernelTestHarness();
    const { taskUiId, leadId } = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const seq = await h.proposeStaffing(taskUiId, '招聘计划', [makeStaffingRow('调研员')]);
    h.store.board.appendEvent({
      taskId: taskUiId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: leadId },
      body: '我提议先招一名只读调研员，确认后开工。',
      createdAt: Date.now(),
    });
    const { client, calls } = wrapKernelClient(h.client);
    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    const dock = await expandActionDock();
    expect(dock).toHaveTextContent('调研员');
    const leadMsg = screen.getByText('我提议先招一名只读调研员，确认后开工。');
    const rejectBtn = Array.from(dock.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '拒绝' && !b.closest('[data-testid^="approval-card-"]'),
    )!;
    await user.click(rejectBtn);

    const receipt = await screen.findByTestId(`staffing-receipt-${seq}`);
    expect(receipt).toHaveTextContent('已拒绝招聘');
    expect(Boolean(leadMsg.compareDocumentPosition(receipt) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
    expect(receipt.querySelectorAll('select')).toHaveLength(0);
    expect(calls.filter((c) => c.method === 'task/get')).toHaveLength(1);
  });

  it('AskUserWizard supports single/multi-select, Other input, busy lock, error recovery, and parseGatePayload', async () => {
    const user = userEvent.setup();
    const deferred = createDeferred<void>();
    let attempt = 0;
    const onSubmit = vi.fn(async () => {
      if (++attempt === 1) {
        await deferred.promise;
        throw new Error('网络暂不可用');
      }
    });
    const { unmount } = render(
      <AskUserWizard
        payload={{
          type: 'ask_user',
          status: 'pending',
          questions: [{ question: '要使用哪种缓存方案？', options: ['内存 LRU', 'SQLite 持久化'] }],
        }}
        askerHandle="kernel-eng"
        onSubmit={onSubmit}
        onCancel={vi.fn()}
      />,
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

    await act(async () => {
      deferred.resolve();
    });
    expect(await screen.findByTestId('ask-user-error')).toHaveTextContent('网络暂不可用');
    await user.type(screen.getByTestId('ask-user-custom-input'), '并保留 7 天 TTL');
    expect(screen.getByTestId('ask-user-option-1')).toHaveAttribute('aria-checked', 'false');
    await user.click(screen.getByTestId('ask-user-submit-btn'));
    expect(onSubmit).toHaveBeenLastCalledWith([{ questionIndex: 0, selectedOptions: [], customText: '并保留 7 天 TTL' }]);
    unmount();

    const parsed = parseGatePayload({
      type: 'ask_user',
      questions: [{ question: '覆盖平台？', options: ['macOS', 'Windows', 'Linux'], multiSelect: true }],
    }) as AskUserGatePayload;
    const onMulti = vi.fn();
    render(<AskUserWizard payload={parsed} askerHandle="主控" onSubmit={onMulti} onCancel={vi.fn()} />);
    await user.click(screen.getByTestId('ask-user-option-0'));
    await user.click(screen.getByTestId('ask-user-option-2'));
    await user.type(screen.getByTestId('ask-user-custom-input'), 'FreeBSD');
    await user.click(screen.getByTestId('ask-user-submit-btn'));
    await waitFor(() =>
      expect(onMulti).toHaveBeenCalledWith([{ questionIndex: 0, selectedOptions: ['macOS', 'Linux'], customText: 'FreeBSD' }]),
    );
  });

  it.each(['host_crash', 'host_shutdown'])('offers explicit continuation for %s', async (statusReason) => {
    const seat = makeSeat({ runtime: 'idle', statusReason });
    const retry = vi.fn();
    render(<SeatRecoveryBanner seat={seat} onRetry={retry} />);
    expect(screen.getByText(/上次运行被中断/)).toBeVisible();
    expect(retry).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole('button', { name: '继续' }));
    expect(retry).toHaveBeenCalledWith(seat);
  });

  it('SeatRecoveryBanner renders for failed/quota_blocked seats and wires retry + inline model switch', async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(
      <SeatRecoveryBanner seat={makeSeat({ runtime: 'idle' })} onRetry={vi.fn()} onSwitchModel={vi.fn()} />,
    );
    expect(container).toBeEmptyDOMElement();

    const retryDef = createDeferred<void>();
    const onRetry = vi.fn(() => retryDef.promise);
    const onSwitch = vi.fn();
    const failed = makeSeat({ id: 'seat-503' as SeatId, runtime: 'failed', statusReason: '503 No capacity' });
    rerender(<SeatRecoveryBanner seat={failed} onRetry={onRetry} onSwitchModel={onSwitch} />);
    expect(screen.getByTestId('seat-recovery-transient-badge')).toHaveTextContent('服务瞬时繁忙 · 可重试');
    await user.click(screen.getByTestId('seat-retry-btn-seat-503'));
    await user.click(screen.getByTestId('seat-retry-btn-seat-503'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await act(async () => {
      retryDef.resolve();
    });
    await user.click(screen.getByTestId('seat-switch-model-btn-seat-503'));
    expect(onSwitch).toHaveBeenCalledWith(failed);

    const onSelectModel = vi.fn(async (_s: Seat, _m: ModelRef) => {});
    const quota = makeSeat({ id: 'seat-q' as SeatId, runtime: 'quota_blocked', statusReason: '5 小时额度已用尽' });
    rerender(<SeatRecoveryBanner seat={quota} compact modelLists={SAMPLE_MODEL_LISTS} onSelectModel={onSelectModel} />);
    await user.click(screen.getByTestId('seat-switch-model-btn-seat-q'));
    await user.click(within(await screen.findByTestId('model-picker-popover')).getByText('Opus 5.5'));
    await waitFor(() =>
      expect(onSelectModel).toHaveBeenCalledWith(quota, { backend: 'claude-code', modelId: 'claude-opus-5-5', effort: 'high' }),
    );
  });

  it('Notices auto-dismiss by severity, pause on hover, deduplicate, and filter by activeTaskId', async () => {
    const { emit } = await bootStandardApp({ withoutPendingItems: true });

    vi.useFakeTimers();
    try {
      emit('kernel/notice', { level: 'info', message: '已同步上下文', taskId: 'task-ui-polish' as TaskId }, 701);
      emit('kernel/notice', { level: 'info', message: '已同步上下文', taskId: 'task-ui-polish' as TaskId }, 702);
      emit('kernel/notice', { level: 'warn', message: '仅属于任务B的告警', taskId: 'task-solo-cache' as TaskId }, 703);
      emit('kernel/notice', { level: 'warn', message: '全局连接提示', taskId: null }, 704);

      const stack = screen.getByTestId('notice-toast-stack');
      expect(stack).toHaveTextContent('×2');
      expect(stack).toHaveTextContent('全局连接提示');
      expect(stack).not.toHaveTextContent('仅属于任务B的告警');

      const infoToast = screen.getByText('已同步上下文').closest('[data-testid^="notice-toast-"]')!;
      act(() => {
        infoToast.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      emit('kernel/notice', { level: 'info', message: '已同步上下文', taskId: 'task-ui-polish' as TaskId }, 705);
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(infoToast).toHaveTextContent('×3');

      act(() => {
        infoToast.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      });
      act(() => {
        vi.advanceTimersByTime(4500);
      });
      expect(screen.queryByText('已同步上下文')).not.toBeInTheDocument();
      expect(screen.queryByText('全局连接提示')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('StaffingCard shows the effective permissions from proposed access', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    const capturedRows: unknown[] = [];
    const { client: wrapper } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'staffing/decide') capturedRows.push((params as CommandParams<'staffing/decide'>).rows);
      return fb();
    });
    const user = userEvent.setup();
    const payload: StaffingProposalPayload = {
      type: 'staffing_proposal',
      status: 'pending',
      rationale: '测试权限守卫',
      rows: [
        makeStaffingRow('高危执行者', { access: 'write' }),
        makeStaffingRow('只读调研员', {
          model: { backend: 'antigravity', modelId: 'gemini-4-hydrogen-medium', effort: 'medium' },
          access: 'read',
        }),
      ],
    };

    renderWithSwarm(wrapper, <StaffingCard taskId={seed.taskUiId} proposalSeq={seed.staffingSeq} payload={payload} />);
    await screen.findByText('招聘额度不足');
    expect(screen.getByText('写·沙箱内自动编辑')).toBeInTheDocument();
    expect(screen.getByText('只读')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '调整 高危执行者 配置' }));
    expect(screen.queryByLabelText('审批策略')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '批准开工' }));
    await waitFor(() => expect(capturedRows).toHaveLength(1));
    expect((capturedRows[0] as { access: string }[])[1]).toMatchObject({ access: 'read' });
    expect((capturedRows[0] as unknown[])[1]).not.toHaveProperty('permission');
  });

  it('StaffingCard displays preset autoApproveCommands, accurate allowlist permission badge, and preserves explicit roleCategory across access toggle', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const capturedRows: unknown[] = [];
    const { client: wrapper } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'staffing/decide') capturedRows.push((params as CommandParams<'staffing/decide'>).rows);
      return fb();
    });
    const user = userEvent.setup();
    const payload: StaffingProposalPayload = {
      type: 'staffing_proposal',
      status: 'pending',
      rationale: '展示白名单与岗位分类',
      rows: [
        makeStaffingRow('构建专员', {
          roleCategory: 'verify',
          access: 'write',
          charter: {
            responsibility: '跑构建与测试',
            deliverables: [],
            ownedPaths: [],
            forbidden: [],
            autoApproveCommands: ['=npm test', 'npm run build *'],
          },
        }),
      ],
    };

    renderWithSwarm(wrapper, <StaffingCard taskId={seed.taskUiId} proposalSeq={10 as BoardSeq} payload={payload} />);
    await screen.findByText('招聘额度不足');
    expect(screen.getByText('写·沙箱内自动编辑')).toBeInTheDocument();
    const allowBox = screen.getByTestId('staffing-auto-approve-0');
    expect(allowBox).toHaveTextContent('=npm test');
    expect(allowBox).toHaveTextContent('npm run build *');

    await user.click(screen.getByRole('button', { name: '调整 构建专员 配置' }));
    expect((screen.getByLabelText('岗位分类') as HTMLSelectElement).value).toBe('verify');
    await user.selectOptions(screen.getByLabelText('读写权限'), 'read');
    expect((screen.getByLabelText('岗位分类') as HTMLSelectElement).value).toBe('verify');
  });

  it('global approval badge persists across tasks and stale attention/batch cannot resurrect denied approval', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    h.store.tasks.touchTask(seed.taskSoloId, Date.now() + 1000);
    const staleBgGet = createDeferred<void>();
    const entered = createDeferred<void>();
    const { client: wrapper } = wrapKernelClient(h.client, async (m, _params, fb) => {
      const result = await fb();
      if (m === 'attention/batch') {
        entered.resolve();
        await staleBgGet.promise;
      }
      return result;
    });
    const user = userEvent.setup();
    render(<App injectedClient={wrapper} />);
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    await entered.promise;
    await user.click(screen.getByTestId(`sidebar-task-${seed.taskUiId}`));
    await waitFor(() => expect(screen.getByTestId('composer-action-dock')).toHaveTextContent('待你处理4'));
    expect(screen.queryByTestId('global-approval-badge')).not.toBeInTheDocument();

    const card1 = await pageDockTo((dock) => within(dock).queryByTestId(`approval-card-${seed.regularApprovalId}`));
    await user.click(Array.from(card1.querySelectorAll('button')).find((b) => b.textContent === '拒绝')!);
    await waitFor(() => expect(screen.queryByTestId(`approval-card-${seed.regularApprovalId}`)).not.toBeInTheDocument());

    await act(async () => {
      staleBgGet.resolve();
    });
    await user.click(screen.getByText('快速排查构建缓存问题'));
    await screen.findByRole('heading', { name: '快速排查构建缓存问题' });
    expect(screen.getByTestId('global-approval-badge')).toHaveTextContent('3');

    await user.click(screen.getByTestId('global-approval-badge'));
    const tray = await screen.findByRole('dialog', { name: /待你处理/ });
    expect(tray).not.toHaveTextContent('运行动效帧率基准测试脚本');
    expect(tray).toHaveTextContent('清理工作树外临时基准目录');
  });
});
