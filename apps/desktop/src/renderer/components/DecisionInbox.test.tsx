import { attentionApprovals } from '../store/taskState';
/** 待你处理 inbox: thin dock, unified counts, quota-blocked decision card, structured-only escalation decisions. */
import { beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { formatLocalClock } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace } from '../test/kernelTestHarness';
import { expandActionDock } from './actionDockTestUtils';
import { bootStandardApp } from '../test/componentTestHelpers';

beforeEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('待你处理 inbox', () => {
  it('is a thin bar by default (count + most urgent item + primary action), expands to a ~30vh scroll area and remembers per task', async () => {
    const { unmount } = await bootStandardApp();

    const dock = await screen.findByTestId('composer-action-dock');
    expect(within(dock).queryByTestId('action-dock-body')).not.toBeInTheDocument();
    expect(dock).toHaveTextContent('待你处理');
    expect(within(dock).getByTestId('action-dock-top-title')).toHaveTextContent('需要审批');
    expect(within(dock).getByRole('button', { name: /仅这一次|查看/ })).toBeInTheDocument();
    expect(screen.queryByTestId('global-approval-badge')).not.toBeInTheDocument();

    await expandActionDock();
    const body = screen.getByTestId('action-dock-body');
    expect(body.className).toContain('max-h-[30vh]');
    expect(body.className).toContain('overflow-y-auto');
    expect(body.className).not.toContain('44vh');

    unmount();
    const h2 = createKernelTestHarness();
    await seedStandardWorkspace(h2);
    render(<App injectedClient={h2.client} />);
    await waitFor(() => expect(screen.getByTestId('action-dock-body')).toBeInTheDocument());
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

    await expandActionDock();
    const switchBtn = (await screen.findAllByRole('button', { name: /^换成 / }))[0]!;
    expect(screen.getByRole('button', { name: `等待重置（本地时间 ${formatLocalClock(resetsAt)}）` })).toBeInTheDocument();
    expect(screen.getByTestId('action-dock-body')).not.toHaveTextContent(/T\d{2}:\d{2}:\d{2}/);

    fireEvent.click(switchBtn);
    await waitFor(() => expect(calls.filter((c) => c.method === 'seat/setModel')).toHaveLength(1));
    expect(calls.filter((c) => c.method === 'composer/send')).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('button', { name: /^换成 / })).not.toBeInTheDocument());
  });

  it('waiting for the quota reset resolves the card through gate/decideQuotaBlocked', async () => {
    const { calls } = await bootStandardApp({ onSeed: ({ h, seed }) => h.triggerQuotaBlocked(seed.taskUiId, seed.leadId, null) });

    await expandActionDock();
    fireEvent.click(await screen.findByRole('button', { name: '等待额度恢复' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'gate/decideQuotaBlocked')).toHaveLength(1));
    expect(calls.filter((c) => c.method === 'composer/send')).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole('button', { name: '等待额度恢复' })).not.toBeInTheDocument());
  });

  it('thin-bar primary action for a review escalation is the structured reopen decision, once', async () => {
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
