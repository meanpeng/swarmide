import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App';
import { createKernelTestHarness, createTempDir, seedStandardWorkspace } from '../test/kernelTestHarness';
import { CodeDiffViewer } from './CodeDiffViewer';
import { BlockLocalImagesContext } from './MarkdownImage';
import { MarkdownContent } from './MarkdownContent';
import { fetchAllBoardEvents, taskToMarkdown, type BoardPageFn } from '../lib/exportTask';
import { filterFiles } from './FilesView';
import { fuzzyScore, rankItems, type PaletteItem } from './CommandPalette';
import { __resetKeybindingCache, getBindings, setBinding } from '../lib/useKeybindings';

beforeEach(() => {
  localStorage.clear();
  __resetKeybindingCache();
});

describe('command palette ranking', () => {
  const mk = (title: string, group: PaletteItem['group'] = '命令'): PaletteItem => ({ key: title, group, title, run: () => {} });
  it('prefers substring matches, supports subsequences, drops non-matches', () => {
    expect(fuzzyScore('导出', '导出当前任务为 Markdown')).toBeGreaterThan(fuzzyScore('导出', '当前任务导出'));
    expect(fuzzyScore('xdc', '新建 diff')).toBe(-1);
    expect(fuzzyScore('ndf', 'new diff')).toBeGreaterThan(0);
    const ranked = rankItems([mk('打开设置'), mk('新建任务'), mk('切换到 Diff')], '任务');
    expect(ranked.map((r) => r.title)).toEqual(['新建任务']);
  });
});

describe('files filter', () => {
  it('filters by path case-insensitively and caps results', () => {
    const files = ['src/A.ts', 'src/b.ts', 'README.md'].map((p) => ({ path: p, absPath: `/x/${p}` as never }));
    expect(filterFiles(files, 'SRC').map((f) => f.path)).toEqual(['src/A.ts', 'src/b.ts']);
    expect(filterFiles(files, '', 2)).toHaveLength(2);
  });
});

describe('diff line comments', () => {
  const diff = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new line\n';
  it('opens a box on the new-side line and submits comment with line text', async () => {
    const onLineComment = vi.fn().mockResolvedValue(undefined);
    render(<CodeDiffViewer filePath="a.ts" unifiedDiff={diff} onLineComment={onLineComment} />);
    expect(screen.queryByTestId('diff-comment-btn-3')).toBeNull();
    fireEvent.click(screen.getByTestId('diff-comment-btn-2'));
    const box = await screen.findByLabelText('第 2 行评论');
    const user = userEvent.setup();
    await user.type(box, '请改名');
    await user.click(screen.getByTestId('diff-comment-send'));
    await waitFor(() => expect(onLineComment).toHaveBeenCalledWith({ line: 2, lineText: 'new line', comment: '请改名' }));
    await waitFor(() => expect(screen.queryByTestId('diff-comment-box-2')).toBeNull());
  });
  it('keeps the box open and shows the error when sending fails', async () => {
    const onLineComment = vi.fn().mockRejectedValue(new Error('成员离线'));
    render(<CodeDiffViewer filePath="a.ts" unifiedDiff={diff} onLineComment={onLineComment} />);
    fireEvent.click(screen.getByTestId('diff-comment-btn-1'));
    await userEvent.setup().type(await screen.findByLabelText('第 1 行评论'), 'x');
    await userEvent.setup().click(screen.getByTestId('diff-comment-send'));
    expect(await screen.findByRole('alert')).toHaveTextContent('成员离线');
    expect(screen.getByTestId('diff-comment-box-1')).toBeInTheDocument();
  });
  it('renders no comment affordance without a handler', () => {
    render(<CodeDiffViewer filePath="a.ts" unifiedDiff={diff} />);
    expect(screen.queryByTestId('diff-comment-btn-2')).toBeNull();
  });
});

