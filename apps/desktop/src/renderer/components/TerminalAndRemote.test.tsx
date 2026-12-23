import { setThemePreference } from '../lib/theme';
import { GitRemoteBar } from './GitRemoteBar';
import type { TaskId } from '@swarmide/shared';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CommandName, CommandParams, CommandResult, TerminalSession } from '@swarmide/shared';
import { App } from '../App';
import { createKernelTestHarness, createTempGitRepo, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { SelectTaskButtons, renderWithSwarm } from '../test/componentTestHelpers';
import { terminalDrawer, unseenTerminalChunk } from '../lib/terminalDrawer';
import { TerminalDrawer } from './TerminalDrawer';

// jsdom has no layout/canvas, so xterm.js is replaced by a fake that records what the drawer feeds it.
const fakes = vi.hoisted(() => ({
  terms: [] as Array<{
    text: string;
    options: { theme: { background?: string } };
    disposed: boolean;
    host: HTMLElement | null;
    focus: number;
    emitData(d: string): void;
    emitResize(c: number, r: number): void;
  }>,
}));
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    options = { theme: {} };
    onSelectionChange() {}
    hasSelection() {
      return true;
    }
    getSelection() {
      return '终端输出';
    }
    clear() {
      this.state.text = '';
    }
    paste(data: string) {
      this.state.emitData(data);
    }
    private dataCbs: Array<(d: string) => void> = [];
    private resizeCbs: Array<(s: { cols: number; rows: number }) => void> = [];
    state = {
      options: this.options,
      text: '',
      disposed: false,
      host: null as HTMLElement | null,
      focus: 0,
      emitData: (d: string) => this.dataCbs.forEach((cb) => cb(d)),
      emitResize: (cols: number, rows: number) => this.resizeCbs.forEach((cb) => cb({ cols, rows })),
    };
    constructor() {
      fakes.terms.push(this.state);
    }
    loadAddon() {}
    open(host: HTMLElement) {
      this.state.host = host;
      host.textContent = this.state.text;
    }
    write(d: string) {
      this.state.text += d;
      if (this.state.host) this.state.host.textContent = this.state.text;
    }
    focus() {
      this.state.focus++;
    }
    onData(cb: (d: string) => void) {
      this.dataCbs.push(cb);
    }
    onResize(cb: (s: { cols: number; rows: number }) => void) {
      this.resizeCbs.push(cb);
    }
    dispose() {
      this.state.disposed = true;
    }
  },
}));
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

async function setupWithRepo(
  overrideCall?: <M extends CommandName>(
    m: M,
    p: CommandParams<M>,
    fb: () => Promise<CommandResult<M>>,
    repoDir: string,
  ) => Promise<CommandResult<M>>,
) {
  fakes.terms.length = 0;
  const repo = createTempGitRepo({ 'a.txt': '1\n' });
  const h = createKernelTestHarness();
  await seedStandardWorkspace(h, { projectDir: repo.repoDir, withoutPendingItems: true });
  const wrapped = wrapKernelClient(h.client, overrideCall ? (m, p, fb) => overrideCall(m, p, fb, repo.repoDir) : undefined);
  const user = userEvent.setup();
  return { repo, h, ...wrapped, user };
}

