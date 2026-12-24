import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { BoardEvent, Seat, SeatId, TaskId, TaskSnapshot, TurnCheckpointInfo, TurnCheckpointMarker } from '@swarmide/shared';
import { TurnCheckpointActions } from './TurnCheckpointActions';
import { makeSeat } from '../../test/componentTestHelpers';

const mocks = vi.hoisted(() => {
  const call = vi.fn();
  const controllers = {
    history: {
      getCheckpoint: (params: unknown) => call('checkpoint/get', params),
      rollbackCheckpoint: (params: unknown) => call('checkpoint/rollback', params),
      forkCheckpoint: (params: unknown) => call('checkpoint/fork', params),
    },
  };
  return {
    call,
    client: { call },
    controllers,
    snapshot: null as TaskSnapshot | null,
    boardEvents: [] as BoardEvent[],
    selectTask: vi.fn(),
    pushNotice: vi.fn(),
  };
});
vi.mock('../../store/SwarmContext', () => ({
  useSwarmStoreState: () => () => mocks,
  useSwarmSelector: (select: (s: unknown) => unknown) =>
    select({ client: mocks.client, snapshot: mocks.snapshot, boardEvents: mocks.boardEvents }),
  useSwarmActions: () => mocks,
  useSwarmControllers: () => mocks.controllers,
}));

async function chooseAction(name: '回退' | '分叉') {
  await userEvent.click(screen.getByRole('button', { name: '更多回合操作' }));
  await userEvent.click(await screen.findByRole('menuitem', { name }));
}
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
    seats: seatHandles.map(({ id, handle }) => makeSeat({ id: id as SeatId, handle }) as Seat),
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
    headSeq: null,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.snapshot = makeSnapshot([
    { id: 'seat-lead', handle: '主控' },
    { id: 'seat-eng', handle: '实现' },
  ]);
  mocks.boardEvents = [];
});

