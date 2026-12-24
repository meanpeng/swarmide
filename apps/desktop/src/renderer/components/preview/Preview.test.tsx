import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwarmDesktopApi } from '../../../shared/desktopApi';
import type { PreviewBlockedEvent } from '../../../shared/preview';
import { App } from '../../App';
import { createKernelTestHarness, createTempDir, seedStandardWorkspace } from '../../test/kernelTestHarness';
import { locateInRoots } from '../../lib/workspaceRoots';
import { SwarmProvider } from '../../store/SwarmContext';
import { MarkdownContent } from '../MarkdownContent';
import { SeatLinkBase } from '../SeatLinkBase';

const GUEST_ID = 7;
/** jsdom has no `<webview>`: give elements the methods the preview calls. */
const guestMethods = {
  reload: vi.fn(),
  stop: vi.fn(),
  goBack: vi.fn(),
  goForward: vi.fn(),
  canGoBack: () => true,
  canGoForward: () => false,
  getWebContentsId: () => GUEST_ID,
};
const guest = () => screen.getByTestId('preview-guest') as HTMLElement & { src?: string };
const emit = (name: string, detail: object = {}) => act(() => void guest().dispatchEvent(Object.assign(new Event(name), detail)));
const link = (md: string) => render(<MarkdownContent content={md} />);
const tab = (name: string) => screen.getByRole('tab', { name });

async function setup() {
  const dir = createTempDir();
  fs.writeFileSync(`${dir}/game.html`, '<canvas></canvas>');
  fs.writeFileSync(`${dir}/clip.mp4`, Buffer.from([0, 0, 0]));
  fs.writeFileSync(`${dir}/notes.md`, '# n');
  const h = createKernelTestHarness();
  await seedStandardWorkspace(h, { projectDir: dir });
  let blocked: (e: PreviewBlockedEvent) => void = () => undefined;
  const bridge = {
    openFileAt: vi.fn().mockResolvedValue({ ok: true }),
    previewOpen: vi.fn(async (_root: string, path: string) => ({ ok: true as const, url: `swarm-preview://t/${path}` })),
    previewRelease: vi.fn().mockResolvedValue(undefined),
    previewOpenDefault: vi.fn().mockResolvedValue({ ok: true }),
    onPreviewBlocked: (fn: typeof blocked) => {
      blocked = fn;
      return () => undefined;
    },
  };
  window.swarmDesktop = bridge as unknown as SwarmDesktopApi;
  const user = userEvent.setup();
  render(<App injectedClient={h.client} />);
  await screen.findByTestId('context-headline');
  return { dir, h, bridge, user, block: (e: PreviewBlockedEvent) => act(() => blocked(e)) };
}

