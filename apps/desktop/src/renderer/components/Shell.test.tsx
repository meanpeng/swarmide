import { useReadingPosition } from '../lib/useReadingPosition';
import { it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { ModelPicker } from './ModelPicker';
import { ImageViewer } from './ImageViewer';
import { ChatFind } from './timeline/ChatFind';
import { SwarmProvider, useSwarmSelector } from '../store/SwarmContext';
import { closeImageViewer, openImageViewer } from '../lib/imageViewer';
import { terminalDrawer } from '../lib/terminalDrawer';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  closeImageViewer();
  terminalDrawer.set(false);
});
async function start(many = false) {
  const h = createKernelTestHarness();
  const { taskUiId, leadId } = await seedStandardWorkspace(h, { withoutPendingItems: true });
  h.store.tasks.updateSeat(taskUiId, leadId, { runtime: 'running' });
  if (many)
    for (let i = 0; i < 320; i++)
      h.store.board.appendEvent({
        taskId: taskUiId,
        kind: 'user_message',
        from: { kind: 'user' },
        body: i < 2 ? 'old-match-' + i : 'recent-' + i,
        createdAt: Date.now() + i,
      });
  const { client, calls } = wrapKernelClient(h.client, async (m, _, fb) => {
    if (m === 'permissionSettings/set' || m === 'session/interrupt') throw new Error('测试失败');
    return fb();
  });
  render(<App injectedClient={client} />);
  await screen.findByTestId('context-headline');
  return calls;
}
const mod = (key: string) => fireEvent.keyDown(window, { key, metaKey: true });