describe('terminal drawer + git remote bar', () => {
  it('opens an xterm for the task, shows kernel output, forwards typing and resize, and closes it', async () => {
    const calls: Array<[string, unknown]> = [];
    const { user, client, emit } = await setupWithRepo(async (m, p, fb, repoDir) => {
      if (m === 'terminal/list') return [] as never;
      if (m === 'terminal/open') {
        calls.push([m, p]);
        return {
          id: 'term_x',
          taskId: 't',
          seatId: null,
          cwd: repoDir,
          shell: '/bin/sh',
          createdAt: 1,
          exited: false,
          exitCode: null,
        } as never;
      }
      if (m === 'terminal/write' || m === 'terminal/close' || m === 'terminal/resize') {
        calls.push([m, p]);
        return { ok: true } as never;
      }
      return fb();
    });
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    await user.click(await screen.findByTestId('terminal-new-btn'));
    const out = await screen.findByTestId('terminal-output');
    expect(calls[0]![0]).toBe('terminal/open');
    await waitFor(() => expect(fakes.terms[0]!.host).toBe(out));
    expect(fakes.terms[0]!.focus).toBeGreaterThan(0);
    act(() => setThemePreference('dark'));
    expect(fakes.terms[0]!.options.theme.background).toBe('#0b0b0c');
    act(() => setThemePreference('light'));
    expect(fakes.terms[0]!.options.theme.background).toBe('#ffffff');
    const grip = screen.getByLabelText('调整终端高度');
    grip.setPointerCapture = vi.fn();
    fireEvent(grip, new MouseEvent('pointerdown', { clientY: 450, bubbles: true }));
    fireEvent(grip, new MouseEvent('pointermove', { clientY: 400, bubbles: true }));
    fireEvent.lostPointerCapture(grip);
    expect(localStorage.getItem('terminal.height')).toBe('350');
    localStorage.removeItem('terminal.height');

    emit('terminal/output', { terminalId: 'term_x', data: '$ ' });
    await waitFor(() => expect(out).toHaveTextContent('$'));
    fakes.terms[0]!.emitData('ls\r');
    fakes.terms[0]!.emitResize(120, 40);
    await waitFor(() =>
      expect(calls.filter(([m]) => m === 'terminal/write' || m === 'terminal/resize')).toEqual([
        ['terminal/write', { terminalId: 'term_x', data: 'ls\r' }],
        ['terminal/resize', { terminalId: 'term_x', cols: 120, rows: 40 }],
      ]),
    );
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
    await waitFor(() =>
      expect(calls.filter(([m]) => m === 'terminal/write').at(-1)).toEqual(['terminal/write', { terminalId: 'term_x', data: 'pwd\r' }]),
    );
    vi.stubGlobal('swarmDesktop', { getPathForFile: () => "/tmp/a b'c$\n" });
    fireEvent.drop(again, { dataTransfer: { files: [new File(['x'], 'x')] } });
    vi.unstubAllGlobals();
    expect(calls.at(-1)).toEqual(['terminal/write', { terminalId: 'term_x', data: "$'/tmp/a b\\'c$\\x0a'" }]);
    fireEvent.keyDown(again, { metaKey: true, key: 'k' });
    expect(fakes.terms[0]!.text).toBe('');
    await user.click(screen.getByText('加入输入框'));
    expect(screen.getByTestId('composer-editor')).toHaveTextContent('终端输出');
    await user.click(screen.getByTestId('terminal-close-term_x'));
    await waitFor(() => expect(screen.queryByTestId('terminal-output')).toBeNull());
    expect(calls.some(([m]) => m === 'terminal/close')).toBe(true);
    expect(fakes.terms[0]!.disposed).toBe(true);
    terminalDrawer.set(false);
  });

  it('re-attaches existing kernel terminals with their history and live output queued behind it', async () => {
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((r) => {
      releaseHistory = r;
    });
    const { user, client, emit } = await setupWithRepo(async (m, _p, fb, repoDir) => {
      if (m === 'terminal/list')
        return [
          {
            id: 'term_h',
            taskId: 't' as never,
            seatId: null,
            cwd: repoDir as never,
            shell: '/bin/sh',
            createdAt: 1,
            exited: false,
            exitCode: null,
          } satisfies TerminalSession,
        ] as never;
      if (m === 'terminal/history') {
        await historyGate;
        return { data: 'old output\r\n' } as never;
      }
      if (m === 'terminal/resize') return { ok: true } as never;
      return fb();
    });
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    await waitFor(() => expect(fakes.terms).toHaveLength(1));
    emit('terminal/output', { terminalId: 'term_h', data: 'LIVE-DURING-LOAD' });
    releaseHistory();
    const out = await screen.findByTestId('terminal-output');
    await waitFor(() => expect(out).toHaveTextContent('old output'));
    expect(fakes.terms[0]!.text).toBe('old output\r\nLIVE-DURING-LOAD');
    terminalDrawer.set(false);
  });

  it('dedups history/live overlap by kernel offsets: drops covered chunks and trims partial overlaps exactly', async () => {
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((r) => {
      releaseHistory = r;
    });
    const { user, client, emit } = await setupWithRepo(async (m, _p, fb, repoDir) => {
      if (m === 'terminal/list')
        return [
          {
            id: 'term_o',
            taskId: 't' as never,
            seatId: null,
            cwd: repoDir as never,
            shell: '/bin/sh',
            createdAt: 1,
            exited: false,
            exitCode: null,
            endOffset: 6,
          } satisfies TerminalSession,
        ] as never;
      if (m === 'terminal/history') {
        await historyGate;
        return { data: 'abcdef', startOffset: 0, endOffset: 6 } as never;
      }
      if (m === 'terminal/resize') return { ok: true } as never;
      return fb();
    });
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    await waitFor(() => expect(fakes.terms).toHaveLength(1));
    // Arrive while the snapshot is loading: fully covered, partially covered, and fresh.
    emit('terminal/output', { terminalId: 'term_o', data: 'abc', offset: 0, endOffset: 3 });
    emit('terminal/output', { terminalId: 'term_o', data: 'defGH', offset: 3, endOffset: 8 });
    emit('terminal/output', { terminalId: 'term_o', data: 'IJ', offset: 8, endOffset: 10 });
    releaseHistory();
    await waitFor(() => expect(fakes.terms[0]!.text).toBe('abcdefGHIJ'));
    // Live stream after the flush: a replayed tail overlapping the cursor keeps only its unseen suffix.
    emit('terminal/output', { terminalId: 'term_o', data: 'HIJK', offset: 7, endOffset: 11 });
    emit('terminal/output', { terminalId: 'term_o', data: 'IJ', offset: 8, endOffset: 10 });
    await waitFor(() => expect(fakes.terms[0]!.text).toBe('abcdefGHIJK'));
    terminalDrawer.set(false);
  });

  it('drops a terminal/open reply that lands after switching tasks', async () => {
    let resolveOpen!: (s: TerminalSession) => void;
    const opened = new Promise<TerminalSession>((r) => {
      resolveOpen = r;
    });
    const calls: string[] = [];
    fakes.terms.length = 0;
    const repo = createTempGitRepo({ 'a.txt': '1\n' });
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { projectDir: repo.repoDir, withoutPendingItems: true });
    const { client } = wrapKernelClient(h.client, (m, _p, fb) => {
      calls.push(m);
      if (m === 'terminal/list') return Promise.resolve([]) as never;
      if (m === 'terminal/open') return opened as never;
      return fb();
    });
    const user = userEvent.setup();
    terminalDrawer.set(true);
    renderWithSwarm(
      client,
      <>
        <SelectTaskButtons />
        <TerminalDrawer />
      </>,
    );
    await user.click(await screen.findByTestId('terminal-new-btn'));
    await waitFor(() => expect(calls).toContain('terminal/open'));
    await user.click(screen.getByTestId(`select-task-${seed.taskSoloId}`));
    await waitFor(() => expect(calls.filter((c) => c === 'terminal/list')).toHaveLength(2));
    resolveOpen({
      id: 'term_late',
      taskId: seed.taskUiId,
      seatId: null,
      cwd: repo.repoDir as never,
      shell: '/bin/sh',
      createdAt: 1,
      exited: false,
      exitCode: null,
      endOffset: 0,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('terminal-tab-term_late')).toBeNull();
    expect(fakes.terms).toHaveLength(0);
    expect(calls).not.toContain('terminal/history');
    terminalDrawer.set(false);
  });

  it('writes the exit notice after output still queued behind the history snapshot', async () => {
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((r) => {
      releaseHistory = r;
    });
    const { user, client, emit } = await setupWithRepo(async (m, _p, fb, repoDir) => {
      if (m === 'terminal/list') return [] as never;
      if (m === 'terminal/open')
        return {
          id: 'term_q',
          taskId: 't',
          seatId: null,
          cwd: repoDir,
          shell: '/bin/sh',
          createdAt: 1,
          exited: false,
          exitCode: null,
          endOffset: 0,
        } as never;
      if (m === 'terminal/history') {
        await historyGate;
        return { data: 'hello\r\n', startOffset: 0, endOffset: 7 } as never;
      }
      if (m === 'terminal/resize') return { ok: true } as never;
      return fb();
    });
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    await user.click(await screen.findByTestId('terminal-new-btn'));
    await screen.findByTestId('terminal-tab-term_q');
    emit('terminal/output', { terminalId: 'term_q', data: 'hello\r\n', offset: 0, endOffset: 7 });
    emit('terminal/exit', { terminalId: 'term_q', exitCode: 0 });
    releaseHistory();
    await waitFor(() => expect(fakes.terms[0]!.text).toContain('进程已退出'));
    expect(fakes.terms[0]!.text).toBe('hello\r\n\r\n\x1b[2m[进程已退出，退出码 0]\x1b[0m\r\n');
    terminalDrawer.set(false);
  });

  it('drops a terminal/open reply landing while the drawer is collapsed and re-attaches it via terminal/list on reopen', async () => {
    let resolveOpen!: (s: TerminalSession) => void;
    const opened = new Promise<TerminalSession>((r) => {
      resolveOpen = r;
    });
    const calls: string[] = [];
    let listed: TerminalSession[] = [];
    const { user, client } = await setupWithRepo(async (m, _p, fb) => {
      calls.push(m);
      if (m === 'terminal/list') return listed as never;
      if (m === 'terminal/open') return opened as never;
      if (m === 'terminal/history') return { data: 'prompt$ ', startOffset: 0, endOffset: 8 } as never;
      if (m === 'terminal/resize') return { ok: true } as never;
      return fb();
    });
    render(<App injectedClient={client} />);
    await user.click(await screen.findByTestId('terminal-toggle-btn'));
    await user.click(await screen.findByTestId('terminal-new-btn'));
    await waitFor(() => expect(calls).toContain('terminal/open'));
    await user.click(screen.getByRole('button', { name: '收起终端' }));
    const session = {
      id: 'term_hidden',
      taskId: 't' as never,
      seatId: null,
      cwd: '/tmp' as never,
      shell: '/bin/sh',
      createdAt: 1,
      exited: false,
      exitCode: null,
      endOffset: 8,
    } satisfies TerminalSession;
    listed = [session];
    resolveOpen(session);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId('terminal-tab-term_hidden')).toBeNull();
    expect(calls).not.toContain('terminal/history');
    expect(fakes.terms).toHaveLength(0);

    await user.click(screen.getByTestId('terminal-toggle-btn'));
    await screen.findByTestId('terminal-tab-term_hidden');
    await waitFor(() => expect(fakes.terms[0]!.text).toBe('prompt$ '));
    expect(fakes.terms).toHaveLength(1);
    terminalDrawer.set(false);
  });

  it('unseenTerminalChunk trims against the cursor and passes legacy chunks through', () => {
    expect(unseenTerminalChunk(5, { data: 'abc', offset: 0, endOffset: 3 })).toEqual({ data: '', cursor: 5 });
    expect(unseenTerminalChunk(5, { data: 'defgh', offset: 3, endOffset: 8 })).toEqual({ data: 'fgh', cursor: 8 });
    expect(unseenTerminalChunk(5, { data: 'xy', offset: 5, endOffset: 7 })).toEqual({ data: 'xy', cursor: 7 });
    expect(unseenTerminalChunk(null, { data: 'legacy' })).toEqual({ data: 'legacy', cursor: null });
    expect(unseenTerminalChunk(null, { data: 'z', offset: 2, endOffset: 3 })).toEqual({ data: 'z', cursor: 3 });
  });

  it('keeps at most 4 exited tabs after repeated natural exits', async () => {
    let n = 0;
    const { user, client, emit } = await setupWithRepo(async (m, _p, fb, repoDir) => {
      if (m === 'terminal/list') return [] as never;
      if (m === 'terminal/open') {
        n++;
        return {
          id: `term_${n}`,
          taskId: 't',
          seatId: null,
          cwd: repoDir,
          shell: '/bin/sh',
          createdAt: n,
          exited: false,
          exitCode: null,
        } as never;
      }
      if (m === 'terminal/resize') return { ok: true } as never;
      return fb();
    });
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

  it('opens local branches and read-only commit details from the main workspace', async () => {
    const { client, repo, user } = await setupWithRepo();
    renderWithSwarm(client, <GitRemoteBar taskId={null} projectDir={repo.repoDir} branch="main" />);
    await user.click(screen.getByRole('button', { name: '分支' }));
    const input = await screen.findByPlaceholderText('新分支名');
    await user.type(input, 'next');
    await user.click(screen.getByRole('button', { name: '提交历史' }));
    const commit = await screen.findByRole('button', { name: /^[a-f0-9]{8} ·/ });
    await user.click(commit);
    expect(await screen.findByText(/diff --git a\/a.txt/)).toBeVisible();
  });
  it('keeps PR drafts by task across remount and clears all fields on success', async () => {
    const { client, repo, user } = await setupWithRepo(async (m, p, fb) =>
      m === 'git/prCreate' ? ({ url: 'https://example.org/pr', output: '' } as never) : fb(),
    );
    const mount = async (id: string) => {
      const view = renderWithSwarm(client, <GitRemoteBar taskId={id as TaskId} projectDir={repo.repoDir} branch="main" />);
      await user.click(screen.getByTestId('git-pr-toggle-btn'));
      return view;
    };
    const first = await mount('a');
    await user.type(screen.getByLabelText('PR 标题'), '标题');
    await user.type(screen.getByLabelText('PR 说明'), '正文');
    await user.click(screen.getByRole('checkbox'));
    first.unmount();
    const other = await mount('b');
    expect(screen.getByLabelText('PR 标题')).toHaveValue('');
    other.unmount();
    const again = await mount('a');
    expect(screen.getByLabelText('PR 标题')).toHaveValue('标题');
    expect(screen.getByLabelText('PR 说明')).toHaveValue('正文');
    expect(screen.getByRole('checkbox')).toBeChecked();
    await user.click(screen.getByTestId('git-pr-submit-btn'));
    await screen.findByTestId('git-pr-url');
    again.unmount();
    await mount('a');
    expect(screen.getByLabelText('PR 标题')).toHaveValue('');
    expect(screen.getByLabelText('PR 说明')).toHaveValue('');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
  });

  it('push needs a confirming second click; PR creation and CI checks render results', async () => {
    const spy = vi.fn();
    let checks: CommandResult<'git/checks'> = { ok: false, reason: 'no_pr', message: '当前分支还没有 PR，先创建 PR 后才能查看 CI 状态。' };
    const { repo, user, client } = await setupWithRepo(async (m, p, fb) => {
      if (m === 'git/push') {
        spy(m, p);
        return { remote: 'origin', branch: 'main', setUpstream: true, output: '' } as never;
      }
      if (m === 'git/prCreate') {
        spy(m, p);
        return { url: 'https://github.com/o/r/pull/9', output: '' } as never;
      }
      if (m === 'git/checks') {
        spy(m, p);
        return checks as never;
      }
      return fb();
    });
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

    checks = {
      ok: true,
      branch: 'main',
      summary: { pass: 1, fail: 1, pending: 0, skipping: 0, cancel: 0 },
      items: [
        { name: 'build', state: 'SUCCESS', bucket: 'pass', workflow: 'CI', link: null },
        { name: 'lint', state: 'FAILURE', bucket: 'fail', workflow: null, link: 'https://github.com/o/r/actions/runs/1' },
      ],
    };
    await user.click(screen.getByTestId('git-checks-btn'));
    expect(await screen.findByTestId('git-checks-summary')).toHaveTextContent('通过 1 · 失败 1');
    expect(screen.getByTestId('git-check-fail')).toHaveTextContent('lint');
  });
});