beforeEach(() => {
  localStorage.clear();
  Object.assign(HTMLElement.prototype, guestMethods);
  vi.spyOn(window, 'open').mockReturnValue(null);
});
afterEach(() => {
  for (const k of Object.keys(guestMethods)) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[k];
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('web links', () => {
  it('opens local servers in the preview tab and the rest of the web in the system browser', async () => {
    const { user } = await setup();
    link('[dev](http://localhost:5173/app) and [docs](https://example.com/)');
    await user.click(screen.getByText('dev'));
    expect(await screen.findByTestId('web-preview')).toBeInTheDocument();
    expect(guest()).toHaveAttribute('src', 'http://localhost:5173/app');
    expect(guest()).toHaveAttribute('partition', 'swarm-preview');
    expect(guest()).not.toHaveAttribute('preload');
    expect(guest()).not.toHaveAttribute('allowpopups');
    const docs = screen.getByText('docs');
    expect(docs).toHaveAttribute('target', '_blank');
    expect(fireEvent.click(docs)).toBe(true);
    expect(guest()).toHaveAttribute('src', 'http://localhost:5173/app');
  });

  it('offers the other way to open in the context menu, for both kinds', async () => {
    const { user } = await setup();
    link('[dev](http://127.0.0.1:3000/) [docs](https://example.com/)');
    fireEvent.contextMenu(screen.getByText('dev'));
    await user.click(screen.getByTestId('file-menu-open-browser'));
    expect(window.open).toHaveBeenCalledWith('http://127.0.0.1:3000/', '_blank', 'noreferrer');
    fireEvent.contextMenu(screen.getByText('docs'));
    await user.click(screen.getByTestId('file-menu-open-preview'));
    expect(await screen.findByTestId('preview-guest')).toHaveAttribute('src', 'https://example.com/');
  });

  it('makes a local address written as inline code clickable', async () => {
    const { user } = await setup();
    link('Running at `http://localhost:4000/` with `npm start`');
    await user.click(screen.getByText('http://localhost:4000/'));
    expect(await screen.findByTestId('preview-guest')).toHaveAttribute('src', 'http://localhost:4000/');
  });
});

describe('web preview tab', () => {
  async function openDev() {
    const ctx = await setup();
    link('[dev](http://localhost:5173/)');
    await ctx.user.click(screen.getByText('dev'));
    await screen.findByTestId('preview-guest');
    return ctx;
  }

  it('navigates from the address bar and rejects local file addresses', async () => {
    const { user } = await setup();
    await user.click(tab('预览'));
    const bar = await screen.findByRole('textbox', { name: '网页地址' });
    await user.type(bar, 'file:///etc/hosts{Enter}');
    expect(screen.getByText(/只能打开 http/)).toBeInTheDocument();
    expect(screen.queryByTestId('preview-guest')).toBeNull();
    await user.clear(bar);
    await user.type(bar, 'localhost:5173{Enter}');
    expect(guest()).toHaveAttribute('src', 'http://localhost:5173/');
    emit('dom-ready');
    emit('did-stop-loading');
    emit('did-navigate', { url: 'http://localhost:5173/next' });
    await user.click(screen.getByRole('button', { name: '后退' }));
    expect(guestMethods.goBack).toHaveBeenCalled();
    expect(bar).toHaveValue('http://localhost:5173/next');
    expect(screen.getByRole('button', { name: '前进' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '刷新页面' }));
    expect(guestMethods.reload).toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: '用系统浏览器打开' }));
    expect(window.open).toHaveBeenCalledWith('http://localhost:5173/next', '_blank', 'noreferrer');
  });

  it('explains a failed load and retries it', async () => {
    const { user } = await openDev();
    emit('did-fail-load', { errorCode: -3, isMainFrame: true, validatedURL: 'http://localhost:5173/' });
    emit('did-fail-load', { errorCode: -102, isMainFrame: false, validatedURL: 'http://localhost:5173/frame' });
    expect(screen.queryByText(/本机服务可能还没启动/)).toBeNull();
    emit('did-fail-load', { errorCode: -102, isMainFrame: true, validatedURL: 'http://localhost:5173/' });
    expect(screen.getByText(/本机服务可能还没启动/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '重试' }));
    expect(guest().src).toBe('http://localhost:5173/');
    expect(screen.queryByText(/本机服务可能还没启动/)).toBeNull();
  });

  it('shows what this guest was refused, not what another one was', async () => {
    const { user, block } = await openDev();
    emit('dom-ready');
    block({ guestId: GUEST_ID + 1, kind: 'download', url: 'https://a.com/other' });
    expect(screen.queryByText('https://a.com/other')).toBeNull();
    block({ guestId: GUEST_ID, kind: 'popup', url: 'https://a.com/' });
    await user.click(within(screen.getByTestId('preview-frame')).getByRole('button', { name: '用系统浏览器打开' }));
    expect(window.open).toHaveBeenCalledWith('https://a.com/', '_blank', 'noreferrer');
  });

  it('destroys the guest when the tab or the task is left, and reloads the last address on return', async () => {
    const { user } = await openDev();
    emit('did-navigate', { url: 'http://localhost:5173/deep' });
    await user.click(tab('对话'));
    expect(screen.queryByTestId('preview-guest')).toBeNull();
    await user.click(tab('预览'));
    expect(guest()).toHaveAttribute('src', 'http://localhost:5173/deep');
    const left = guest();
    fireEvent.keyDown(window, { key: 'n', metaKey: true });
    await waitFor(() => expect(left).not.toBeInTheDocument());
  });
});