it('reports task activity and keeps selectable errors across settings and members', async () => {
  const openLogs = vi.fn(async () => '无法打开日志');
  const reportActivity = vi.fn(async () => undefined);
  vi.stubGlobal('swarmDesktop', { openLogs, reportActivity });
  await start();
  expect(reportActivity).toHaveBeenCalledWith(1, expect.any(Number));
  mod(',');
  fireEvent.click(await screen.findByTestId('settings-nav-diagnostics'));
  fireEvent.click(screen.getByText('打开日志文件夹'));
  expect(await screen.findByText('无法打开日志')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '成员' }));
  expect(screen.getByText('无法打开日志').closest('.select-text')).toBeTruthy();
});
it('counts a task with only background commands as active and updates every surface from pushes alone', async () => {
  const reportActivity = vi.fn(async () => undefined);
  vi.stubGlobal('swarmDesktop', { reportActivity });
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
  const { client, emit, calls } = wrapKernelClient(h.client);
  render(<App injectedClient={client} />);
  await screen.findByTestId('context-headline');
  const summary = (await h.client.call('task/list', {})).find((t) => t.id === seed.taskUiId)!;
  const { activity } = await h.client.call('task/get', { taskId: seed.taskUiId });
  const loads = () => calls.filter((c) => c.method === 'task/get' || c.method === 'task/list').length;
  const before = loads();
  const dot = () => screen.getByTestId(`sidebar-task-status-${seed.taskUiId}`);
  const push = (count: number) => {
    const state = count ? 'background' : 'idle';
    const background = count ? { [seed.reviewerId]: count } : {};
    emit('taskSummary/updated', {
      taskId: seed.taskUiId,
      summary: { ...summary, anyRunning: false, failedSeatCount: 0, todoCount: 0, activityState: state, backgroundTaskCount: count },
    });
    emit('activity/updated', {
      taskId: seed.taskUiId,
      activity: { ...activity, state, waitingFor: [], background, leadStopReason: 'end_turn' },
    });
  };

  push(2);
  expect(dot()).toHaveAttribute('aria-label', '后台运行 2 项');
  expect(dot()).toHaveAttribute('data-status', 'background');
  expect(screen.getByTestId(`seat-status-${seed.reviewerId}`)).toHaveTextContent('后台运行 2 项');
  expect(screen.getByTestId(`team-status-${seed.reviewerId}`)).toHaveTextContent('后台运行 2 项');
  await waitFor(() => expect(reportActivity).toHaveBeenLastCalledWith(1, expect.any(Number)));

  push(0);
  expect(screen.getByTestId(`seat-status-${seed.reviewerId}`)).toHaveTextContent('空闲');
  expect(screen.queryByTestId(`team-status-${seed.reviewerId}`)).not.toBeInTheDocument();
  expect(screen.getByTestId('task-activity-line')).toHaveTextContent('本轮已完成，等你回复');
  await waitFor(() => expect(reportActivity).toHaveBeenLastCalledWith(0, expect.any(Number)));
  expect(loads()).toBe(before);
});
it('never saves an API key or blurs concurrency while composing', async () => {
  const calls = await start();
  mod(',');
  fireEvent.click(await screen.findByTestId('settings-nav-permissions'));
  const input = await screen.findByTestId('ai-api-key-input');
  fireEvent.change(input, { target: { value: 'test-input' } });
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) fireEvent.keyDown(input, { key: 'Enter', ...ime });
  expect(calls.some((c) => c.method === 'permissionSettings/set')).toBe(false);
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(calls.some((c) => c.method === 'permissionSettings/set')).toBe(true);
  fireEvent.click(screen.getByTestId('settings-nav-concurrency'));
  const limit = await screen.findByTestId('concurrency-global-input');
  await waitFor(() => expect(limit).toBeEnabled());
  limit.focus();
  for (const ime of [{ isComposing: true }, { keyCode: 229 }]) fireEvent.keyDown(limit, { key: 'Enter', ...ime });
  expect(limit).toHaveFocus();
  fireEvent.keyDown(limit, { key: 'Enter' });
  expect(limit).not.toHaveFocus();
});
it('remembers a reading offset on returning from settings', async () => {
  await start();
  const el = screen.getByTestId('timeline-scroll-container');
  Object.defineProperties(el, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } });
  el.scrollTop = 345;
  mod(',');
  await screen.findByTestId('settings-nav-diagnostics');
  mod('1');
  expect((await screen.findByTestId('timeline-scroll-container')).scrollTop).toBe(345);
});
it('searches past the first page, cycles and closes without interrupting', async () => {
  const calls = await start(true);
  mod('f');
  const input = await screen.findByLabelText('查找当前对话');
  fireEvent.change(input, { target: { value: 'old-match' } });
  await screen.findByText('0 / 2');
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(screen.getByText('0 / 2')).toBeInTheDocument();
  fireEvent.keyDown(input, { key: 'Enter' });
  await screen.findByText('1 / 2');
  await screen.findByText('old-match-0');
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true });
  expect(screen.getByText('2 / 2')).toBeInTheDocument();
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByLabelText('查找当前对话')).toBeNull();
  expect(calls.some((c) => c.method === 'session/interrupt')).toBe(false);
});
it('respects terminal, overlays, typing, seat-mention, IME and repeats before stopping the active seat', async () => {
  const calls = await start();
  const el = document.createElement('textarea');
  document.body.append(el);
  el.className = 'xterm';
  expect(fireEvent.keyDown(el, { key: 'f', metaKey: true })).toBe(true);
  fireEvent.keyDown(el, { key: 'Escape' });
  el.className = '';
  fireEvent.keyDown(el, { key: 'Escape' });
  el.role = 'menu';
  window.addEventListener('keydown', () => el.remove(), { once: true, capture: true });
  fireEvent.keyDown(window, { key: 'Escape' });
  el.remove();
  // Composer editor with only an empty seat-mention node must not stop the turn on Escape
  const composerEditor = document.createElement('div');
  composerEditor.setAttribute('contenteditable', 'true');
  composerEditor.setAttribute('data-testid', 'composer-editor');
  const mention = document.createElement('span');
  mention.setAttribute('data-type', 'seat-mention');
  composerEditor.append(mention);
  document.body.append(composerEditor);
  fireEvent.keyDown(composerEditor, { key: 'Escape' });
  composerEditor.remove();
  for (const guard of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) fireEvent.keyDown(window, { key: 'Escape', ...guard });
  expect(calls.some((c) => c.method === 'session/interrupt')).toBe(false);
  fireEvent.keyDown(window, { key: 'Escape' });
  expect(calls.filter((c) => c.method === 'session/interrupt')).toHaveLength(1);
  await screen.findByText(/正在停止/);
});
it('cycles tasks in both directions and toggles the terminal with Control', async () => {
  await start();
  const tab = (shiftKey: boolean) => fireEvent.keyDown(window, { key: 'Tab', ctrlKey: true, shiftKey });
  tab(false);
  await screen.findByText('帮我看看为什么构建缓存没命中');
  tab(true);
  await screen.findByText('帮我一起打磨卡片动效与并发状态同步');
  fireEvent.keyDown(window, { key: String.fromCharCode(96), ctrlKey: true });
  expect(terminalDrawer.get()).toBe(true);
});
it('closes model picker on keyboard selection and ignores composing Enter', () => {
  const onChange = vi.fn(),
    onOpenChange = vi.fn();
  render(
    <ModelPicker
      open
      value={{ backend: 'codex', modelId: 'a', effort: 'medium' }}
      modelLists={[
        {
          backend: 'codex',
          error: null,
          fetchedAt: 1,
          models: ['a', 'b'].map((modelId) => ({ modelId, label: modelId, isDefault: true, efforts: ['medium'] })),
        },
      ]}
      onChange={onChange}
      onOpenChange={onOpenChange}
    />,
  );
  fireEvent.keyDown(screen.getByTitle('a'), { key: 'ArrowDown' });
  const row = screen.getByTitle('b');
  expect(row).toHaveFocus();
  fireEvent.keyDown(row, { key: 'Enter', keyCode: 229 });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.keyDown(row, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ modelId: 'b' }));
  expect(onOpenChange).toHaveBeenCalledWith(false);
});
it('copies or saves the viewed image, clears feedback on switch, and surfaces failures', async () => {
  const png1 = 'data:image/png;base64,YQ==';
  const png2 = 'data:image/png;base64,Yg==';
  openImageViewer({
    images: [
      { name: 'picture-1', src: png1 },
      { name: 'picture-2', src: png2 },
    ],
    index: 0,
  });
  render(<ImageViewer />);
  fireEvent.click(screen.getByText('复制图片'));
  await screen.findByText('无法复制图片');
  fireEvent.click(screen.getByText('另存为'));
  await screen.findByText('无法保存图片');
  const imageAction = vi.fn(async () => true);
  vi.stubGlobal('swarmDesktop', { imageAction });
  const img1 = screen.getByAltText('picture-1');
  Object.defineProperties(img1, { naturalWidth: { value: 1 }, naturalHeight: { value: 1 } });
  fireEvent.click(screen.getByText('复制图片'));
  await screen.findByText('已复制');
  fireEvent.click(screen.getByText('另存为'));
  await screen.findByText('已保存');
  expect(imageAction.mock.calls).toEqual([
    ['copy', png1],
    ['save', png1],
  ]);
  // Switching to next image clears feedback
  fireEvent.click(screen.getByRole('button', { name: '下一张' }));
  await screen.findByAltText('picture-2');
  expect(screen.queryByText('已保存')).toBeNull();
  const img2 = screen.getByAltText('picture-2');
  Object.defineProperties(img2, { naturalWidth: { value: 1 }, naturalHeight: { value: 1 } });
  fireEvent.click(screen.getByText('复制图片'));
  await screen.findByText('已复制');
  // Switching back to previous image also clears feedback
  fireEvent.click(screen.getByRole('button', { name: '上一张' }));
  await screen.findByAltText('picture-1');
  expect(screen.queryByText('已复制')).toBeNull();
  // Updating image in-place with the same key (same index + src) still clears feedback
  const img1Again = screen.getByAltText('picture-1');
  Object.defineProperties(img1Again, { naturalWidth: { value: 1 }, naturalHeight: { value: 1 } });
  fireEvent.click(screen.getByText('复制图片'));
  await screen.findByText('已复制');
  openImageViewer({ images: [{ name: 'picture-1-renamed', src: png1 }], index: 0 });
  await screen.findByAltText('picture-1-renamed');
  expect(screen.queryByText('已复制')).toBeNull();
});

