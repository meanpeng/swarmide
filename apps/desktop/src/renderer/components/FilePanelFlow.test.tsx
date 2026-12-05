import fs from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { SwarmDesktopApi } from '../../shared/desktopApi';
import { App } from '../App';
import { MarkdownContent } from './MarkdownContent';
import { createKernelTestHarness, createTempDir, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import type { CommandName } from '@swarmide/shared';
import { FILE_TREE_STORAGE_KEY } from '../lib/fileTree';

function makeProject() {
  const dir = createTempDir();
  fs.mkdirSync(`${dir}/src/lib`, { recursive: true });
  fs.mkdirSync(`${dir}/docs`);
  fs.writeFileSync(`${dir}/src/lib/util.ts`, Array.from({ length: 40 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join('\n') + '\n');
  fs.writeFileSync(`${dir}/README.md`, '# Title\n');
  fs.writeFileSync(`${dir}/blob.bin`, Buffer.from([0, 1, 2, 3]));
  fs.writeFileSync(`${dir}/docs/a.md`, 'a');
  return dir;
}

/** 可按 (method, 第 n 次, params) 拦截并手动放行/替换响应的客户端。 */
function gatedClient(h: ReturnType<typeof createKernelTestHarness>, shouldGate: (method: CommandName, params: unknown, nth: number) => { replace?: unknown } | null) {
  const counts = new Map<string, number>();
  const gates: { release: () => void }[] = [];
  const wrapped = wrapKernelClient(h.client, async (method, params, fallback) => {
    const key = `${method}:${JSON.stringify(params)}`;
    const nth = (counts.get(key) ?? 0) + 1;
    counts.set(key, nth);
    const g = shouldGate(method, params, nth);
    if (!g) return fallback();
    const real = await fallback();
    await new Promise<void>((resolve) => gates.push({ release: resolve }));
    return (g.replace ?? real) as never;
  });
  return { client: wrapped.client, releaseAll: () => act(() => { gates.splice(0).forEach((x) => x.release()); }), pending: () => gates.length };
}

async function setup(wrap?: (h: ReturnType<typeof createKernelTestHarness>) => import('@swarmide/shared').KernelClient) {
  const dir = makeProject();
  const h = createKernelTestHarness();
  await seedStandardWorkspace(h, { projectDir: dir });
  const bridge = {
    openFileAt: vi.fn().mockResolvedValue({ ok: true }),
    revealInFolder: vi.fn().mockResolvedValue({ ok: true }),
  };
  window.swarmDesktop = bridge as unknown as SwarmDesktopApi;
  const utils = render(<App injectedClient={wrap ? wrap(h) : h.client} />);
  await screen.findByTestId('context-headline');
  return { dir, h, bridge, ...utils };
}

/** 在 App 之外渲染一段含本地链接的消息，走真实 MarkdownContent → 链接点击 → 内置面板路由。 */
const renderLink = (md: string) => render(<div data-testid="msg"><MarkdownContent content={md} /></div>);

beforeEach(() => { localStorage.clear(); });

describe('local file links route to the built-in file panel', () => {
  it('opens in-project links in the panel at the anchored line, without the external editor', async () => {
    const { dir, bridge } = await setup();
    renderLink(`[util](file://${dir}/src/lib/util.ts#L12)`);
    await userEvent.setup().click(screen.getByTestId('markdown-file-link'));
    expect(await screen.findByTestId('files-view')).toBeInTheDocument();
    const hl = await screen.findByTestId('file-preview-line-highlight');
    expect(hl).toHaveAttribute('data-line', '12');
    expect(screen.getByTestId('tree-node-src')).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('tree-node-src/lib/util.ts')).toHaveAttribute('aria-selected', 'true');
    expect(bridge.openFileAt).not.toHaveBeenCalled();
  });

  it('opens links outside the project externally and leaves the panel closed', async () => {
    const { bridge } = await setup();
    renderLink('[hosts](/etc/hosts#L2)');
    await userEvent.setup().click(screen.getByTestId('markdown-file-link'));
    expect(bridge.openFileAt).toHaveBeenCalledWith('/etc/hosts', 2);
    expect(screen.queryByTestId('files-view')).toBeNull();
  });

  it('falls back to the external app when the in-project file cannot be previewed', async () => {
    const { dir, bridge } = await setup();
    renderLink(`[blob](${dir}/blob.bin)`);
    await userEvent.setup().click(screen.getByTestId('markdown-file-link'));
    await waitFor(() => expect(bridge.openFileAt).toHaveBeenCalledWith(`${dir}/blob.bin`, undefined));
  });

  it('does not let a `..` link escape the project into the panel', async () => {
    const { dir, bridge } = await setup();
    renderLink(`[x](${dir}/../outside.txt)`);
    await userEvent.setup().click(screen.getByTestId('markdown-file-link'));
    expect(screen.queryByTestId('files-view')).toBeNull();
    expect(bridge.openFileAt).toHaveBeenCalled();
  });
});

describe('file tree', () => {
  async function openPanel() {
    const ctx = await setup();
    await userEvent.setup().click(screen.getByRole('tab', { name: '文件' }));
    await screen.findByTestId('tree-node-src');
    return ctx;
  }

  it('lazy-loads one directory level at a time with dirs first, and remembers expansion across remounts', async () => {
    const { dir, unmount, h } = await openPanel();
    expect(screen.queryByTestId('tree-node-src/lib')).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByTestId('tree-node-src'));
    await user.click(await screen.findByTestId('tree-node-src/lib'));
    expect(await screen.findByTestId('tree-node-src/lib/util.ts')).toBeInTheDocument();
    const order = screen.getAllByRole('treeitem').map((n) => n.getAttribute('data-testid'));
    expect(order.indexOf('tree-node-src')).toBeLessThan(order.indexOf('tree-node-README.md'));
    expect(JSON.parse(localStorage.getItem(FILE_TREE_STORAGE_KEY)!).projects[0]).toEqual({ dir, expanded: ['src', 'src/lib'] });

    unmount();
    window.swarmDesktop = { openFileAt: vi.fn() } as unknown as SwarmDesktopApi;
    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline');
    await userEvent.setup().click(screen.getByRole('tab', { name: '文件' }));
    expect(await screen.findByTestId('tree-node-src/lib/util.ts')).toBeInTheDocument();
  });

  it('collapse-all and expand-all work, and file click previews content', async () => {
    await openPanel();
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: '展开全部' }));
    expect(await screen.findByTestId('tree-node-docs/a.md')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '折叠全部' }));
    await waitFor(() => expect(screen.queryByTestId('tree-node-docs/a.md')).toBeNull());
    await user.click(screen.getByTestId('tree-node-README.md'));
    expect(await screen.findByTestId('file-preview-markdown')).toHaveTextContent('Title');
  });

  it('persists the dragged pane width', async () => {
    await openPanel();
    const handle = screen.getByTestId('files-resize-handle');
    act(() => {
      handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 280 }));
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 380 }));
      window.dispatchEvent(new MouseEvent('pointerup'));
    });
    await waitFor(() => expect(screen.getByTestId('files-tree-pane')).toHaveStyle({ width: '380px' }));
    expect(JSON.parse(localStorage.getItem(FILE_TREE_STORAGE_KEY)!).width).toBe(380);
  });
});

