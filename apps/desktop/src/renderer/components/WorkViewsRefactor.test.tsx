import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { SwarmProvider, useSwarm } from '../store/SwarmContext';
import { SeatDrawer } from './SeatDrawer';
import { SearchModal } from './SearchModal';
import { RolesView } from './RolesView';
import { SettingsView } from './SettingsView';
import { DiffView } from './DiffView';
import { MergePreviewCard } from './cards/MergePreviewCard';

function OpenDrawerHelper({ handle }: { handle: string }) {
  const { snapshot, setDrawerSeatId } = useSwarm();
  const seat = snapshot?.seats.find((s) => s.handle === handle);
  return <button type="button" data-testid="open-drawer-helper" disabled={!seat} onClick={() => seat && setDrawerSeatId(seat.id)}>open</button>;
}

function OpenSearchHelper() {
  const { setSearchOpen } = useSwarm();
  return <button type="button" data-testid="open-search-helper" onClick={() => setSearchOpen(true)}>open-search</button>;
}

describe('WorkViewsRefactor: SeatDrawer, SearchModal, RolesView, SettingsView, DiffView & MergePreviewCard', () => {
  it('SeatDrawer converges to config Sheet, wires interrupt, and restores focus on Escape', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client, calls } = wrapKernelClient(h.client);
    const user = userEvent.setup();

    render(<SwarmProvider injectedClient={client}><OpenDrawerHelper handle="后端大师" /><SeatDrawer /></SwarmProvider>);
    const openBtn = await screen.findByTestId('open-drawer-helper');
    await waitFor(() => expect(openBtn).toBeEnabled());
    openBtn.focus();
    await user.keyboard('{Enter}');

    const drawer = await screen.findByTestId('seat-drawer');
    expect(within(drawer).getByText('@后端大师')).toBeInTheDocument();
    expect(within(drawer).getByTestId('seat-drawer-charter')).toBeInTheDocument();
    expect(within(drawer).getByTestId('seat-drawer-config')).toBeInTheDocument();
    expect(within(drawer).getByTestId('task-allowlist')).toBeInTheDocument();
    expect(within(drawer).queryByTestId('seat-drawer-live-stream')).not.toBeInTheDocument();
    expect(within(drawer).getByTestId('seat-drawer-compact-btn')).toBeDisabled();

    await user.click(within(drawer).getByTestId('seat-drawer-interrupt-btn'));
    await waitFor(() => expect(calls.some((c) => c.method === 'session/interrupt')).toBe(true));

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('seat-drawer')).not.toBeInTheDocument());
    expect(document.activeElement).toBe(openBtn);
  });

  it('RolesView & SettingsView render clean layouts with collapsed Developer Diagnostics', async () => {
    const h = createKernelTestHarness({ capabilities: { antigravity: { readOnlyEnforcement: 'none' } } });
    await seedStandardWorkspace(h, { withoutPendingItems: true });
    const user = userEvent.setup();

    const { unmount } = render(<SwarmProvider injectedClient={h.client}><RolesView /></SwarmProvider>);
    await screen.findByTestId('roles-talent-grid');
    expect(screen.queryByTestId('quota-card-codex')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /刷新额度/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: '任务在岗总览' }));
    expect(await screen.findByText(/仅主控/)).toBeInTheDocument();
    expect(screen.queryByText(/主理/)).not.toBeInTheDocument();
    unmount();

    render(<SwarmProvider injectedClient={h.client}><SettingsView /></SwarmProvider>);
    expect(await screen.findByTestId('settings-quota-section')).toBeInTheDocument();
    expect(screen.getByTestId('quota-card-codex')).toBeInTheDocument();
    expect(screen.queryByText('无只读保障')).not.toBeInTheDocument();
    await user.click(screen.getByTestId('settings-diagnostics-trigger'));
    expect(await screen.findByText('无只读保障')).toBeInTheDocument();
  });

  it('SearchModal supports ArrowDown/Enter, protects IME composition, and ignores Enter while searching', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const { client } = wrapKernelClient(h.client, async (m, params, fb) => {
      if (m === 'search/query') {
        const q = (params as { query: string }).query;
        if (q === '新') return new Promise(() => undefined) as never;
        return [
          { taskId: seed.taskUiId, title: '第一条命中', seq: 1 as never, snippet: '片段一' },
          { taskId: seed.taskSoloId, title: '第二条命中', seq: 2 as never, snippet: '片段二' },
        ] as never;
      }
      return fb();
    });

    const user = userEvent.setup();
    render(<SwarmProvider injectedClient={client}><OpenSearchHelper /><SearchModal /></SwarmProvider>);
    await user.click(screen.getByTestId('open-search-helper'));
    const input = await screen.findByPlaceholderText(/搜索任务标题/);
    await user.type(input, '命中');

    const options = await screen.findAllByRole('option');
    expect(options).toHaveLength(2);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    // IME protection
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'ArrowDown', isComposing: true });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(options[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.compositionEnd(input);

    // Pending query ignores Enter
    await user.clear(input);
    await user.type(input, '新');
    expect(await screen.findByText('检索中…')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: '全局搜索' })).toBeInTheDocument();

    // Navigate & select
    await user.clear(input);
    await user.type(input, '命中');
    await screen.findAllByRole('option');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveAttribute('aria-activedescendant', 'search-hit-1');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '全局搜索' })).not.toBeInTheDocument());
  });

  it('DiffView & MergePreviewCard handle empty previews, out-of-order responses, worktree updates, layout buttons, and verification gate', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });

    let resolveFirst!: (v: unknown) => void;
    let resolveSecond!: (v: unknown) => void;
    let callsCount = 0;
    const { client, emit } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'delivery/list') return [] as never;
      if (m === 'merge/preview') {
        callsCount += 1;
        return new Promise((r) => { if (callsCount === 1) resolveFirst = r; else resolveSecond = r; }) as never;
      }
      return fb();
    });

    const user = userEvent.setup();
    const { unmount } = render(<SwarmProvider injectedClient={client}><DiffView /></SwarmProvider>);
    await screen.findByTestId('diff-summary');
    await waitFor(() => expect(callsCount).toBe(1));

    const unifiedBtn = screen.getByRole('button', { name: '统一' });
    const splitBtn = screen.getByRole('button', { name: '并排' });
    expect(unifiedBtn).toHaveAttribute('aria-pressed', 'true');
    await user.click(splitBtn);
    expect(splitBtn).toHaveAttribute('aria-pressed', 'true');

    const wt = (await h.client.call('task/get', { taskId: seed.taskUiId })).worktrees[0]!;
    await act(async () => { emit('worktree/updated', { worktree: { ...wt, headSha: 'bbb2222' } }); });
    await waitFor(() => expect(callsCount).toBe(2));

    // Newer response resolves first, stale empty response resolves later -> ignored
    await act(async () => { resolveSecond({ targetBranch: 'main', targetHead: 'aaa1111', candidateSha: 'bbb2222', diffStat: '1 file changed, 3 insertions(+)', checks: [] }); });
    expect(await screen.findByTestId('merge-candidate-sha')).toHaveTextContent('bbb2222');
    expect(screen.getByTestId('merge-apply-btn')).toBeEnabled();
    await act(async () => { resolveFirst({ targetBranch: 'main', targetHead: 'aaa1111', candidateSha: 'aaa1111', diffStat: '', checks: [] }); });
    expect(screen.getByTestId('merge-candidate-sha')).toHaveTextContent('bbb2222');
    unmount();

    // Verification gate keeps merge disabled until checks pass
    let verificationStatus: 'pending' | 'running' | 'passed' = 'pending';
    const { client: c2, emit: emit2, calls: calls2 } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'merge/preview') {
        return {
          targetBranch: 'main', targetHead: 'aaa1111', candidateSha: 'bbb2222', diffStat: '1 file changed, 3 insertions(+)',
          checks: [{ name: 'assignment:one', ok: true }],
          verification: { scripts: ['test'], status: verificationStatus, results: verificationStatus === 'passed' ? [{ command: 'npm run test', status: 'passed', exitCode: 0, output: 'ok' }] : [] },
        } as never;
      }
      if (m === 'merge/check') { verificationStatus = 'running'; return { status: 'running' } as never; }
      return fb();
    });
    render(<SwarmProvider injectedClient={c2}><MergePreviewCard taskId={seed.taskUiId} autoRefresh /></SwarmProvider>);
    const runBtn = await screen.findByRole('button', { name: '运行检查' });
    expect(screen.getByTestId('merge-apply-btn')).toBeDisabled();
    await user.click(runBtn);
    await screen.findByRole('button', { name: '正在检查…' });
    expect(calls2.some((c) => c.method === 'merge/check')).toBe(true);
    verificationStatus = 'passed';
    emit2('merge/checkUpdated', { taskId: seed.taskUiId });
    await waitFor(() => expect(screen.getByTestId('merge-apply-btn')).toBeEnabled());
  });
});