describe('finished files in the file panel', () => {
  it('renders HTML by default, switches to source and back, and releases the grant when left', async () => {
    const { dir, user, bridge } = await setup();
    await user.click(tab('文件'));
    await user.click(await screen.findByTestId('tree-node-game.html'));
    expect(await screen.findByTestId('preview-guest')).toHaveAttribute('src', 'swarm-preview://t/game.html');
    expect(bridge.previewOpen).toHaveBeenCalledWith(dir, 'game.html');
    await user.click(screen.getByRole('button', { name: '刷新预览' }));
    expect(guestMethods.reload).toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '查看源码' }));
    expect(await screen.findByTestId('file-preview-code')).toHaveTextContent('<canvas></canvas>');
    expect(screen.queryByTestId('preview-guest')).toBeNull();
    expect(bridge.previewRelease).toHaveBeenCalledExactlyOnceWith('swarm-preview://t/game.html');

    await user.click(screen.getByRole('button', { name: '渲染预览' }));
    await screen.findByTestId('preview-guest');
    await user.click(tab('对话'));
    expect(screen.queryByTestId('preview-guest')).toBeNull();
    expect(bridge.previewRelease).toHaveBeenCalledTimes(2);
  });

  it('releases a grant that arrives after the preview was already left', async () => {
    const { user, bridge } = await setup();
    let grant!: (r: { ok: true; url: string }) => void;
    bridge.previewOpen.mockReturnValueOnce(new Promise((r) => (grant = r)));
    await user.click(tab('文件'));
    await user.click(await screen.findByTestId('tree-node-game.html'));
    await user.click(screen.getByTestId('tree-node-notes.md'));
    grant({ ok: true, url: 'swarm-preview://t/late.html' });
    await waitFor(() => expect(bridge.previewRelease).toHaveBeenCalledWith('swarm-preview://t/late.html'));
  });

  it('plays video in the panel from a link, without handing it to an editor', async () => {
    const { dir, user, bridge } = await setup();
    link(`[demo](${dir}/clip.mp4)`);
    await user.click(screen.getByText('demo'));
    expect(await screen.findByTestId('preview-guest')).toHaveAttribute('src', 'swarm-preview://t/clip.mp4');
    await user.click(screen.getByRole('button', { name: '用默认应用打开' }));
    expect(bridge.previewOpenDefault).toHaveBeenCalledWith(dir, 'clip.mp4');
    expect(bridge.openFileAt).not.toHaveBeenCalled();
  });

  it('replaces the guest and its grant when another artifact is picked in the same panel', async () => {
    const { dir, user, bridge } = await setup();
    fs.writeFileSync(`${dir}/song.mp3`, Buffer.from([0]));
    await user.click(tab('文件'));
    let previous: HTMLElement | null = null;
    const opened: string[] = [];
    for (const name of ['game.html', 'clip.mp4', 'song.mp3', 'game.html']) {
      await user.click(await screen.findByTestId(`tree-node-${name}`));
      await waitFor(() => expect(guest()).toHaveAttribute('src', `swarm-preview://t/${name}`));
      if (previous) expect(previous).not.toBeInTheDocument();
      // Every grant but the one on screen has been given back, in order.
      expect(bridge.previewRelease.mock.calls.map((c) => c[0])).toEqual(opened);
      opened.push(`swarm-preview://t/${name}`);
      previous = guest();
    }
  });

  it('resolves a relative link in a member message against that member’s worktree', async () => {
    const { h, user, bridge } = await setup();
    const worktree = h.store.runtime.worktrees(h.store.tasks.listTasks(false)[0]!.id).find((w) => w.seatId)!;
    fs.mkdirSync(worktree.path, { recursive: true });
    fs.writeFileSync(`${worktree.path}/made.html`, 'x');
    render(
      <SwarmProvider injectedClient={h.client}>
        <SeatLinkBase seatId={worktree.seatId}>
          <MarkdownContent content="[rel](made.html)" />
        </SeatLinkBase>
      </SwarmProvider>,
    );
    await waitFor(() => expect(screen.getByText('rel')).toHaveAttribute('title', `${worktree.path}/made.html`));
    await user.click(screen.getByText('rel'));
    await waitFor(() => expect(bridge.previewOpen).toHaveBeenLastCalledWith(worktree.path, 'made.html'));
  });

  it('offers a PDF to its default app instead of an empty panel', async () => {
    const { dir, user, bridge } = await setup();
    fs.writeFileSync(`${dir}/doc.pdf`, Buffer.from([37, 80, 68, 70, 0]));
    link(`[doc](${dir}/doc.pdf)`);
    await user.click(screen.getByText('doc'));
    expect(await screen.findByText(/PDF 暂不支持/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '用默认应用打开' }));
    expect(bridge.previewOpenDefault).toHaveBeenCalledWith(dir, 'doc.pdf');
    expect(bridge.previewOpen).not.toHaveBeenCalled();
  });

  it('opens files a member made in its own worktree and can switch back to the project', async () => {
    const { dir, h, user, bridge } = await setup();
    const taskId = h.store.tasks.listTasks(false)[0]!.id;
    const worktree = h.store.runtime.worktrees(taskId).find((w) => w.seatId)!;
    fs.mkdirSync(`${worktree.path}/dist`, { recursive: true });
    fs.writeFileSync(`${worktree.path}/dist/index.html`, 'x');
    link(`[made](${worktree.path}/dist/index.html)`);
    await user.click(screen.getByText('made'));
    await waitFor(() => expect(bridge.previewOpen).toHaveBeenLastCalledWith(worktree.path, 'dist/index.html'));
    const select = await screen.findByTestId('files-root-select');
    expect(select).toHaveValue(worktree.path);
    await user.selectOptions(select, dir);
    expect(await screen.findByTestId('tree-node-game.html')).toBeInTheDocument();
  });
});

it('picks the innermost root for a worktree nested in the project, and none for outside paths', () => {
  const roots = [
    { path: '/p', label: '主工作区' },
    { path: '/p/.wt/a', label: 'a' },
  ];
  expect(locateInRoots(roots, '/p/.wt/a/x.html')).toEqual({ root: '/p/.wt/a', rel: 'x.html' });
  expect(locateInRoots(roots, '/p/x.html')).toEqual({ root: '/p', rel: 'x.html' });
  expect(locateInRoots(roots, '/p/.wt/a/../../../etc/x')).toBeNull();
});
