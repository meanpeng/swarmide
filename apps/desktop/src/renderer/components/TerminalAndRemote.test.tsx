import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CommandParams, CommandResult, TerminalSession } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, createTempGitRepo, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { terminalDrawer } from '../lib/terminalDrawer';

// jsdom has no layout/canvas, so xterm.js is replaced by a fake that records what the drawer feeds it.
const fakes = vi.hoisted(() => ({ terms: [] as Array<{ text: string; disposed: boolean; host: HTMLElement | null; focus: number; emitData(d: string): void; emitResize(c: number, r: number): void }> }));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    private dataCbs: Array<(d: string) => void> = [];
    private resizeCbs: Array<(s: { cols: number; rows: number }) => void> = [];
    state = { text: '', disposed: false, host: null as HTMLElement | null, focus: 0, emitData: (d: string) => this.dataCbs.forEach((cb) => cb(d)), emitResize: (cols: number, rows: number) => this.resizeCbs.forEach((cb) => cb({ cols, rows })) };
    constructor() { fakes.terms.push(this.state); }
    loadAddon() {}
    open(host: HTMLElement) { this.state.host = host; host.textContent = this.state.text; }
    write(d: string) { this.state.text += d; if (this.state.host) this.state.host.textContent = this.state.text; }
    focus() { this.state.focus++; }
    onData(cb: (d: string) => void) { this.dataCbs.push(cb); }
    onResize(cb: (s: { cols: number; rows: number }) => void) { this.resizeCbs.push(cb); }
    dispose() { this.state.disposed = true; }
  },
}));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

