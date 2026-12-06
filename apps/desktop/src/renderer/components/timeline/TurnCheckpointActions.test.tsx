import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, Seat, SeatId, TaskId, TaskSnapshot, TurnCheckpointInfo, TurnCheckpointMarker } from '@swarmide/shared';
import { TurnCheckpointActions } from './TurnCheckpointActions';

const mocks = vi.hoisted(() => {
  const call = vi.fn();
  return {
    call,
    client: { call },
    snapshot: null as TaskSnapshot | null,
    boardEvents: [] as BoardEvent[],
    selectTask: vi.fn(),
    pushNotice: vi.fn(),
  };
});
vi.mock('../../store/SwarmContext', () => ({
  useSwarmSelector: (select: (s: unknown) => unknown) =>
    select({ client: mocks.client, snapshot: mocks.snapshot, boardEvents: mocks.boardEvents }),
  useSwarmActions: () => mocks,
}));

const event = { taskId: 'task-a' as TaskId, seq: 42 } as BoardEvent;
const checkpoint: TurnCheckpointMarker = { key: 'kt_test', scope: 'task', contextBeforeSeq: 40 as never, before: true, after: true };

function makeInfo(overrides: Partial<TurnCheckpointInfo> = {}): TurnCheckpointInfo {
  return {
    taskId: 'task-a' as TaskId,
    turnSeq: 42 as never,
    seatId: 'seat-lead' as SeatId,
    scope: 'task',
    before: true,
    after: true,
    rollbackImpact: {
      restoreMembers: [{ id: 'seat-eng' as SeatId, handle: '实现' }],
      dismissMembers: [{ id: 'seat-new' as SeatId, handle: '新招测试' }],
      restoreIntegration: true,
      leadUsesProjectDir: true,
      mergedIntoTarget: false,
      restoreBlockedReason: null,
    },
    ...overrides,
  };
}

function makeSnapshot(seatHandles: Array<{ id: string; handle: string }>): TaskSnapshot {
  return {
    task: { id: 'task-a' as TaskId, status: 'active' } as TaskSnapshot['task'],
    seats: seatHandles.map(({ id, handle }) => ({ id: id as SeatId, handle, lifecycle: 'active' }) as Seat),
    sessions: [],
    pendingApprovals: [],
    worktrees: [],
    headSeq: null,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.snapshot = makeSnapshot([{ id: 'seat-lead', handle: '主控' }, { id: 'seat-eng', handle: '实现' }]);
  mocks.boardEvents = [];
});

