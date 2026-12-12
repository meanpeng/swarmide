import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import { bootStandardApp } from '../test/componentTestHelpers';
import { deriveSeatStatusLine, deriveTaskStatus, formatElapsed, formatRelativeTime, formatTokenRateForRuntime } from '../lib/metricsFormat';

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
      [{ runtime: 'failed', now }, '出错'],
      [{ runtime: 'quota_blocked', now, quotaResetsAt: resets }, '额度受阻（预计 14:40 恢复）'],
      [{ runtime: 'quota_blocked', now, quotaResetsAt: null }, '额度受阻'],
    ] as const)
      expect(deriveSeatStatusLine(input as Parameters<typeof deriveSeatStatusLine>[0]).text).toBe(expected);
  });

  it('derives task status with error > attention > running priority', () => {
    const base = { isRunning: true, pendingCount: 2, completed: false };
    expect(deriveTaskStatus({ ...base, hasError: true }).kind).toBe('error');
    expect(deriveTaskStatus(base).kind).toBe('attention');
    expect(deriveTaskStatus({ ...base, pendingCount: 0 }).kind).toBe('running');
    expect(deriveTaskStatus({ isRunning: false, pendingCount: 0, completed: true }).kind).toBe('ended');
    expect(deriveTaskStatus({ isRunning: false, pendingCount: 0, completed: false }).label).toBe('空闲');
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