describe('App-level shortcuts, palette and file preview', () => {
  it('opens the palette via the default shortcut, honors a custom rebind, and lists tasks/members', async () => {
    const h = createKernelTestHarness();
    await seedStandardWorkspace(h);
    render(<App injectedClient={h.client} />);
    await screen.findByTestId('context-headline');
    fireEvent.keyDown(window, { key: 'p', metaKey: true, shiftKey: true });
    const input = await screen.findByPlaceholderText('输入命令、任务名或成员名…');
    expect(input).toBeInTheDocument();
    expect(screen.getByText('新建任务')).toBeInTheDocument();
    expect(screen.getByText('导出当前任务为 Markdown')).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByPlaceholderText('输入命令、任务名或成员名…')).toBeNull());

    setBinding('palette.open', 'Mod+J');
    expect(getBindings()['palette.open']).toBe('Mod+J');
    fireEvent.keyDown(window, { key: 'p', metaKey: true, shiftKey: true });
    expect(screen.queryByPlaceholderText('输入命令、任务名或成员名…')).toBeNull();
    fireEvent.keyDown(window, { key: 'j', ctrlKey: true });
    expect(await screen.findByPlaceholderText('输入命令、任务名或成员名…')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('tutti.keybindings.v1')!)).toEqual({ 'palette.open': 'Mod+J' });
  });

  it('previews a project file through workspace/readFile and refuses traversal', async () => {
    const h = createKernelTestHarness();
    const dir = createTempDir();
    const fs = await import('node:fs');
    fs.writeFileSync(`${dir}/README.md`, '# 标题\n\n正文');
    await expect(h.client.call('workspace/readFile', { projectDir: dir, path: '../etc/passwd' })).rejects.toThrow(/非法路径/);
    const ok = await h.client.call('workspace/readFile', { projectDir: dir, path: 'README.md' });
    expect(ok).toMatchObject({ kind: 'text', content: '# 标题\n\n正文' });
  });
});

describe('review regressions', () => {
  it('exports every board event across real board/page pages (>200 events)', async () => {
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h);
    const taskId = (await h.client.call('task/list', {}))[0]!.id;
    const boardPage: BoardPageFn = (p) => h.client.call('board/page', p);
    const before = (await fetchAllBoardEvents(boardPage, taskId)).length;
    for (let i = 0; i < 450; i++)
      h.store.board.appendEvent({ taskId, kind: 'user_message', from: { kind: 'user' }, body: `bulk-${i}`, createdAt: Date.now() + i });
    const page = await h.client.call('board/page', { taskId, limit: 500 });
    expect(page.length).toBeLessThanOrEqual(200); // 内核页容量上限，导出不得依赖更大页
    const all = await fetchAllBoardEvents(boardPage, taskId);
    expect(all.length).toBe(before + 450);
    const snapshot = await h.client.call('task/get', { taskId });
    const md = taskToMarkdown(snapshot.task, snapshot.seats, all);
    expect(md).toContain('bulk-0\n');
    expect(md).toContain('bulk-449\n');
    expect(all[0]!.seq).toBe(Math.min(...all.map((e) => e.seq)));
    void seed;
  });

  it('does not load local absolute-path images inside project file preview', () => {
    const md = '![x](/etc/hosts.png)\n\n![y](file:///Users/someone/secret.png)';
    const read = vi.fn().mockResolvedValue('data:image/png;base64,AAAA');
    (window as unknown as { swarmDesktop: unknown }).swarmDesktop = { readImageDataUrl: read };
    render(
      <BlockLocalImagesContext.Provider value>
        <MarkdownContent content={md} />
      </BlockLocalImagesContext.Provider>,
    );
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryAllByTestId('markdown-image')).toHaveLength(0);
    expect(screen.getAllByTestId('markdown-image-failed').length).toBeGreaterThan(0);
    delete (window as unknown as { swarmDesktop?: unknown }).swarmDesktop;
  });

  it('drops an open comment draft when the file changes so it cannot be sent against another file', async () => {
    const diffA = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n ctx\n+A line\n';
    const diffB = 'diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -1,2 +1,2 @@\n ctx\n+B line\n';
    const onLineComment = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<CodeDiffViewer filePath="a.ts" unifiedDiff={diffA} onLineComment={onLineComment} />);
    fireEvent.click(screen.getByTestId('diff-comment-btn-2'));
    await userEvent.setup().type(await screen.findByLabelText('第 2 行评论'), '草稿');
    rerender(<CodeDiffViewer filePath="b.ts" unifiedDiff={diffB} onLineComment={onLineComment} />);
    expect(screen.queryByTestId('diff-comment-box-2')).toBeNull();
    expect(screen.queryByTestId('diff-comment-send')).toBeNull();
    expect(onLineComment).not.toHaveBeenCalled();
  });
});
