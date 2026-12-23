import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import type { CommandParams, CommandResult, TaskId, BoardSeq } from '@swarmide/shared';
import { bootStandardApp, createDeferred } from '../../test/componentTestHelpers';
import { createTempDir, createTempGitRepo } from '../../test/kernelTestHarness';
import { App } from '../../App';
import { DraftBook } from './drafts';
import * as opener from '../../lib/localFileOpener';

beforeEach(() => localStorage.clear());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const input = () => screen.getByTestId('composer-editor');
const send = () => screen.getByTestId('composer-send-btn');
const paste = (text = '', files: File[] = [], html = '') =>
  fireEvent.paste(input(), { clipboardData: { files, getData: (type: string) => (type === 'text/plain' ? text : html) } });
const image = () => new File(['x'], 'clip.png', { type: 'image/png' });
const desktop = () => vi.stubGlobal('swarmDesktop', { getPathForFile: (file: File) => '/tmp/' + file.name });
const other = '快速排查构建缓存问题';
const first = '打开预览，我要调UI';

it('sends typed markdown and plain clipboard text verbatim with mention offsets, undo and redo', async () => {
  const { user, calls } = await bootStandardApp({ withoutPendingItems: true });
  await waitFor(() => expect(input()).toHaveFocus());
  const typed = 'run `npm test` and **bold** ok';
  await user.keyboard(typed);
  vi.stubGlobal('swarmDesktop', { getPathForFile: () => '' });
  const text = '\nline1\n\n\n    indented\n- [link](https://example.org)\nA\tB\n<i> 😀 ';
  paste(text, [image()], '<a href="https://other">other</a>');
  expect(screen.queryByTestId('attachment-strip')).toBeNull();
  await user.keyboard('{Control>}z{/Control}');
  expect(input()).not.toHaveTextContent('indented');
  await user.keyboard('{Control>}y{/Control}');
  expect(input()).toHaveTextContent('indented');
  await user.keyboard('@');
  await user.click(await screen.findByRole('option', { name: /后端大师/ }));
  await user.click(send());
  const args = calls.find((c) => c.method === 'composer/send')?.params as CommandParams<'composer/send'>;
  expect(args.text).toBe(typed + text + '@后端大师 ');
  expect(args.mentions).toMatchObject([{ start: (typed + text).length, end: (typed + text).length + 5 }]);
  expect(input()).toHaveFocus();
});
it('keeps links, lists and tabs for HTML-only clipboard content', async () => {
  const { user, calls } = await bootStandardApp({ withoutPendingItems: true });
  paste('', [], '<ul><li><a href="https://example.org">link</a></li></ul><table><tr><td>A</td><td>B</td></tr></table>');
  await user.click(send());
  expect(calls.find((c) => c.method === 'composer/send')?.params).toMatchObject({ text: '- link (https://example.org)\nA\tB' });
});
it('attaches Finder files without filename text, handles timeline drops and resets feedback', async () => {
  const { user, calls } = await bootStandardApp({ withoutPendingItems: true });
  desktop();
  const open = vi.spyOn(opener, 'openLocalFile').mockImplementation(() => {});
  paste('photo.png', [new File(['y'], 'photo.png', { type: 'image/png' })]);
  expect(await screen.findByText('photo.png')).toBeVisible();
  await user.click(screen.getByRole('button', { name: '移除 photo.png' }));
  paste('report.pdf', [new File(['x'], 'report.pdf')]);
  await user.click(await screen.findByText('report.pdf'));
  expect(open).toHaveBeenCalledWith('/tmp/report.pdf');
  const panel = screen.getByRole('tabpanel');
  const dataTransfer = { files: [new File(['x'], 'data.zip')], types: ['Files'] };
  fireEvent.dragOver(panel, { dataTransfer });
  expect(screen.getByText(/松开即可/)).toBeVisible();
  fireEvent.dragEnd(window);
  expect(screen.queryByText(/松开即可/)).toBeNull();
  fireEvent.dragOver(panel, { dataTransfer });
  fireEvent.drop(panel, { dataTransfer });
  expect(screen.queryByText(/松开即可/)).toBeNull();
  await user.click(send());
  expect(calls.find((c) => c.method === 'composer/send')?.params).toMatchObject({
    text: '',
    attachments: [{ path: '/tmp/report.pdf' }, { path: '/tmp/data.zip' }],
  });
  await waitFor(() => expect(screen.queryByTestId('composer-send-btn')).toBeNull());
  await user.click(await screen.findByText('data.zip'));
  expect(open).toHaveBeenCalledWith('/tmp/data.zip');
});
it('reports missing paths, oversized and failed screenshots and saves a normal screenshot', async () => {
  await bootStandardApp({ withoutPendingItems: true });
  const save = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: 'clip', kind: 'image', name: 'shot.png', path: '/tmp/shot.png' });
  vi.stubGlobal('swarmDesktop', { saveClipboardImage: save });
  paste('', [new File(['x'], 'doc.pdf')]);
  expect(await screen.findByText(/请拖入或选择/)).toBeVisible();
  const big = image();
  Object.defineProperty(big, 'size', { value: 21 * 1024 * 1024 });
  paste('', [big]);
  expect(await screen.findByText(/超过 20 MB/)).toBeVisible();
  paste('', [image()]);
  expect(await screen.findByText(/保存图片失败/)).toBeVisible();
  paste('', [image()]);
  expect(await screen.findByText('shot.png')).toBeVisible();
});
it('isolates tasks, preserves mentions and attachments on restart, keeps the new task separate', async () => {
  const { user, unmount, client } = await bootStandardApp({ withoutPendingItems: true });
  desktop();
  await user.keyboard('@');
  await user.click(await screen.findByRole('option', { name: /后端大师/ }));
  paste('原文');
  paste('', [new File(['x'], 'draft.txt')]);
  await user.click(screen.getByText(other));
  await waitFor(() => expect(input()).toHaveFocus());
  expect(input()).not.toHaveTextContent('原文');
  expect(screen.queryByText('draft.txt')).toBeNull();
  paste('任务二');
  await user.click(screen.getByRole('tab', { name: 'Diff' }));
  await user.click(screen.getByRole('tab', { name: '对话' }));
  expect(input()).toHaveTextContent('任务二');
  await user.click(screen.getByTestId('new-task-btn'));
  await waitFor(() => expect(input()).toHaveFocus());
  expect(input()).not.toHaveTextContent('任务二');
  paste('新任务草稿');
  await user.click(screen.getAllByText(first)[0]!);
  expect(input().querySelector('[data-type=seat-mention]')).toHaveTextContent('后端大师');
  unmount();
  vi.unstubAllGlobals();
  render(<App injectedClient={client} />);
  await screen.findByRole('heading', { name: first });
  expect(input()).toHaveTextContent('原文');
  expect(input().querySelector('[data-type=seat-mention]')).toHaveTextContent('后端大师');
  expect(screen.getByText('draft.txt')).toBeVisible();
  await user.click(screen.getByTestId('new-task-btn'));
  expect(input()).toHaveTextContent('新任务草稿');
});
it('moves the new draft into the created task on unconfirmed delivery', async () => {
  const { user } = await bootStandardApp({
    projectDir: createTempDir('draft-task-'),
    withoutPendingItems: true,
    overrideCall: async (m, _p, fb) => {
      if (m === 'composer/send') throw Error('timeout');
      return fb();
    },
  });
  await user.click(screen.getByTestId('new-task-btn'));
  paste('未确认');
  await user.click(send());
  expect(await screen.findByTestId('send-error-banner')).toHaveTextContent('timeout');
  expect(input()).toHaveTextContent('未确认');
  await user.click(screen.getByTestId('new-task-btn'));
  expect(input()).not.toHaveTextContent('未确认');
});
it('late success clears only its original unedited task', async () => {
  const pending = createDeferred<CommandResult<'composer/send'>>();
  const { user } = await bootStandardApp({
    withoutPendingItems: true,
    overrideCall: async (m, _p, fb) => (m === 'composer/send' ? ((await pending.promise) as CommandResult<typeof m>) : fb()),
  });
  paste('任务一');
  await user.click(send());
  await user.click(screen.getByText(other));
  paste('任务二');
  await act(async () => pending.resolve({ ok: true, seq: 99 as BoardSeq, route: { mode: 'lead', mentions: [] } }));
  expect(input().textContent).toBe('任务二');
  await user.click(screen.getAllByText(first)[0]!);
  expect(input().textContent).toBe('');
});
it('evicts the least recently edited noncurrent task and tolerates storage errors', () => {
  const id = (n: number) => String(n) as TaskId;
  const book = new DraftBook(() => id(0));
  const write = (n: number) => book.write(id(n), { text: String(n), mentions: [], attachments: [] });
  for (let i = 0; i < 100; i++) write(i);
  write(1);
  write(100);
  const fresh = new DraftBook(() => null);
  expect([0, 1, 2, 100].map((n) => fresh.get(id(n)).text)).toEqual(['0', '1', '', '100']);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw Error();
  });
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw Error();
  });
  write(102);
  expect(book.get(id(102)).text).toBe('102');
  expect(book.get(id(103)).text).toBe('');
});
it('reloads file suggestions each time # opens', async () => {
  const repo = createTempGitRepo({ 'old.txt': 'x' });
  const { user, calls } = await bootStandardApp({ withoutPendingItems: true, projectDir: repo.repoDir });
  await user.keyboard('#');
  await waitFor(() => expect(screen.getByTestId('file-picker-popup')).toHaveTextContent('old.txt'));
  await user.keyboard('{Escape}{Backspace}');
  repo.writeFile('new.txt', 'x');
  await user.keyboard('#');
  await waitFor(() => expect(screen.getByTestId('file-picker-popup')).toHaveTextContent('new.txt'));
  expect(calls.filter((c) => c.method === 'workspace/files').map((c) => c.params)).toMatchObject([{ limit: 20000 }, { limit: 20000 }]);
});
it('browses only user messages, gives popups arrow priority and stops on edits', async () => {
  const { user } = await bootStandardApp({ withoutPendingItems: true });
  await user.keyboard('{ArrowUp}');
  expect(input()).toHaveTextContent('帮我一起打磨');
  await user.keyboard('{ArrowDown}');
  expect(input().textContent).toBe('');
  await user.keyboard('@{ArrowUp}');
  expect(input().textContent).toBe('@');
  await user.keyboard('{Escape}{Backspace}{ArrowUp}x{ArrowDown}');
  expect(input()).toHaveTextContent('同步x');
});
it('restores the active draft after settings and ignores IME confirmation', async () => {
  const { user, calls } = await bootStandardApp({ withoutPendingItems: true });
  paste('设置之前');
  await user.click(screen.getByRole('button', { name: '设置' }));
  expect(screen.queryByTestId('composer-editor')).toBeNull();
  await user.click(screen.getByText(first));
  await waitFor(() => expect(input()).toHaveFocus());
  expect(input()).toHaveTextContent('设置之前');
  fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
  fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 });
  expect(calls.some((c) => c.method === 'composer/send')).toBe(false);
});