describe('terminal drawer + git remote bar', () => {
  it('opens an xterm for the task, shows kernel output, forwards typing and resize, and closes it', async () => {
    fakes.terms.length = 0;
    const repo = createTempGitRepo({ 'a.txt': '1\n' });
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { projectDir: repo.repoDir, withoutPendingItems: true });
    const calls: Array<[string, unknown]> = [];
    const session: TerminalSession = { id: 'term_x', taskId: 't' as never, seatId: null, cwd: repo.repoDir as never, shell: '/bin/sh', createdAt: 1, exited: false, exitCode: null };
    const { client, emit } = wrapKernelClient(h.client, async (m, p, fb) => {
      if (m === 'terminal/list') return [] as never;
      if (m === 'terminal/open') { calls.push([m, p]); return session as never; }
      if (m === 'terminal/write' || m === 'terminal/close' || m === 'terminal/resize') { calls.push([m, p]); return { ok: true } as never; }
      return fb();
    });
    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    await user.click(await screen.findByTestId('terminal-new-btn'));
    const out = await screen.findByTestId('terminal-output');
    expect(calls[0]![0]).toBe('terminal/open');
    await waitFor(() => expect(fakes.terms[0]!.host).toBe(out));
    expect(fakes.terms[0]!.focus).toBeGreaterThan(0);
    emit('terminal/output', { terminalId: 'term_x', data: '$ ' });
    await waitFor(() => expect(out).toHaveTextContent('$'));
    fakes.terms[0]!.emitData('ls\r');
    fakes.terms[0]!.emitResize(120, 40);
    await waitFor(() => expect(calls.filter(([m]) => m === 'terminal/write' || m === 'terminal/resize')).toEqual([
      ['terminal/write', { terminalId: 'term_x', data: 'ls\r' }],
      ['terminal/resize', { terminalId: 'term_x', cols: 120, rows: 40 }],
    ]));
    // collapse and expand again: the same xterm must stay attached to a live host and keep working
    await user.click(screen.getByRole('button', { name: '收起终端' }));
    expect(screen.queryByTestId('terminal-output')).not.toBeVisible();
    emit('terminal/output', { terminalId: 'term_x', data: 'while-hidden ' });
    await user.click(screen.getByTestId('terminal-toggle-btn'));
    const again = await screen.findByTestId('terminal-output');
    expect(again).toBe(out);
    expect(again).toBeVisible();
    await waitFor(() => expect(again).toHaveTextContent('while-hidden'));
    expect(fakes.terms).toHaveLength(1);
    expect(fakes.terms[0]!.host).toBe(again);
    fakes.terms[0]!.emitData('pwd\r');
    await waitFor(() => expect(calls.filter(([m]) => m === 'terminal/write').at(-1)).toEqual(['terminal/write', { terminalId: 'term_x', data: 'pwd\r' }]));
    await user.click(screen.getByTestId('terminal-close-term_x'));
    await waitFor(() => expect(screen.queryByTestId('terminal-output')).toBeNull());
    expect(calls.some(([m]) => m === 'terminal/close')).toBe(true);
    expect(fakes.terms[0]!.disposed).toBe(true);
    terminalDrawer.set(false);
  });

  it('re-attaches existing kernel terminals with their history and live output queued behind it', async () => {
    fakes.terms.length = 0;
    const repo = createTempGitRepo({ 'a.txt': '1\n' });
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { projectDir: repo.repoDir, withoutPendingItems: true });
    const session: TerminalSession = { id: 'term_h', taskId: 't' as never, seatId: null, cwd: repo.repoDir as never, shell: '/bin/sh', createdAt: 1, exited: false, exitCode: null };
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((r) => { releaseHistory = r; });
    const { client, emit } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'terminal/list') return [session] as never;
      if (m === 'terminal/history') { await historyGate; return { data: 'old output\r\n' } as never; }
      if (m === 'terminal/resize') return { ok: true } as never;
      return fb();
    });
    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    await waitFor(() => expect(fakes.terms).toHaveLength(1));
    emit('terminal/output', { terminalId: 'term_h', data: 'LIVE-DURING-LOAD' }); // arrives before the history does
    releaseHistory();
    const out = await screen.findByTestId('terminal-output');
    await waitFor(() => expect(out).toHaveTextContent('old output'));
    expect(fakes.terms[0]!.text).toBe('old output\r\nLIVE-DURING-LOAD');
    terminalDrawer.set(false);
  });

  it('keeps at most 4 exited tabs after repeated natural exits', async () => {
    const repo = createTempGitRepo({ 'a.txt': '1\n' });
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { projectDir: repo.repoDir, withoutPendingItems: true });
    let n = 0;
    const { client, emit } = wrapKernelClient(h.client, async (m, _p, fb) => {
      if (m === 'terminal/list') return [] as never;
      if (m === 'terminal/open') { n++; return { id: `term_${n}`, taskId: 't', seatId: null, cwd: repo.repoDir, shell: '/bin/sh', createdAt: n, exited: false, exitCode: null } as never; }
      if (m === 'terminal/resize') return { ok: true } as never;
      return fb();
    });
    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    for (let i = 1; i <= 5; i++) {
      await user.click(await screen.findByTestId('terminal-new-btn'));
      await screen.findByTestId(`terminal-tab-term_${i}`);
      emit('terminal/exit', { terminalId: `term_${i}`, exitCode: 0 });
    }
    await waitFor(() => expect(screen.queryByTestId('terminal-tab-term_1')).toBeNull());
    for (let i = 2; i <= 5; i++) expect(screen.getByTestId(`terminal-tab-term_${i}`)).toBeInTheDocument();
    terminalDrawer.set(false);
  });

  it('push needs a confirming second click; PR creation and CI checks render results', async () => {
    const repo = createTempGitRepo({ 'a.txt': '1\n' });
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { projectDir: repo.repoDir, withoutPendingItems: true });
    const spy = vi.fn();
    let checks: CommandResult<'git/checks'> = { ok: false, reason: 'no_pr', message: '当前分支还没有 PR，先创建 PR 后才能查看 CI 状态。' };
    const { client } = wrapKernelClient(h.client, async (m, p, fb) => {
      if (m === 'git/push') { spy(m, p); return { remote: 'origin', branch: 'main', setUpstream: true, output: '' } as never; }
      if (m === 'git/prCreate') { spy(m, p); return { url: 'https://github.com/o/r/pull/9', output: '' } as never; }
      if (m === 'git/checks') { spy(m, p); return checks as never; }
      return fb();
    });
    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await user.click(await screen.findByRole('tab', { name: 'Diff' }));
    await user.click(await screen.findByTestId('delivery-item-workspace'));
    const pushBtn = await screen.findByTestId('git-push-btn');
    await user.click(pushBtn);
    expect(spy).not.toHaveBeenCalled();
    expect(pushBtn).toHaveTextContent('确认推送');
    await user.click(pushBtn);
    await waitFor(() => expect(spy).toHaveBeenCalledWith('git/push', expect.objectContaining({ projectDir: repo.repoDir })));

    await user.click(screen.getByTestId('git-checks-btn'));
    expect(await screen.findByTestId('git-checks-error')).toHaveTextContent('还没有 PR');

    await user.click(screen.getByTestId('git-pr-toggle-btn'));
    expect(screen.getByTestId('git-pr-submit-btn')).toBeDisabled();
    await user.type(screen.getByLabelText('PR 标题'), 'feat: x');
    await user.click(screen.getByTestId('git-pr-submit-btn'));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('git/prCreate', expect.objectContaining({ title: 'feat: x', draft: false })));
    expect(await screen.findByTestId('git-pr-url')).toHaveTextContent('pull/9');

    checks = { ok: true, branch: 'main', summary: { pass: 1, fail: 1, pending: 0, skipping: 0, cancel: 0 }, items: [
      { name: 'build', state: 'SUCCESS', bucket: 'pass', workflow: 'CI', link: null },
      { name: 'lint', state: 'FAILURE', bucket: 'fail', workflow: null, link: 'https://github.com/o/r/actions/runs/1' },
    ] };
    await user.click(screen.getByTestId('git-checks-btn'));
    expect(await screen.findByTestId('git-checks-summary')).toHaveTextContent('通过 1 · 失败 1');
    expect(screen.getByTestId('git-check-fail')).toHaveTextContent('lint');
  });
});

