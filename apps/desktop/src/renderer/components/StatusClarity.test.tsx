import { describe, expect, it } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';
import {
  deriveSeatStatusLine,
  deriveTaskStatus,
  formatElapsed,
  formatRelativeTime,
  formatTokenRateForRuntime,
} from '../lib/metricsFormat';

describe('status helpers', () => {
  it('formats relative time and elapsed in plain Chinese', () => {
    const now = 1_000_000_000_000;
    expect(formatRelativeTime(now - 20_000, now)).toBe('刚刚');
    expect(formatRelativeTime(now - 3 * 60_000, now)).toBe('3 分钟前');
    expect(formatRelativeTime(now - 5 * 3_600_000, now)).toBe('5 小时前');
    expect(formatRelativeTime(now - 2 * 86_400_000, now)).toBe('2 天前');
    expect(formatElapsed(45_000)).toBe('45 秒');
    expect(formatElapsed(192_000)).toBe('3 分 12 秒');
  });

  it('derives seat status lines', () => {
    const now = new Date(2026, 0, 1, 12, 0, 0).getTime();
    expect(deriveSeatStatusLine({ runtime: 'running', runningSince: now - 192_000, now }).text).toBe(
      '运行中 · 3 分 12 秒',
    );
    expect(deriveSeatStatusLine({ runtime: 'running', runningSince: null, now }).text).toBe('运行中');
    expect(deriveSeatStatusLine({ runtime: 'awaiting_approval', now }).text).toBe('等你审批');
    expect(deriveSeatStatusLine({ runtime: 'idle', now }).text).toBe('空闲');
    expect(deriveSeatStatusLine({ runtime: 'failed', now }).text).toBe('出错');
    expect(
      deriveSeatStatusLine({
        runtime: 'quota_blocked',
        now,
        quotaResetsAt: new Date(2026, 0, 1, 14, 40).getTime(),
      }).text,
    ).toBe('额度受阻（预计 14:40 恢复）');
    expect(deriveSeatStatusLine({ runtime: 'quota_blocked', now, quotaResetsAt: null }).text).toBe('额度受阻');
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
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    render(<App injectedClient={h.client} />);
    const row = await screen.findByTestId(`sidebar-task-${seed.taskUiId}`);
    expect(within(row).getByTestId(`sidebar-task-status-${seed.taskUiId}`)).toHaveAttribute('data-status', 'attention');
    // Relative time is moved to the row tooltip (no persistent timestamp crowding the title)
    expect(within(row).queryByTestId(`sidebar-task-time-${seed.taskUiId}`)).not.toBeInTheDocument();
    expect(row.getAttribute('title')).toMatch(/刚刚|分钟前|小时前|天前/);
    expect(row).not.toHaveTextContent('个职位');
  });

  it('shows cache hits and persisted turn_avg speed even when idle', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    const lead = h.store.getSeat(seed.taskUiId, seed.leadId)!;
    h.store.updateSeat(seed.taskUiId, seed.leadId, { runtime: 'idle' });
    h.store.updateSession(lead.currentSessionId!, {
      inputCache: { inputTokens: 1000, cachedInputTokens: 820 },
      rate: { tokensPerSecond: 46, basis: 'turn_avg', provenance: 'estimated', updatedAt: Date.now() - 60_000 },
    });
    render(<App injectedClient={h.client} />);
    expect(await screen.findByTestId('session-cache-rate')).toHaveTextContent('缓存命中 82%');
    expect(screen.getByTestId('token-rate-display')).toHaveTextContent('≈ 46 Token/s');

    await user.click(screen.getByRole('button', { name: '后端大师' }));
    expect(screen.getByTestId('session-cache-rate')).toHaveTextContent('缓存命中 —');
    expect(screen.queryByTestId('token-rate-display')).not.toBeInTheDocument();
  });

  it('right panel member cards show status in plain words and no 本机 row', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline');
    expect(screen.queryByText('本机')).not.toBeInTheDocument();

    expect(screen.getByTestId(`seat-status-${seed.backendId}`)).toHaveTextContent('运行中');
    expect(screen.getByTestId(`seat-status-${seed.reviewerId}`)).toHaveTextContent('等你审批');
    expect(screen.getByTestId(`seat-status-${seed.ideaId}`)).toHaveTextContent('空闲');
  });

  it('shows member capsules in the top bar only when the right panel is closed, folding extras into +N', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h);
    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline');
    expect(screen.queryByTestId('topbar-member-capsules')).not.toBeInTheDocument();

    await user.click(screen.getByTitle('折叠右侧栏'));
    const strip = await screen.findByTestId('topbar-member-capsules');
    expect(within(strip).getByTestId('topbar-member-overflow')).toHaveTextContent('+1');
  });

  it('hides follow-up capability badge when the target seat is idle and uses 完全放行 label', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h);
    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline');
    expect(screen.queryByTestId('composer-followup-capability')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /每次确认|自动编辑|只读模式|完全放行/ }));
    await waitFor(() => expect(screen.getByText('完全放行')).toBeInTheDocument());
    expect(document.body).not.toHaveTextContent('跳过权限确认');
  });
});
