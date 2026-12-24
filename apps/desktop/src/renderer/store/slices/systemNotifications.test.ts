import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  AbsPath,
  ApprovalId,
  AttentionItem,
  BoardEvent,
  BoardSeq,
  EngineSessionId,
  SeatId,
  TaskId,
  TaskSummary,
  WorktreeInfo,
} from '@swarmide/shared';
import type { DesktopNotificationClick, DesktopNotificationOptions } from '@shared-desktop/desktopApi';
import { DEFAULT_NOTIFICATION_SETTINGS, type NotificationSettings } from '../../lib/notifications';
import { SyncContext } from '../sync/context';
import { SystemNotificationSlice } from './systemNotifications';
import { SwarmStore } from '../SwarmStore';
import { createKernelTestHarness } from '../../test/kernelTestHarness';

const T1 = 'task-1' as TaskId;
const T2 = 'task-2' as TaskId;
const S1 = 'seat-1' as SeatId;

const summary = (id: TaskId, overrides: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  title: id === T1 ? '修复登录问题' : '重构构建脚本',
  status: 'active',
  projectDir: '/tmp/repo' as AbsPath,
  memberHandles: [],
  avatarSlots: {},
  anyRunning: false,
  todoCount: 0,
  failedSeatCount: 0,
  activityState: 'idle',
  backgroundTaskCount: 0,
  lastResultAt: null,
  updatedAt: 1000,
  ...overrides,
});

const askUserItem = (taskId: TaskId, seq: number, owner: 'user' | 'lead' = 'user'): AttentionItem => ({
  source: 'gate',
  id: seq as BoardSeq,
  status: 'pending',
  taskId,
  lane: owner === 'lead' ? 'lead' : 'decision',
  owner,
  title: '确认部署环境',
  summary: '确认部署环境',
  actor: S1,
  createdAt: 1000,
  updatedAt: 1000,
  countsAsTodo: owner === 'user',
  detail: {
    type: 'ask_user',
    status: 'pending',
    askerSeatId: S1,
    askerHandle: '前端',
    questions: [{ question: '目标环境是预发还是生产？', options: ['预发', '生产'] }],
  },
});

const approvalItem = (taskId: TaskId, id: string): AttentionItem => ({
  source: 'approval',
  id: id as ApprovalId,
  status: 'pending',
  taskId,
  lane: 'decision',
  owner: 'user',
  title: '执行命令',
  summary: 'npm run deploy',
  actor: S1,
  createdAt: 1000,
  updatedAt: 1000,
  countsAsTodo: true,
  detail: {
    id: id as ApprovalId,
    taskId,
    seatId: S1,
    sessionId: 'sess-1' as EngineSessionId,
    backend: 'codex',
    nativeRequestId: 'req-1',
    title: '执行命令',
    kind: 'command',
    command: 'npm run deploy',
    paths: [],
    cwd: '/tmp/repo' as AbsPath,
    rawInput: {},
    hardGate: false,
    state: 'pending',
    decidedBy: null,
    createdAt: 1000,
    decidedAt: null,
  },
});