describe('TurnCheckpointActions', () => {
  it('loads rollback impact on open, shows affected members/hints, and sends the selected rollback mode', async () => {
    let resolveInfo!: (info: TurnCheckpointInfo) => void;
    const pendingInfo = new Promise<TurnCheckpointInfo>((resolve) => { resolveInfo = resolve; });
    mocks.call.mockImplementation((method: string) => {
      if (method === 'checkpoint/get') return pendingInfo;
      return Promise.resolve({ receiptSeq: 99 });
    });

    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await userEvent.click(screen.getByRole('button', { name: '回退' }));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('回退任务到本回合开始前');
    expect(dialog).toHaveTextContent('正在评估回退影响');
    expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
    expect(mocks.call).toHaveBeenCalledWith('checkpoint/get', { taskId: 'task-a', turnSeq: 42 });

    resolveInfo(makeInfo());
    const preview = await screen.findByTestId('rollback-impact');
    expect(preview).toHaveTextContent('将还原到本回合开始前');
    expect(preview).toHaveTextContent('@实现');
    expect(preview).toHaveTextContent('@新招测试');
    expect(preview).toHaveTextContent('无论是否还原文件，都会清理其独立工作树与会话');
    expect(preview).toHaveTextContent('主工作区里的直接文件改动不会被自动覆盖');

    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.call).toHaveBeenCalledTimes(1);

    mocks.call.mockImplementation((method: string) => {
      if (method === 'checkpoint/get') return Promise.resolve(makeInfo());
      return Promise.resolve({ receiptSeq: 100 });
    });

    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    await screen.findByTestId('rollback-impact');
    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
    expect(mocks.call).toHaveBeenLastCalledWith('checkpoint/rollback', {
      taskId: 'task-a', turnSeq: 42, mode: 'keep_changes', confirmed: true,
    });
    expect(mocks.pushNotice).toHaveBeenLastCalledWith('info', '已将任务回退到此回合开始前', 'task-a');

    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    await screen.findByTestId('rollback-impact');
    await userEvent.click(screen.getByRole('button', { name: '回退并还原文件' }));
    expect(mocks.call).toHaveBeenLastCalledWith('checkpoint/rollback', {
      taskId: 'task-a', turnSeq: 42, mode: 'restore_files', confirmed: true,
    });
  });

  it('disables restore_files and displays reason when restoreBlockedReason is present', async () => {
    const reason = '任务在该检查点后已合入目标分支，请保留改动回退，或从此回合分叉';
    mocks.call.mockResolvedValue(makeInfo({
      rollbackImpact: {
        restoreMembers: [],
        dismissMembers: [],
        restoreIntegration: false,
        leadUsesProjectDir: false,
        mergedIntoTarget: true,
        restoreBlockedReason: reason,
      },
    }));

    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    const preview = await screen.findByTestId('rollback-impact');
    expect(preview).toHaveTextContent(reason);
    expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeEnabled();
  });

  it('rejects legacy non-task checkpoints and disables rollback when get fails or before is unavailable', async () => {
    mocks.call.mockRejectedValueOnce(new Error('读取检查点失败'));
    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('读取检查点失败');
    expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '取消' }));

    mocks.call.mockResolvedValueOnce(makeInfo({ scope: undefined, rollbackImpact: undefined }));
    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('旧版单岗位检查点，不支持任务级回退');
    expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '取消' }));

    mocks.call.mockResolvedValueOnce(makeInfo({ before: false, rollbackImpact: undefined }));
    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('缺少可用的任务开始检查点');
    expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
  });

  it('refreshes impact and requires re-confirmation when a new member is hired after preview opens', async () => {
    const initialImpact = makeInfo({
      rollbackImpact: {
        restoreMembers: [{ id: 'seat-eng' as SeatId, handle: '实现' }],
        dismissMembers: [],
        restoreIntegration: true,
        leadUsesProjectDir: false,
        mergedIntoTarget: false,
        restoreBlockedReason: null,
      },
    });
    const updatedImpact = makeInfo({
      rollbackImpact: {
        restoreMembers: [{ id: 'seat-eng' as SeatId, handle: '实现' }],
        dismissMembers: [{ id: 'seat-b' as SeatId, handle: '后招B' }],
        restoreIntegration: true,
        leadUsesProjectDir: false,
        mergedIntoTarget: false,
        restoreBlockedReason: null,
      },
    });

    let currentImpact = initialImpact;
    mocks.call.mockImplementation((method: string) => {
      if (method === 'checkpoint/get') return Promise.resolve(currentImpact);
      return Promise.resolve({ receiptSeq: 101 });
    });

    const { rerender } = render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await userEvent.click(screen.getByRole('button', { name: '回退' }));
    const preview = await screen.findByTestId('rollback-impact');
    expect(preview).not.toHaveTextContent('@后招B');

    // 场景 1：弹窗未刷新前后台已招入 B，直接点确认时拦截执行并刷新预览，要求重新确认
    currentImpact = updatedImpact;
    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
    expect(await screen.findByTestId('rollback-impact-refreshed')).toBeInTheDocument();
    expect(screen.getByTestId('rollback-impact')).toHaveTextContent('@后招B');
    expect(mocks.call).not.toHaveBeenCalledWith('checkpoint/rollback', expect.anything());

    // 场景 2：store 收到新成员变更后自动刷新预览；用户再次确认后才执行回退
    const thirdImpact = makeInfo({
      rollbackImpact: {
        restoreMembers: [{ id: 'seat-eng' as SeatId, handle: '实现' }],
        dismissMembers: [
          { id: 'seat-b' as SeatId, handle: '后招B' },
          { id: 'seat-c' as SeatId, handle: '后招C' },
        ],
        restoreIntegration: true,
        leadUsesProjectDir: false,
        mergedIntoTarget: false,
        restoreBlockedReason: null,
      },
    });
    currentImpact = thirdImpact;
    mocks.snapshot = makeSnapshot([
      { id: 'seat-lead', handle: '主控' },
      { id: 'seat-eng', handle: '实现' },
      { id: 'seat-b', handle: '后招B' },
      { id: 'seat-c', handle: '后招C' },
    ]);
    rerender(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await waitFor(() => expect(screen.getByTestId('rollback-impact')).toHaveTextContent('@后招C'));
    expect(screen.getByTestId('rollback-impact-refreshed')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
    expect(mocks.call).toHaveBeenLastCalledWith('checkpoint/rollback', {
      taskId: 'task-a', turnSeq: 42, mode: 'keep_changes', confirmed: true,
    });
  });

  it('opens the new task after forking from the selected phase', async () => {
    mocks.call.mockResolvedValue({ task: { id: 'fork-task' } });
    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await userEvent.click(screen.getByRole('button', { name: '分叉' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('基于主控本回合开始前或结束后的任务快照创建新任务');
    await userEvent.click(screen.getByRole('button', { name: '从结束后分叉' }));
    expect(mocks.call).toHaveBeenCalledWith('checkpoint/fork', { taskId: 'task-a', turnSeq: 42, phase: 'after' });
    await waitFor(() => expect(mocks.selectTask).toHaveBeenCalledWith('fork-task'));
  });
});