it('filters live boardEvents by taskId in ChatFind to avoid cross-task transient leaks', async () => {
  const h = createKernelTestHarness();
  const { taskUiId, taskSoloId } = await seedStandardWorkspace(h, { withoutPendingItems: true });
  h.store.board.appendEvent({
    taskId: taskUiId,
    kind: 'user_message',
    from: { kind: 'user' },
    body: 'unique-ui-task-needle',
    createdAt: Date.now(),
  });
  function LiveProbe() {
    const hasNeedle = useSwarmSelector((s) => s.boardEvents.some((ev) => ev.body === 'unique-ui-task-needle'));
    return <span data-testid="live-loaded">{String(hasNeedle)}</span>;
  }
  render(
    <SwarmProvider injectedClient={h.client}>
      <LiveProbe />
      <ChatFind taskId={taskSoloId} request={1} close={vi.fn()} />
    </SwarmProvider>,
  );
  await waitFor(() => expect(screen.getByTestId('live-loaded')).toHaveTextContent('true'));
  const input = await screen.findByLabelText('查找当前对话');
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('0 / 0'));
  fireEvent.change(input, { target: { value: 'unique-ui-task-needle' } });
  expect(screen.getByRole('status').textContent).toBe('0 / 0');
});

it('restores a virtual row after prepends, respects jumps and forgets a bottom position', () => {
  const el = document.createElement('div');
  const row = document.createElement('div');
  row.dataset.virtualKey = 'anchor';
  row.getBoundingClientRect = () => new DOMRect(0, -25, 300, 100);
  el.append(row);
  Object.defineProperties(el, { clientHeight: { value: 400 }, scrollHeight: { value: 2000 } });
  el.scrollTop = 500;
  const scroll = { current: el },
    stop = vi.fn(),
    seek = vi.fn();
  const mount = (id: string, jump: number | null = null) =>
    renderHook(() => useReadingPosition(id, scroll, ['new', 'anchor'], jump, stop, true, seek));
  mount('first').unmount();
  mount('other').unmount();
  mount('first', 123).unmount();
  expect(seek).not.toHaveBeenCalled();
  const restored = mount('first');
  expect(seek).toHaveBeenCalledExactlyOnceWith(1, 'start');
  el.scrollTop = 1600;
  restored.unmount();
  mount('first').unmount();
  expect(stop).toHaveBeenCalledTimes(1);
});