const integrationWt = (taskId: TaskId, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo => ({
  taskId,
  seatId: null,
  repoRoot: '/tmp/repo' as AbsPath,
  path: '/tmp/repo/.wt/int' as AbsPath,
  branch: 'swarm/int',
  baseSha: 'aaaa1111',
  headSha: 'aaaa1111',
  dirty: false,
  clonedDeps: [],
  state: 'ready',
  createdAt: 1000,
  ...overrides,
});

function createSlice(
  opts: {
    focused?: boolean;
    activeTaskId?: TaskId | null;
    settings?: NotificationSettings;
  } = {},
) {
  const ctx = new SyncContext(undefined, 'sync');
  ctx.setState({
    primaryNav: 'task',
    activeTaskId: opts.activeTaskId ?? T1,
    tasks: [summary(T1), summary(T2)],
  });
  let focused = opts.focused ?? false;
  let settings = opts.settings ?? DEFAULT_NOTIFICATION_SETTINGS;
  const sent: DesktopNotificationOptions[] = [];
  const slice = new SystemNotificationSlice(ctx, {
    getSettings: () => settings,
    isFocused: () => focused,
    dispatch: (o) => {
      sent.push(o);
      return true;
    },
  });
  return {
    ctx,
    slice,
    sent,
    setFocused: (v: boolean) => {
      focused = v;
    },
    setSettings: (s: NotificationSettings) => {
      settings = s;
    },
  };
}

describe('SystemNotificationSlice', () => {
  it('does not fire notifications for seeded bootstrap state', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.seedInitialTasks([summary(T1, { anyRunning: false, todoCount: 1 })]);
    slice.seedAttention(T1, [askUserItem(T1, 10), approvalItem(T1, 'ap-1')]);
    slice.seedWorktrees(T1, [integrationWt(T1, { headSha: 'bbbb2222', state: 'ready' })]);
    slice.markHydrated();

    // Re-emitting the same seeded items must not notify
    slice.onAttentionUpdated(T1, [askUserItem(T1, 10), approvalItem(T1, 'ap-1')]);
    slice.onWorktreeUpdated(integrationWt(T1, { headSha: 'bbbb2222', state: 'ready' }));
    expect(sent).toEqual([]);
  });

  it('notifies for new ask_user and approval items, deduplicates, and ignores lead-owned gates', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.markHydrated();

    slice.onAttentionUpdated(T1, [askUserItem(T1, 11, 'user'), askUserItem(T1, 12, 'lead'), approvalItem(T1, 'ap-2')]);
    // Duplicate push should not re-notify
    slice.onAttentionUpdated(T1, [askUserItem(T1, 11, 'user'), approvalItem(T1, 'ap-2')]);

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      title: '需要你回答 · 修复登录问题',
      body: '目标环境是预发还是生产？',
      click: { taskId: T1, tab: 'chat' },
    });
    expect(sent[1]).toMatchObject({
      title: '需要审批 · 修复登录问题',
      body: 'npm run deploy',
      click: { taskId: T1, tab: 'chat' },
    });
  });

  it('consolidates integration worktree updates during a running turn into one merge confirmation notification', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.seedInitialTasks([summary(T1, { anyRunning: true })]);
    slice.seedWorktrees(T1, [integrationWt(T1)]);
    slice.markHydrated();

    // Two member branches integrated during the same round
    slice.onWorktreeUpdated(integrationWt(T1, { headSha: 'bbbb2222', state: 'ready' }));
    slice.onWorktreeUpdated(integrationWt(T1, { headSha: 'cccc3333', state: 'ready' }));
    expect(sent).toEqual([]);

    // Round finishes -> single merge confirmation notification (no duplicate turnEnded)
    slice.onTaskSummaryUpdated(T1, summary(T1, { anyRunning: false, todoCount: 0 }));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: '等待合入确认 · 修复登录问题',
      click: { taskId: T1, tab: 'diff' },
    });
  });

  it('suppresses historical replay for unseeded background tasks with pre-existing todos', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.seedInitialTasks([summary(T1, { anyRunning: false, todoCount: 0 }), summary(T2, { anyRunning: false, todoCount: 1 })]);
    slice.markHydrated();

    // Background T2 receives attention/updated before hydrateBackground finished: first snapshot seeds without storm
    slice.onAttentionUpdated(T2, [askUserItem(T2, 10, 'user')]);
    expect(sent).toEqual([]);

    // Subsequent new item on T2 notifies normally
    slice.onAttentionUpdated(T2, [askUserItem(T2, 10, 'user'), approvalItem(T2, 'ap-new')]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toBe('需要审批 · 重构构建脚本');
  });

  it('notifies when a gate is handed over from lead to user with the same seq', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.markHydrated();

    // Initially lead-owned -> ignored and NOT marked as seen
    slice.onAttentionUpdated(T1, [askUserItem(T1, 15, 'lead')]);
    expect(sent).toEqual([]);

    // Handed over to user with same seq -> notifies
    slice.onAttentionUpdated(T1, [askUserItem(T1, 15, 'user')]);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toBe('需要你回答 · 修复登录问题');
  });

  it('falls back to turnEnded when mergeConfirmation is disabled, and clears pendingMerge if paused with todos', () => {
    const { slice, sent, setSettings } = createSlice({ focused: false });
    slice.seedInitialTasks([summary(T1, { anyRunning: true }), summary(T2, { anyRunning: true })]);
    slice.seedWorktrees(T1, [integrationWt(T1)], 1);
    slice.seedWorktrees(T2, [integrationWt(T2)], 1);
    slice.markHydrated();

    // T1: mergeConfirmation disabled, turnEnded enabled -> still notifies turnEnded
    setSettings({
      ...DEFAULT_NOTIFICATION_SETTINGS,
      events: { ...DEFAULT_NOTIFICATION_SETTINGS.events, mergeConfirmation: false, turnEnded: true },
    });
    slice.onWorktreeUpdated(integrationWt(T1, { headSha: 'bbbb2222', state: 'ready' }), 2);
    slice.onTaskSummaryUpdated(T1, summary(T1, { anyRunning: false, todoCount: 0 }));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.title).toBe('回合已结束 · 修复登录问题');

    // T2: pauses with todoCount > 0 -> pendingMerge is consumed and does not leak to next round
    setSettings(DEFAULT_NOTIFICATION_SETTINGS);
    slice.onWorktreeUpdated(integrationWt(T2, { headSha: 'cccc3333', state: 'ready' }), 2);
    slice.onTaskSummaryUpdated(T2, summary(T2, { anyRunning: false, todoCount: 1 }));
    expect(sent).toHaveLength(1);
    slice.onTaskSummaryUpdated(T2, summary(T2, { anyRunning: true, todoCount: 0 }));
    slice.onTaskSummaryUpdated(T2, summary(T2, { anyRunning: false, todoCount: 0 }));
    expect(sent).toHaveLength(2);
    expect(sent[1]?.title).toBe('回合已结束 · 重构构建脚本');
  });

  it('guards worktree baseline against stale background snapshot eventSeq', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.seedInitialTasks([summary(T2, { anyRunning: false })]);
    slice.markHydrated();

    // Live worktree/updated at seq 10
    slice.onWorktreeUpdated(integrationWt(T2, { headSha: 'bbbb2222', state: 'ready' }), 10);
    expect(sent).toHaveLength(1);

    // Late stale snapshot at seq 5 must not rewind headSha
    slice.seedWorktrees(T2, [integrationWt(T2, { headSha: 'aaaa1111', state: 'ready' })], 5);

    // Re-emitting same headSha at seq 11 must not re-notify
    slice.onWorktreeUpdated(integrationWt(T2, { headSha: 'bbbb2222', state: 'ready' }), 11);
    expect(sent).toHaveLength(1);
  });

  it('notifies for integration check results and merge_preview gate events with accurate status copy', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.markHydrated();

    const checkEvent: BoardEvent = {
      taskId: T1,
      seq: 20 as BoardSeq,
      kind: 'system',
      from: { kind: 'kernel' },
      to: [],
      body: '集成检查全部通过',
      refs: [],
      fromSnapshot: null,
      kernelTurnId: null,
      turnId: null,
      createdAt: 2000,
      payload: {
        type: 'integration_check_result',
        anchor: { task: true },
        links: {},
        severity: 'info',
        targetHead: 'aaaa',
        candidateSha: 'bbbb',
        scripts: ['test'],
        results: [{ command: 'npm run test', status: 'passed', exitCode: 0, output: '' }],
      },
    };
    const conflictGate: BoardEvent = {
      taskId: T1,
      seq: 21 as BoardSeq,
      kind: 'gate',
      from: { kind: 'kernel' },
      to: [],
      body: '',
      refs: [],
      fromSnapshot: null,
      kernelTurnId: null,
      turnId: null,
      createdAt: 2100,
      payload: {
        type: 'merge_preview',
        status: 'conflict',
        targetBranch: 'main',
        targetHead: 'aaaa',
        candidateSha: 'bbbb',
        diffStat: '1 file',
        checks: [],
      },
    };
    slice.onBoardEvent(checkEvent);
    slice.onBoardEvent(conflictGate);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      title: '集成检查已通过 · 修复登录问题',
      click: { taskId: T1, tab: 'diff' },
    });
    expect(sent[1]).toMatchObject({
      title: '合入存在冲突 · 修复登录问题',
      click: { taskId: T1, tab: 'diff' },
    });
  });

  it('notifies on round completion only when transitioning running -> idle without pending todos', () => {
    const { slice, sent } = createSlice({ focused: false });
    slice.seedInitialTasks([summary(T1, { anyRunning: true }), summary(T2, { anyRunning: true })]);
    slice.markHydrated();

    // T1 pauses with a pending todo (e.g. ask_user) -> do not double-notify turnEnded
    slice.onTaskSummaryUpdated(T1, summary(T1, { anyRunning: false, todoCount: 1 }));
    expect(sent).toEqual([]);

    // T2 finishes cleanly -> notify turnEnded
    slice.onTaskSummaryUpdated(T2, summary(T2, { anyRunning: false, todoCount: 0 }));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: '回合已结束 · 重构构建脚本',
      click: { taskId: T2, tab: 'chat' },
    });
  });

  it('suppresses active-task notifications when focused in background mode, but delivers background-task notifications', () => {
    const { slice, sent } = createSlice({ focused: true, activeTaskId: T1 });
    slice.seedInitialTasks([summary(T1, { anyRunning: true }), summary(T2, { anyRunning: true })]);
    slice.markHydrated();

    // Focused & viewing T1 -> suppressed
    slice.onTaskSummaryUpdated(T1, summary(T1, { anyRunning: false }));
    expect(sent).toHaveLength(0);

    // Focused on T1, but T2 finishes in background -> delivered
    slice.onTaskSummaryUpdated(T2, summary(T2, { anyRunning: false }));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.click).toEqual({ taskId: T2, tab: 'chat' });
  });
});

