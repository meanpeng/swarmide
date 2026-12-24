import { describe, expect, it } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import { bootStandardApp } from '../test/componentTestHelpers';
import type { SeatId, TaskActivityState, TaskActivityView } from '@swarmide/shared';
import {
  describeTaskActivity,
  deriveSeatStatusLine,
  deriveTaskStatus,
  formatElapsed,
  formatRelativeTime,
  formatTokenRateForRuntime,
} from '../lib/metricsFormat';

interface CompactionsPort {
  start(id: string, ref: { taskId: string; seatId: string }, trigger: 'manual'): void;
  completed(id: string, ref: { taskId: string; seatId: string }, result: { preTokens: number; postTokens: number }): void;
}

describe('status helpers', () => {
  it('formats relative time and elapsed in plain Chinese', () => {
    const now = 1_000_000_000_000;
    for (const [offset, expected] of [
      [20_000, '刚刚'],
      [3 * 60_000, '3 分钟前'],
      [5 * 3_600_000, '5 小时前'],
      [2 * 86_400_000, '2 天前'],
    ] as const)
      expect(formatRelativeTime(now - offset, now)).toBe(expected);
    expect(formatElapsed(45_000)).toBe('45 秒');
    expect(formatElapsed(192_000)).toBe('3 分 12 秒');
  });

  it('derives seat status lines', () => {
    const now = new Date(2026, 0, 1, 12, 0, 0).getTime();
    const resets = new Date(2026, 0, 1, 14, 40).getTime();
    for (const [input, expected] of [
      [{ runtime: 'running', runningSince: now - 192_000, now }, '运行中 · 3 分 12 秒'],
      [{ runtime: 'running', runningSince: null, now }, '运行中'],
      [{ runtime: 'awaiting_approval', now }, '等你审批'],
      [{ runtime: 'idle', now }, '空闲'],
      [{ runtime: 'idle', now, background: 2 }, '后台运行 2 项'],
      [{ runtime: 'idle', now, background: null }, '空闲'],
      [{ runtime: 'running', runningSince: null, now, background: 2 }, '运行中'],
      [{ runtime: 'idle', now, compactingSince: now - 12_000 }, '压缩中 · 12 秒'],
      [{ runtime: 'running', runningSince: now - 192_000, now, compactingSince: now - 5_000 }, '压缩中 · 5 秒'],
      [{ runtime: 'failed', now }, '出错'],
      [{ runtime: 'quota_blocked', now, quotaResetsAt: resets }, '额度受阻（预计 14:40 恢复）'],
      [{ runtime: 'quota_blocked', now, quotaResetsAt: null }, '额度受阻'],
    ] as const)
      expect(deriveSeatStatusLine(input as Parameters<typeof deriveSeatStatusLine>[0]).text).toBe(expected);
  });

  it('labels every task state, with member faults and todos ahead of running', () => {
    const of = (activityState: TaskActivityState, over: Partial<Parameters<typeof deriveTaskStatus>[0]> = {}) => {
      const { kind, label } = deriveTaskStatus({ activityState, pendingCount: 0, ...over });
      return [kind, label];
    };
    expect(of('running')).toEqual(['running', '运行中']);
    expect(of('checking')).toEqual(['running', '交付检查中']);
    expect(of('background', { backgroundTaskCount: 2 })).toEqual(['background', '后台运行 2 项']);
    expect(of('needs_user', { pendingCount: 1 })).toEqual(['attention', '等你处理']);
    expect(of('quota_blocked', { hasError: true })).toEqual(['error', '额度受阻']);
    expect(of('failed', { hasError: true })).toEqual(['error', '出错']);
    expect(of('running', { hasError: true, pendingCount: 2 })).toEqual(['error', '有成员出错或额度受阻']);
    expect(of('running', { pendingCount: 2 })[0]).toBe('attention');
    expect(of('host_interrupted')).toEqual(['interrupted', '应用重启，运行被中断']);
    expect(of('paused')).toEqual(['idle', '已暂停']);
    expect(of('stalled')).toEqual(['idle', '派工未完成，没有成员在工作']);
    expect(of('completed')).toEqual(['ended', '已结束']);
    expect(of('idle')).toEqual(['idle', '空闲']);
    expect(of('idle', { streaming: true })[0]).toBe('running');
  });

  it('says whom the lead waits for or why the task stopped, and stays silent where a card or banner explains it', () => {
    const lead = { id: 'lead' as SeatId, busy: false };
    const handles: Record<string, string> = { a: '作者', b: '审查' };
    const line = (over: Partial<TaskActivityView>, busy = false) =>
      describeTaskActivity(
        { state: 'running', waitingFor: [], background: {}, compacting: {}, openAssignments: 0, leadStopReason: 'end_turn', ...over },
        { ...lead, busy },
        (id) => handles[id],
      );
    const wait = (seatId: string, reason: TaskActivityView['waitingFor'][number]['reason']) => ({
      seatId: seatId as SeatId,
      assignmentId: null,
      reason,
    });
    expect(line({ waitingFor: [wait('a', 'work'), wait('b', 'review')] })).toBe('等待 @作者 实现、@审查 审查');
    expect(line({ waitingFor: [wait('a', 'rework'), wait('a', 'rework')] })).toBe('等待 @作者 修改');
    expect(line({ waitingFor: [wait('a', 'check')], state: 'checking' })).toBe('等待 @作者 的交付检查');
    expect(line({ waitingFor: [wait('a', 'reply')], background: { ['lead' as SeatId]: 2 } })).toBe('主控后台运行 2 项 · 等待 @作者 回复');
    expect(line({ background: { ['lead' as SeatId]: 2 } }, true)).toBeNull();
    expect(line({ state: 'idle' })).toBe('本轮已完成，等你回复');
    expect(line({ state: 'idle', leadStopReason: 'interrupted' })).toBe('本轮已停止，等你回复');
    expect(line({ state: 'idle', leadStopReason: null })).toBeNull();
    expect(line({ state: 'stalled', openAssignments: 2 })).toBe('有 2 项派工未完成，但没有成员在工作');
    expect(line({ state: 'paused' })).toBe('任务已暂停，发消息可继续');
    for (const state of ['needs_user', 'quota_blocked', 'failed', 'host_interrupted', 'completed'] as const)
      expect(line({ state })).toBeNull();
  });

  it('keeps both live and persisted turn_avg token rates visible', () => {
    const live = { tokensPerSecond: 346, basis: 'live' as const, provenance: 'estimated' as const, updatedAt: 1 };
    const avg = { tokensPerSecond: 82, basis: 'turn_avg' as const, provenance: 'reported' as const, updatedAt: 2 };
    expect(formatTokenRateForRuntime(live, true)?.text).toBe('≈ 346 Token/s');
    expect(formatTokenRateForRuntime(avg, false)?.text).toBe('82 Token/s');
    expect(formatTokenRateForRuntime(avg, true)?.text).toBe('82 Token/s');
    expect(formatTokenRateForRuntime(null, true)).toBeNull();
  });
});