describe('TurnCheckpointActions', () => {
  it('loads rollback impact on open, shows affected members/hints, and sends the selected rollback mode', async () => {
    let resolveInfo!: (info: TurnCheckpointInfo) => void;
    const pendingInfo = new Promise<TurnCheckpointInfo>((resolve) => {
      resolveInfo = resolve;
    });
    mocks.call.mockImplementation((method: string) => (method === 'checkpoint/get' ? pendingInfo : Promise.resolve({ receiptSeq: 99 })));

    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await chooseAction('回退');

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('回退任务到本回合开始前');
    expect(dialog).toHaveTextContent('正在评估回退影响');
    expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
    expect(mocks.call).toHaveBeenCalledWith('checkpoint/get', { taskId: 'task-a', turnSeq: 42 });

    resolveInfo(makeInfo());
    const preview = await screen.findByTestId('rollback-impact');
    for (const txt of [
      '将还原到本回合开始前',
      '@实现',
      '@新招测试',
      '无论是否还原文件，都会清理其独立工作树与会话',
      '主工作区里的直接文件改动不会被自动覆盖',
    ]) {
      expect(preview).toHaveTextContent(txt);
    }

    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.call).toHaveBeenCalledTimes(1);

    mocks.call.mockImplementation((method: string) =>
      method === 'checkpoint/get' ? Promise.resolve(makeInfo()) : Promise.resolve({ receiptSeq: 100 }),
    );

    for (const [btnName, mode] of [
      ['回退并保留改动', 'keep_changes'],
      ['回退并还原文件', 'restore_files'],
    ] as const) {
      mocks.pushNotice.mockClear();
      await chooseAction('回退');
      await screen.findByTestId('rollback-impact');
      await userEvent.click(screen.getByRole('button', { name: btnName }));
      expect(mocks.call).toHaveBeenLastCalledWith('checkpoint/rollback', {
        taskId: 'task-a',
        turnSeq: 42,
        mode,
        confirmed: true,
      });
      expect(mocks.pushNotice).toHaveBeenLastCalledWith('info', '已将任务回退到此回合开始前', 'task-a');
    }
  });

  it('disables restore_files and displays reason when restoreBlockedReason is present', async () => {
    const reason = '任务在该检查点后已合入目标分支，请保留改动回退，或从此回合分叉';
    mocks.call.mockResolvedValue(
      makeInfo({
        rollbackImpact: {
          restoreMembers: [],
          dismissMembers: [],
          restoreIntegration: false,
          leadUsesProjectDir: false,
          mergedIntoTarget: true,
          restoreBlockedReason: reason,
        },
      }),
    );

    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await chooseAction('回退');
    expect(await screen.findByTestId('rollback-impact')).toHaveTextContent(reason);
    expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeEnabled();
  });

  it('rejects legacy non-task checkpoints and disables rollback when get fails or before is unavailable', async () => {
    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    const cases: Array<[() => void, string]> = [
      [() => mocks.call.mockRejectedValueOnce(new Error('读取检查点失败')), '读取检查点失败'],
      [
        () => mocks.call.mockResolvedValueOnce(makeInfo({ scope: undefined, rollbackImpact: undefined })),
        '旧版单成员检查点，不支持任务级回退',
      ],
      [() => mocks.call.mockResolvedValueOnce(makeInfo({ before: false, rollbackImpact: undefined })), '缺少可用的任务开始检查点'],
    ];
    for (const [setupMock, msg] of cases) {
      setupMock();
      await chooseAction('回退');
      expect(await screen.findByRole('alert')).toHaveTextContent(msg);
      expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeDisabled();
      expect(screen.getByRole('button', { name: '回退并还原文件' })).toBeDisabled();
      await userEvent.click(screen.getByRole('button', { name: '取消' }));
    }
  });

  it('refreshes impact and requires re-confirmation when a new member is hired after preview opens', async () => {
    const baseImpact = {
      restoreMembers: [{ id: 'seat-eng' as SeatId, handle: '实现' }],
      restoreIntegration: true,
      leadUsesProjectDir: false,
      mergedIntoTarget: false,
      restoreBlockedReason: null,
    };
    let currentImpact = makeInfo({ rollbackImpact: { ...baseImpact, dismissMembers: [] } });
    mocks.call.mockImplementation((method: string) =>
      method === 'checkpoint/get' ? Promise.resolve(currentImpact) : Promise.resolve({ receiptSeq: 101 }),
    );

    const { rerender } = render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await chooseAction('回退');
    expect(await screen.findByTestId('rollback-impact')).not.toHaveTextContent('@后招B');

    currentImpact = makeInfo({ rollbackImpact: { ...baseImpact, dismissMembers: [{ id: 'seat-b' as SeatId, handle: '后招B' }] } });
    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
    expect(await screen.findByTestId('rollback-impact-refreshed')).toBeInTheDocument();
    expect(screen.getByTestId('rollback-impact')).toHaveTextContent('@后招B');
    expect(mocks.call).not.toHaveBeenCalledWith('checkpoint/rollback', expect.anything());

    currentImpact = makeInfo({
      rollbackImpact: {
        ...baseImpact,
        dismissMembers: [
          { id: 'seat-b' as SeatId, handle: '后招B' },
          { id: 'seat-c' as SeatId, handle: '后招C' },
        ],
      },
    });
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
      taskId: 'task-a',
      turnSeq: 42,
      mode: 'keep_changes',
      confirmed: true,
    });
  });

  it('opens the new task after forking from the selected phase', async () => {
    mocks.call.mockResolvedValue({ task: { id: 'fork-task' } });
    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await chooseAction('分叉');
    expect(screen.getByRole('dialog')).toHaveTextContent('基于主控本回合开始前或结束后的任务快照创建新任务');
    await userEvent.click(screen.getByRole('button', { name: '从结束后分叉' }));
    expect(mocks.call).toHaveBeenCalledWith('checkpoint/fork', { taskId: 'task-a', turnSeq: 42, phase: 'after' });
    await waitFor(() => expect(mocks.selectTask).toHaveBeenCalledWith('fork-task'));
  });

  it('pins rollback to the shown state token and re-confirms after the kernel reports worktree drift', async () => {
    let token = 'tok-1';
    let rollbackCalls = 0;
    mocks.call.mockImplementation((method: string) => {
      if (method === 'checkpoint/get') return Promise.resolve(makeInfo({ stateToken: token }));
      if (method === 'checkpoint/rollback') {
        rollbackCalls++;
        if (rollbackCalls === 1) {
          token = 'tok-2';
          return Promise.reject(Object.assign(new Error('worktree drifted'), { code: 'conflict' }));
        }
        return Promise.resolve({ receiptSeq: 99 });
      }
      return Promise.resolve(undefined);
    });

    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await chooseAction('回退');
    await screen.findByTestId('rollback-impact');
    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));

    await waitFor(() => expect(screen.getByTestId('rollback-impact-refreshed')).toHaveTextContent('工作树在确认期间已发生变化'));
    const rollbacks = () => mocks.call.mock.calls.filter(([m]) => m === 'checkpoint/rollback');
    expect(rollbacks()[0]![1]).toMatchObject({ mode: 'keep_changes', confirmed: true, expectedStateToken: 'tok-1' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(mocks.pushNotice).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
    await waitFor(() => expect(rollbacks()).toHaveLength(2));
    expect(rollbacks()[1]![1]).toMatchObject({ expectedStateToken: 'tok-2' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(mocks.pushNotice).toHaveBeenCalledWith('info', '已将任务回退到此回合开始前', 'task-a');
  });

  it('refreshes instead of rolling back when the state token already moved before submit', async () => {
    let token = 'tok-1';
    mocks.call.mockImplementation((method: string) =>
      method === 'checkpoint/get' ? Promise.resolve(makeInfo({ stateToken: token })) : Promise.resolve({ receiptSeq: 99 }),
    );
    render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await chooseAction('回退');
    await screen.findByTestId('rollback-impact');
    token = 'tok-2';
    await userEvent.click(screen.getByRole('button', { name: '回退并还原文件' }));
    await waitFor(() => expect(screen.getByTestId('rollback-impact-refreshed')).toHaveTextContent('工作树在确认期间已发生变化'));
    expect(mocks.call.mock.calls.some(([m]) => m === 'checkpoint/rollback')).toBe(false);
  });

  it('a click on the old preview does not authorise a newer impact/token that a background refresh swapped in', async () => {
    const infoA = makeInfo({ stateToken: 'tok-A' });
    const infoB = makeInfo({
      stateToken: 'tok-B',
      rollbackImpact: {
        ...infoA.rollbackImpact!,
        dismissMembers: [...infoA.rollbackImpact!.dismissMembers, { id: 'seat-b' as SeatId, handle: '后招B' }],
      },
    });
    const gets: Array<(info: TurnCheckpointInfo) => void> = [];
    mocks.call.mockImplementation((method: string) =>
      method === 'checkpoint/get'
        ? new Promise<TurnCheckpointInfo>((r) => {
            gets.push(r);
          })
        : Promise.resolve({ receiptSeq: 99 }),
    );
    const view = render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await chooseAction('回退');
    gets.shift()!(infoA);
    await screen.findByTestId('rollback-impact');

    await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
    await waitFor(() => expect(gets).toHaveLength(1));
    const precheck = gets.shift()!;
    // A member update lands meanwhile: the background refresh swaps in impact B first.
    mocks.snapshot = makeSnapshot([
      { id: 'seat-lead', handle: '主控' },
      { id: 'seat-eng', handle: '实现' },
      { id: 'seat-b', handle: '后招B' },
    ]);
    view.rerender(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
    await waitFor(() => expect(gets).toHaveLength(1));
    gets.shift()!(infoB);
    await waitFor(() => expect(screen.getByTestId('rollback-impact')).toHaveTextContent('后招B'));
    precheck(infoB);

    await waitFor(() => expect(screen.getByRole('button', { name: '回退并保留改动' })).toBeEnabled());
    expect(mocks.call.mock.calls.some(([m]) => m === 'checkpoint/rollback')).toBe(false);
    expect(screen.getByTestId('rollback-impact-refreshed')).toBeInTheDocument();
  });
});

it('appends only the original user trigger after rollback and preserves live mentions and files', async () => {
  const key = 'swarmide.composer.task.task-a';
  localStorage.setItem(key, JSON.stringify({ text: '已有', mentions: [], attachments: [] }));
  mocks.boardEvents = [
    {
      kind: 'user_message',
      taskId: event.taskId,
      seq: 40,
      body: '@实现 @旧',
      payload: {
        mentions: [
          { handle: '实现', seatId: 'seat-eng', start: 0, end: 3 },
          { handle: '旧', seatId: 'gone', start: 4, end: 6 },
        ],
        attachments: [{ id: '1', name: 'a', path: '/tmp/a', kind: 'file' }],
      },
    } as BoardEvent,
  ];
  mocks.call.mockImplementation((method: string) => Promise.resolve(method === 'checkpoint/get' ? makeInfo() : { receiptSeq: 99 }));
  render(<TurnCheckpointActions event={event} checkpoint={checkpoint} />);
  await chooseAction('回退');
  await screen.findByTestId('rollback-impact');
  await userEvent.click(screen.getByRole('button', { name: '回退并保留改动' }));
  await waitFor(() =>
    expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({
      text: '已有\n\n@实现 @旧',
      mentions: [{ start: 4, end: 7, seatId: 'seat-eng' }],
      attachments: [{ path: '/tmp/a' }],
    }),
  );
});