describe('SwarmStore notification click navigation', () => {
  afterEach(() => {
    delete window.swarmDesktop;
  });

  it('switches to the target task and tab when a desktop notification is clicked', async () => {
    let clickCb: ((target: DesktopNotificationClick) => void) | null = null;
    window.swarmDesktop = {
      notify: vi.fn().mockResolvedValue(undefined),
      onNotificationClick: (cb: (target: DesktopNotificationClick) => void) => {
        clickCb = cb;
        return () => {
          clickCb = null;
        };
      },
    } as unknown as typeof window.swarmDesktop;

    const h = createKernelTestHarness();
    const lead = { backend: 'codex' as const, modelId: 'gpt-5', effort: null };
    const t1 = await h.client.call('task/create', { title: '任务一', projectDir: null, lead, permission: 'ask' });
    const t2 = await h.client.call('task/create', { title: '任务二', projectDir: null, lead, permission: 'ask' });

    const store = new SwarmStore({ injectedClient: h.client });
    store.start();
    await vi.waitFor(() => expect(store.getState().loading).toBe(false));

    store.actions.setPrimaryNav('settings');
    store.actions.setCenterTab('chat');
    expect(clickCb).toBeTypeOf('function');

    const targetId = store.getState().activeTaskId === t1.task.id ? t2.task.id : t1.task.id;
    clickCb!({ taskId: targetId, tab: 'diff' });

    await vi.waitFor(() => {
      expect(store.getState().primaryNav).toBe('task');
      expect(store.getState().activeTaskId).toBe(targetId);
      expect(store.getState().snapshot?.task.id).toBe(targetId);
      expect(store.getState().centerTab).toBe('diff');
    });

    store.dispose();
    expect(clickCb).toBeNull();
  });

  it('applies pending notification click received before bootstrap finishes', async () => {
    const h = createKernelTestHarness();
    const lead = { backend: 'codex' as const, modelId: 'gpt-5', effort: null };
    const t1 = await h.client.call('task/create', { title: '任务一', projectDir: null, lead, permission: 'ask' });
    const t2 = await h.client.call('task/create', { title: '任务二', projectDir: null, lead, permission: 'ask' });
    const targetId = t1.task.id;

    window.swarmDesktop = {
      notify: vi.fn().mockResolvedValue(true),
      onNotificationClick: () => () => {},
      consumePendingNotificationClick: vi.fn().mockResolvedValue({ taskId: targetId, tab: 'diff' }),
    } as unknown as typeof window.swarmDesktop;

    const store = new SwarmStore({ injectedClient: h.client });
    store.start();
    await vi.waitFor(() => {
      expect(store.getState().loading).toBe(false);
      expect(store.getState().activeTaskId).toBe(targetId);
      expect(store.getState().snapshot?.task.id).toBe(targetId);
      expect(store.getState().centerTab).toBe('diff');
    });
    expect(t2.task.id).not.toBe(targetId);
    store.dispose();
  });
});