describe('file context menu', () => {
  it('tree nodes: editor / reveal / copy path act on the absolute path; directories hide the editor item', async () => {
    const { dir, bridge } = await setup();
    await userEvent.setup().click(screen.getByRole('tab', { name: '文件' }));
    const user = userEvent.setup();
    const clip = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: clip }, configurable: true });

    fireEvent.contextMenu(await screen.findByTestId('tree-node-README.md'));
    await user.click(screen.getByTestId('file-menu-open-editor'));
    expect(bridge.openFileAt).toHaveBeenCalledWith(`${dir}/README.md`, undefined);
    expect(screen.queryByTestId('file-context-menu')).toBeNull();

    fireEvent.contextMenu(screen.getByTestId('tree-node-README.md'));
    await user.click(screen.getByTestId('file-menu-reveal'));
    expect(bridge.revealInFolder).toHaveBeenCalledWith(`${dir}/README.md`);

    fireEvent.contextMenu(screen.getByTestId('tree-node-src'));
    expect(screen.queryByTestId('file-menu-open-editor')).toBeNull();
    await user.click(screen.getByTestId('file-menu-copy-path'));
    expect(clip).toHaveBeenCalledWith(`${dir}/src`);
  });

  it('conversation links: right-click offers the same actions with the line number and Esc closes it', async () => {
    const { bridge } = await setup();
    renderLink('[a](/Users/x/a.ts#L7)');
    const user = userEvent.setup();
    fireEvent.contextMenu(screen.getByTestId('markdown-file-link'));
    const menu = screen.getByTestId('file-context-menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(3);
    await user.click(screen.getByTestId('file-menu-open-editor'));
    expect(bridge.openFileAt).toHaveBeenCalledWith('/Users/x/a.ts', 7);
    fireEvent.contextMenu(screen.getByTestId('markdown-file-link'));
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('file-context-menu')).toBeNull());
  });
});

