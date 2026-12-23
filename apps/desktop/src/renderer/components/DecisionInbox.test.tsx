import { attentionApprovals } from '../store/taskState';
/** 待你处理 inbox: thin dock, unified counts, quota-blocked decision card, structured-only escalation decisions. */
import { beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { formatLocalClock } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';
import { expandActionDock, pageDockTo } from './actionDockTestUtils';
import { bootStandardApp, makeStaffingRow } from '../test/componentTestHelpers';

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('待你处理 inbox', () => {
  it('shows the most urgent item in full by default; collapsed it names the item but offers no decision, and remembers per task', async () => {
    const { unmount } = await bootStandardApp();

    const dock = await screen.findByTestId('composer-action-dock');
    expect(dock).toHaveTextContent('待你处理');
    expect(within(dock).getByRole('button', { name: '仅这一次' })).toBeInTheDocument();
    expect(screen.queryByTestId('global-approval-badge')).not.toBeInTheDocument();

    const body = screen.getByTestId('action-dock-body');
    expect(body.className).toContain('max-h-[30vh]');
    expect(body.className).toContain('overflow-y-auto');

    fireEvent.click(within(dock).getByRole('button', { name: '收起' }));
    expect(within(dock).queryByTestId('action-dock-body')).not.toBeInTheDocument();
    expect(within(dock).getByTestId('action-dock-top-title')).toHaveTextContent('需要审批');
    expect(within(dock).queryByRole('button', { name: '仅这一次' })).not.toBeInTheDocument();

    unmount();
    const h2 = createKernelTestHarness();
    await seedStandardWorkspace(h2);
    render(<App injectedClient={h2.client} />);
    await screen.findByTestId('action-dock-top-title');
    expect(screen.queryByTestId('action-dock-body')).not.toBeInTheDocument();
    await expandActionDock();
  });

  it('forwards custom denial only after IME confirmation', async () => {
    const { seed, calls } = await bootStandardApp();
    const card = await pageDockTo((dock) => within(dock).queryByTestId('approval-card-' + seed.regularApprovalId));
    const input = within(card).getByLabelText('拒绝原因');
    fireEvent.change(input, { target: { value: '等测试通过' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect(calls.some((c) => c.method === 'approval/respond')).toBe(false);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'approval/respond')?.params).toEqual({
        approvalId: seed.regularApprovalId,
        decision: { decision: 'deny', message: '等测试通过' },
      }),
    );
  });

  it('keeps the item on screen when a new one arrives, and moves on only once it is decided', async () => {
    const { h, seed, user } = await bootStandardApp();
    const card = await pageDockTo((dock) => within(dock).queryByTestId(`approval-card-${seed.regularApprovalId}`));
    const position = () => screen.getByTestId('action-dock-position').textContent;
    const before = position();
    act(() => h.triggerQuotaBlocked(seed.taskUiId, seed.leadId, null));
    await waitFor(() => expect(position()).not.toBe(before));
    expect(screen.getByTestId(`approval-card-${seed.regularApprovalId}`)).toBeVisible();

    await user.click(within(card).getByRole('button', { name: '拒绝' }));
    await waitFor(() => expect(screen.queryByTestId(`approval-card-${seed.regularApprovalId}`)).not.toBeInTheDocument());
    // The next item took the same spot: it ignores input for a moment, then accepts it.
    expect(screen.getByTestId('action-dock-body')).toHaveAttribute('inert');
    await waitFor(() => expect(screen.getByTestId('action-dock-body')).not.toHaveAttribute('inert'));
  });

  it('keeps edits to a staffing proposal when paging away or collapsing, and approves the edited rows', async () => {
    const { h, seed, user } = await bootStandardApp();
    const seq = await h.proposeStaffing(seed.taskUiId, '补充人手', [makeStaffingRow('调研员', { access: 'read' })]);
    await screen.findByTestId(`staffing-card-${seq}`);
    const showCard = () => pageDockTo((dock) => within(dock).queryByTestId(`staffing-card-${seq}`));

    let card = await showCard();
    await user.click(within(card).getByRole('button', { name: '调整 调研员 配置' }));
    await user.selectOptions(within(card).getByRole('combobox', { name: '读写权限' }), 'write');

    await user.click(screen.getByRole('button', { name: '上一项' }));
    expect(card).not.toBeVisible();
    await user.click(screen.getByRole('button', { name: '收起' }));
    card = await showCard();
    expect(within(card).getByRole('combobox', { name: '读写权限' })).toHaveValue('write');

    await user.click(within(card).getByRole('button', { name: /批准开工/ }));
    await waitFor(() => expect(h.store.tasks.seatByHandle(seed.taskUiId, '调研员')?.access).toBe('write'));
  });

  it('top bar, sidebar and dock count the same thing: approvals + pending decision gates', async () => {
    const { h, seed } = await bootStandardApp();
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    const expected = snap.attention.filter((item) => item.countsAsTodo).length;
    expect(expected).toBeGreaterThan(0);
    const dock = await screen.findByTestId('composer-action-dock');
    await waitFor(() => expect(dock).toHaveTextContent(`待你处理${expected}`));
    expect(screen.queryByTestId('global-approval-badge')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`sidebar-task-${seed.taskSoloId}`));
    await waitFor(() => expect(screen.getByTestId('global-approval-badge')).toHaveTextContent(`待你处理${expected}`));
    expect(screen.queryByText(/待批 \d/)).not.toBeInTheDocument();
    expect(screen.queryByText('待审批')).not.toBeInTheDocument();
  });

  it('quota exhaustion shows a structured card: switch to a backend with quota, or wait (local time); no chat message is sent', async () => {
    const resetsAt = new Date(2026, 11, 3, 14, 40).getTime();
    const { calls } = await bootStandardApp({ onSeed: ({ h, seed }) => h.triggerQuotaBlocked(seed.taskUiId, seed.leadId, resetsAt) });

    await pageDockTo((dock) => within(dock).queryByRole('button', { name: `等待重置（本地时间 ${formatLocalClock(resetsAt)}）` }));
    const switchBtn = (await screen.findAllByRole('button', { name: /^换成 / }))[0]!;
    expect(screen.getByTestId('action-dock-body')).not.toHaveTextContent(/T\d{2}:\d{2}:\d{2}/);

    fireEvent.click(switchBtn);
    await waitFor(() => expect(calls.filter((c) => c.method === 'seat/setModel')).toHaveLength(1));
    expect(calls.filter((c) => c.method === 'composer/send')).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('button', { name: /^换成 / })).not.toBeInTheDocument());
  });

  it('retries directly after an account switch without waiting for the reset', async () => {
    const { calls, seed } = await bootStandardApp({
      onSeed: ({ h, seed }) => h.triggerQuotaBlocked(seed.taskUiId, seed.designerId, Date.now() + 3600000),
    });
    fireEvent.click(await pageDockTo((dock) => within(dock).queryByRole('button', { name: '一键重试' })));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'seat/retry')?.params).toEqual({ taskId: seed.taskUiId, seatId: seed.designerId }),
    );
    await waitFor(() => expect(screen.queryAllByRole('button', { name: '一键重试' })).toHaveLength(0));
  });

  it('waiting for the quota reset resolves the card through gate/decideQuotaBlocked', async () => {
    const { calls } = await bootStandardApp({ onSeed: ({ h, seed }) => h.triggerQuotaBlocked(seed.taskUiId, seed.leadId, null) });

    fireEvent.click(await pageDockTo((dock) => within(dock).queryByRole('button', { name: '等待额度恢复' })));
    await waitFor(() => expect(calls.filter((c) => c.method === 'gate/decideQuotaBlocked')).toHaveLength(1));
    expect(calls.filter((c) => c.method === 'composer/send')).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('button', { name: '等待额度恢复' })).not.toBeInTheDocument());
  });

  it('the action for a review escalation is the structured reopen decision, once', async () => {
    const { h, seed } = await bootStandardApp();
    const snap = await h.client.call('task/get', { taskId: seed.taskUiId });
    for (const ap of attentionApprovals(snap.attention)) {
      await h.client.call('approval/respond', { approvalId: ap.id, decision: { decision: 'deny', message: 'test' } });
    }
    // Check via fresh mount after approvals are denied:
    const h2 = createKernelTestHarness();
    const s2 = await seedStandardWorkspace(h2);
    for (const ap of attentionApprovals((await h2.client.call('task/get', { taskId: s2.taskUiId })).attention)) {
      await h2.client.call('approval/respond', { approvalId: ap.id, decision: { decision: 'deny', message: 'test' } });
    }
    const { wrapKernelClient } = await import('../test/kernelTestHarness');
    const { client, calls } = wrapKernelClient(h2.client);
    cleanup();
    render(<App injectedClient={client} />);

    const dock = await screen.findByTestId('composer-action-dock');
    const quickBtn = await within(dock).findByRole('button', { name: '退回继续修复' });
    fireEvent.click(quickBtn);
    fireEvent.click(quickBtn);
    await waitFor(() => expect(calls.filter((c) => c.method === 'review/decideEscalation')).toHaveLength(1));
    expect(calls.filter((c) => c.method === 'composer/send')).toHaveLength(0);
  });
});