describe('status clarity UI', () => {
  it('shows a running compaction with its elapsed time everywhere, without a stuck reply, and then its result', async () => {
    const { h, seed } = await bootStandardApp({
      onSeed: ({ h, seed }) => {
        h.store.tasks.updateSeat(seed.taskUiId, seed.leadId, { runtime: 'idle' });
      },
    });
    const button = await screen.findByTestId('right-panel-compact-btn');
    await waitFor(() => expect(button).toBeEnabled());
    const sessionId = h.store.tasks.getSeat(seed.taskUiId, seed.leadId)!.currentSessionId!;
    const { compactions } = (h.orch.sessions as unknown as { sessions: { compactions: CompactionsPort } }).sessions;
    const ref = { taskId: seed.taskUiId, seatId: seed.leadId };

    act(() => compactions.start(sessionId, ref, 'manual'));
    await waitFor(() => expect(button).toHaveTextContent(/压缩中 \d+ 秒/));
    expect(button).toBeDisabled();
    expect(screen.getByTestId('task-activity-line')).toHaveTextContent(/主控正在压缩上下文 · \d+ 秒/);

    act(() => compactions.completed(sessionId, ref, { preTokens: 160_000, postTokens: 12_000 }));
    await waitFor(() => expect(button).toHaveTextContent(/^压缩$/));
    expect(button).toBeEnabled();
    expect(await screen.findByText(/的上下文：160k → 12k。/)).toBeInTheDocument();
  });

  it('shows sidebar status dot and relative time, and drops the "N 个职位" text', async () => {
    const { seed } = await bootStandardApp();
    const row = await screen.findByTestId(`sidebar-task-${seed.taskUiId}`);
    expect(within(row).getByTestId(`sidebar-task-status-${seed.taskUiId}`)).toHaveAttribute('data-status', 'attention');
    expect(within(row).queryByTestId(`sidebar-task-time-${seed.taskUiId}`)).not.toBeInTheDocument();
    expect(row.getAttribute('title')).toMatch(/刚刚|分钟前|小时前|天前/);
    expect(row).not.toHaveTextContent('个职位');
  });

  it('shows cache hits and persisted turn_avg speed even when idle', async () => {
    const { user } = await bootStandardApp({
      onSeed: ({ h, seed }) => {
        const lead = h.store.tasks.getSeat(seed.taskUiId, seed.leadId)!;
        h.store.tasks.updateSeat(seed.taskUiId, seed.leadId, { runtime: 'idle' });
        h.store.runtime.updateSession(lead.currentSessionId!, {
          inputCache: { inputTokens: 1000, cachedInputTokens: 820 },
          rate: { tokensPerSecond: 46, basis: 'turn_avg', provenance: 'estimated', updatedAt: Date.now() - 60_000 },
        });
      },
    });
    expect(await screen.findByTestId('session-cache-rate')).toHaveTextContent('缓存命中 82%');
    expect(screen.getByTestId('token-rate-display')).toHaveTextContent('≈ 46 Token/s');

    await user.click(screen.getByRole('button', { name: '后端大师' }));
    expect(screen.getByTestId('session-cache-rate')).toHaveTextContent('缓存命中 —');
    expect(screen.queryByTestId('token-rate-display')).not.toBeInTheDocument();
  });

  it('right panel member cards show status in plain words and no 本机 row', async () => {
    const { seed } = await bootStandardApp();
    await screen.findByTestId('context-headline');
    expect(screen.queryByText('本机')).not.toBeInTheDocument();

    expect(screen.getByTestId(`seat-status-${seed.backendId}`)).toHaveTextContent('运行中');
    expect(screen.getByTestId(`seat-status-${seed.reviewerId}`)).toHaveTextContent('空闲');
    expect(screen.getByTestId(`seat-status-${seed.ideaId}`)).toHaveTextContent('空闲');
  });

  it('shows member capsules in the top bar only when the right panel is closed, folding extras into +N', async () => {
    const { user } = await bootStandardApp();
    await screen.findByTestId('context-headline');
    expect(screen.queryByTestId('topbar-member-capsules')).not.toBeInTheDocument();

    await user.click(screen.getByTitle('折叠右侧栏'));
    const strip = await screen.findByTestId('topbar-member-capsules');
    expect(within(strip).getByTestId('topbar-member-overflow')).toHaveTextContent('+1');
  });

  it('hides follow-up capability badge when the target seat is idle and uses 完全放行 label', async () => {
    const { user } = await bootStandardApp();
    await screen.findByTestId('context-headline');
    expect(screen.queryByTestId('composer-followup-capability')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /每次确认|自动编辑|只读模式|完全放行/ }));
    await waitFor(() => expect(screen.getByText('完全放行')).toBeInTheDocument());
    expect(document.body).not.toHaveTextContent('跳过权限确认');
  });
});