describe('review regressions: stale async results and same-path link', () => {
  it('drops a slow root listing that returns after a refresh', async () => {
    const gate = { current: null as ReturnType<typeof gatedClient> | null };
    await setup((h) => {
      gate.current = gatedClient(h, (m, p, nth) => (m === 'workspace/listDir' && (p as { path: string }).path === '' && nth === 1 ? { replace: { path: '', entries: [{ name: 'STALE', kind: 'file' }], truncated: false } } : null));
      return gate.current.client;
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: '文件' }));
    await waitFor(() => expect(gate.current!.pending()).toBe(1));
    await user.click(screen.getByRole('button', { name: '刷新文件树' }));
    await screen.findByTestId('tree-node-src');
    gate.current!.releaseAll();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId('tree-node-STALE')).toBeNull();
    expect(screen.getByTestId('tree-node-src')).toBeInTheDocument();
  });

  it('a collapse-all during an in-flight expand-all is not undone, in the UI or in storage', async () => {
    const gate = { current: null as ReturnType<typeof gatedClient> | null };
    await setup((h) => {
      gate.current = gatedClient(h, (m, p) => (m === 'workspace/listDir' && (p as { path: string }).path === 'docs' ? {} : null));
      return gate.current.client;
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: '文件' }));
    await screen.findByTestId('tree-node-src');
    await user.click(screen.getByTestId('tree-node-src'));
    await screen.findByTestId('tree-node-src/lib');
    await user.click(screen.getByRole('button', { name: '展开全部' }));
    await waitFor(() => expect(gate.current!.pending()).toBe(1));
    await user.click(screen.getByRole('button', { name: '折叠全部' }));
    gate.current!.releaseAll();
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId('tree-node-src')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('tree-node-src/lib')).toBeNull();
    expect(JSON.parse(localStorage.getItem(FILE_TREE_STORAGE_KEY)!).projects[0].expanded).toEqual([]);
  });

  it('clicking a link to the already-open file switches to source and highlights the line', async () => {
    const { dir } = await setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: '文件' }));
    await user.click(await screen.findByTestId('tree-node-README.md'));
    expect(await screen.findByTestId('file-preview-markdown')).toBeInTheDocument();
    renderLink(`[self](file://${dir}/README.md#L1)`);
    await user.click(screen.getByTestId('markdown-file-link'));
    expect(await screen.findByTestId('file-preview-line-highlight')).toHaveAttribute('data-line', '1');
    expect(screen.queryByTestId('file-preview-markdown')).toBeNull();
  });

  it('an earlier same-file anchor never causes an external fallback when a binary is selected by hand', async () => {
    const { dir, bridge } = await setup();
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: '文件' }));
    await user.click(await screen.findByTestId('tree-node-README.md'));
    await screen.findByTestId('file-preview-markdown');
    renderLink(`[self](file://${dir}/README.md#L1)`);
    await user.click(screen.getByTestId('markdown-file-link'));
    await screen.findByTestId('file-preview-line-highlight');
    await user.click(screen.getByTestId('tree-node-blob.bin'));
    await screen.findByText(/二进制文件/);
    await new Promise((r) => setTimeout(r, 50));
    expect(bridge.openFileAt).not.toHaveBeenCalled();
  });

  it('every link click gets a fresh id: two binary links in a row each fall back externally', async () => {
    const { dir, bridge } = await setup();
    fs.writeFileSync(`${dir}/blob2.bin`, Buffer.from([0, 9]));
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: '文件' }));
    await user.click(await screen.findByTestId('tree-node-README.md'));
    await screen.findByTestId('file-preview-markdown');
    renderLink(`[b1](${dir}/blob.bin) [b2](${dir}/blob2.bin)`);
    const [l1, l2] = screen.getAllByTestId('markdown-file-link');
    await user.click(l1!);
    await waitFor(() => expect(bridge.openFileAt).toHaveBeenCalledWith(`${dir}/blob.bin`, undefined));
    await user.click(screen.getByTestId('tree-node-README.md'));
    await screen.findByTestId('file-preview-markdown');
    await user.click(l2!);
    await waitFor(() => expect(bridge.openFileAt).toHaveBeenCalledWith(`${dir}/blob2.bin`, undefined));
  });

  it('a collapse-all during the automatic restore of remembered folders wins', async () => {
    const dir = makeProject();
    localStorage.setItem(FILE_TREE_STORAGE_KEY, JSON.stringify({ width: 280, projects: [{ dir, expanded: ['src', 'src/lib'] }] }));
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h, { projectDir: dir });
    window.swarmDesktop = { openFileAt: vi.fn() } as unknown as import('../../shared/desktopApi').SwarmDesktopApi;
    const gate = gatedClient(h, (m, p) => (m === 'workspace/listDir' && (p as { path: string }).path === 'src' ? {} : null));
    render(<App injectedClient={gate.client} />);
    await screen.findByTestId('context-headline');
    const user = userEvent.setup();
    await user.click(screen.getByRole('tab', { name: '文件' }));
    await waitFor(() => expect(gate.pending()).toBe(1));
    await user.click(screen.getByRole('button', { name: '折叠全部' }));
    gate.releaseAll();
    await new Promise((r) => setTimeout(r, 80));
    expect(screen.getByTestId('tree-node-src')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('tree-node-src/lib')).toBeNull();
    expect(JSON.parse(localStorage.getItem(FILE_TREE_STORAGE_KEY)!).projects[0].expanded).toEqual([]);
  });
});