it('prefers disk files regardless of clipboard labels and recognizes CRLF filename lists', async () => {
  await bootStandardApp({ withoutPendingItems: true });
  const images = [image(), new File(['y'], 'img.png', { type: 'image/png' })];
  paste('clip.png\r\nimg.png', images);
  expect(await screen.findByText(/保存图片失败/)).toBeVisible();
  desktop();
  paste('Finder metadata', images);
  expect(await screen.findByText('img.png')).toBeVisible();
  expect(input().textContent).toBe('');
});
it('saves oversized UTF-8 pastes and allows a one-shot plain paste', async () => {
  await bootStandardApp({ withoutPendingItems: true });
  const saveClipboardText = vi.fn().mockResolvedValue({ id: 'txt', kind: 'file', name: 'large.txt', path: '/tmp/large.txt' });
  vi.stubGlobal('swarmDesktop', { saveClipboardText });
  const text = '中'.repeat(11000);
  paste(text);
  expect(await screen.findByText('large.txt')).toBeVisible();
  expect(input().textContent).toBe('');
  fireEvent.keyDown(input(), { key: 'v', shiftKey: true, metaKey: true });
  paste(text);
  expect(input().textContent).toBe(text);
  saveClipboardText.mockRejectedValueOnce(Error('空间不足'));
  paste(text);
  expect(await screen.findByText(/保存文本失败：空间不足/)).toBeVisible();
});
it('only sends on Mod+Enter when configured', async () => {
  localStorage.setItem('swarmide.sendKey', 'mod');
  const { calls } = await bootStandardApp({ withoutPendingItems: true });
  paste('正文');
  fireEvent.keyDown(input(), { key: 'Enter' });
  expect(calls.some((c) => c.method === 'composer/send')).toBe(false);
  fireEvent.keyDown(input(), { key: 'Enter', metaKey: true });
  await waitFor(() => expect(calls.some((c) => c.method === 'composer/send')).toBe(true));
});
it('appends without overwriting or shifting existing mentions across tasks', () => {
  const id = 'task' as TaskId;
  const book = new DraftBook(() => id);
  const d = { text: '@甲', mentions: [{ start: 0, end: 2, seatId: 'one' as import('@swarmide/shared').SeatId, handle: '甲' }] };
  book.append(id, d);
  book.append(id, { text: '😀' });
  book.append(id, d);
  expect(book.get(id)).toMatchObject({
    text: '@甲\n\n😀\n\n@甲',
    mentions: [
      { start: 0, end: 2 },
      { start: 8, end: 10 },
    ],
  });
  expect(book.get(null).text).toBe('');
});
it('quotes selected agent text into the live draft without sending', async () => {
  const { user, calls } = await bootStandardApp({ withoutPendingItems: true });
  paste('已有');
  const el = document.querySelector('[data-reply]')!;
  const range = document.createRange();
  range.selectNodeContents(el);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const text = selection.toString();
  expect(text).not.toBe('');
  fireEvent(document, new Event('selectionchange'));
  await user.click(screen.getByRole('button', { name: '引用' }));
  expect(input().textContent).toContain('已有> ' + text.split('\n')[0]);
  expect(calls.some((c) => c.method === 'composer/send')).toBe(false);
});
