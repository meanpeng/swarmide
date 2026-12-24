import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { hostResumeBlockedReason, presentationOf, type BoardEvent, type BoardSeq, type SeatId, type TaskId } from '@swarmide/shared';
import { createKernelTestHarness } from '../test/kernelTestHarness';
import { makeSeat, renderWithSwarm } from '../test/componentTestHelpers';
import { SeatRecoveryBanner } from './cards/SeatRecoveryBanner';
import { SettingsView } from './SettingsView';
import { isImportantNotice, isMainlineTimelineEvent } from './timeline/mainline';
import { TIMELINE_RENDERERS, type TimelineRowContext } from './timeline/eventRenderers';

const LEAD_ID = 'seat-lead' as SeatId;

function makeTimelineCtx(): TimelineRowContext {
  const lead = makeSeat({ id: LEAD_ID, handle: '主控', role: 'lead' });
  return {
    leadSeatId: LEAD_ID,
    focusSeatId: null,
    projectDir: null,
    seatById: new Map([[LEAD_ID, lead]]),
    handleOf: (id) => (id === LEAD_ID ? '主控' : undefined),
    loadTurnSteps: vi.fn(async () => ({ steps: [] })),
    onJumpToSeq: vi.fn(),
    onOpenDrawer: vi.fn(),
    onInspectTool: vi.fn(),
    onOpenDiff: vi.fn(),
    staffingProposalByReceipt: new Map(),
    decidedProposalWithDecisionSeq: new Set(),
    escalationGateSeqs: new Set(),
    askUserGateSeqs: new Set(),
  };
}

describe('Auto-resume UI: timeline process row, recovery banner reasons, and settings toggle', () => {
  it('renders seat_resumed as a process row (never a decision card) and classifies independently of body text', () => {
    const base: BoardEvent = {
      taskId: 'task-1' as TaskId,
      seq: 12 as BoardSeq,
      kind: 'system',
      from: { kind: 'kernel' },
      fromSnapshot: null,
      to: [LEAD_ID],
      body: '应用重启后已自动继续 @主控',
      refs: [],
      payload: {
        type: 'seat_resumed',
        seatId: LEAD_ID,
        mode: 'auto',
        previousReason: 'host_crash',
        anchor: { task: true },
        links: { seat: LEAD_ID },
        severity: 'info',
      },
      turnId: null,
      kernelTurnId: null,
      createdAt: 1000,
    };

    expect(presentationOf(base.kind, base.payload)?.form).toBe('process');
    expect(isMainlineTimelineEvent(base, LEAD_ID)).toBe(true);
    expect(isImportantNotice(base)).toBe(false);

    // Changing body text must not change classification.
    const altered = { ...base, body: '完全不同的正文内容：严重错误/决定卡' };
    expect(presentationOf(altered.kind, altered.payload)?.form).toBe('process');
    expect(isMainlineTimelineEvent(altered, LEAD_ID)).toBe(true);
    expect(isImportantNotice(altered)).toBe(false);

    const rendered = TIMELINE_RENDERERS['system:seat_resumed']({
      ev: base,
      isHighlighted: false,
      ctx: makeTimelineCtx(),
      inFold: false,
    });
    render(<>{rendered}</>);
    expect(screen.getByTestId('system-notice')).toHaveTextContent('应用重启后已自动继续 @主控');
    expect(screen.getByTestId('system-notice')).not.toHaveAttribute('data-tone', 'warning');

    // Loop-blocked notice renders as a warning process row.
    const blockedEv: BoardEvent = {
      ...base,
      seq: 13 as BoardSeq,
      body: '@主控 上次自动续跑在正常结束前再次被中断，已停止自动续跑。',
      payload: {
        type: 'seat_resume_blocked',
        seatId: LEAD_ID,
        reason: 'loop',
        previousReason: 'host_crash',
        anchor: { task: true },
        links: { seat: LEAD_ID },
        severity: 'warn',
      },
    };
    expect(presentationOf(blockedEv.kind, blockedEv.payload)?.form).toBe('process');
    expect(isImportantNotice(blockedEv)).toBe(true);
    const { container } = render(
      <>
        {TIMELINE_RENDERERS['system:seat_resume_blocked']({
          ev: blockedEv,
          isHighlighted: false,
          ctx: makeTimelineCtx(),
          inFold: false,
        })}
      </>,
    );
    expect(container.querySelector('[data-tone="warning"]')).toHaveTextContent('已停止自动续跑');
  });

  it.each([
    ['loop', /已停止自动续跑/],
    ['task_paused', /任务已暂停/],
    ['awaiting_user', /等待用户回答或确认/],
    ['awaiting_approval', /等待用户审批/],
    ['quota_exhausted', /额度已用尽/],
    ['expired', /超过 24 小时/],
    ['backend_unavailable', /引擎当前不可用/],
  ] as const)('SeatRecoveryBanner explains %s and keeps manual continuation', async (reason, pattern) => {
    const seat = makeSeat({ runtime: 'idle', statusReason: hostResumeBlockedReason(reason) });
    const retry = vi.fn();
    render(<SeatRecoveryBanner seat={seat} onRetry={retry} />);
    expect(screen.getByTestId(`seat-recovery-reason-${seat.id}`)).toHaveTextContent(pattern);
    await userEvent.setup().click(screen.getByRole('button', { name: '继续' }));
    expect(retry).toHaveBeenCalledWith(seat);
  });

  it('SettingsView renders the auto-resume toggle (default on), persists via recoverySettings/set, and matches search', async () => {
    const h = createKernelTestHarness();
    const user = userEvent.setup();
    const first = renderWithSwarm(h.client, <SettingsView />);

    await user.type(screen.getByTestId('settings-search'), '自动续跑');
    expect(screen.getByTestId('settings-nav-concurrency')).toBeInTheDocument();
    await user.click(screen.getByTestId('settings-nav-concurrency'));

    const toggle = await screen.findByTestId('auto-resume-on-restart-toggle');
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(toggle).toBeChecked();

    await user.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    await expect(h.client.call('recoverySettings/get', {})).resolves.toEqual({ autoResumeOnRestart: false });

    first.unmount();
    renderWithSwarm(h.client, <SettingsView />);
    await user.click(screen.getByTestId('settings-nav-concurrency'));
    await waitFor(() => expect(screen.getByTestId('auto-resume-on-restart-toggle')).not.toBeChecked());
  });
});
