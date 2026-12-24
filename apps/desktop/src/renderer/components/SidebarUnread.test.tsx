import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../App';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { TASK_SEEN_STORAGE_KEY } from '../lib/taskSeen';

afterEach(() => {
  window.localStorage.removeItem(TASK_SEEN_STORAGE_KEY);
  vi.restoreAllMocks();
});

async function mountApp(opts: { preSeededSeen?: { initialized: boolean; seenByTask: Record<string, number> } } = {}) {
  if (opts.preSeededSeen) {
    window.localStorage.setItem(TASK_SEEN_STORAGE_KEY, JSON.stringify(opts.preSeededSeen));
  } else {
    window.localStorage.removeItem(TASK_SEEN_STORAGE_KEY);
  }
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
  const { client, emit } = wrapKernelClient(h.client);
  const view = render(<App injectedClient={client} />);
  await screen.findByTestId(`sidebar-task-${seed.taskUiId}`);
  const summaries = await h.client.call('task/list', {});
  return { h, seed, client, emit, summaries, view };
}

describe('Sidebar unread markers and next-pending jump', () => {
  it('does not mark existing tasks unread on first upgrade, and marks background results unread until window refocuses', async () => {
    const focusSpy = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { seed, emit, summaries } = await mountApp();
    const uiSummary = summaries.find((t) => t.id === seed.taskUiId)!;
    const soloSummary = summaries.find((t) => t.id === seed.taskSoloId)!;

    // First upgrade: nothing lights up as unread.
    expect(screen.queryByTestId(`sidebar-task-unread-${seed.taskUiId}`)).not.toBeInTheDocument();
    expect(screen.queryByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).not.toBeInTheDocument();

    // Window goes to background -> active task produces a new result -> shows unread badge.
    focusSpy.mockReturnValue(false);
    const newerAt = Date.now() + 50_000;
    emit('taskSummary/updated', {
      taskId: seed.taskUiId,
      summary: { ...uiSummary, lastResultAt: newerAt, updatedAt: newerAt },
    });
    const unreadBadge = await screen.findByTestId(`sidebar-task-unread-${seed.taskUiId}`);
    expect(unreadBadge).toHaveTextContent('未看');
    expect(unreadBadge).toHaveAttribute('aria-label', '有未看的新结果');

    // Window returns to foreground -> unread clears automatically on active task.
    focusSpy.mockReturnValue(true);
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(screen.queryByTestId(`sidebar-task-unread-${seed.taskUiId}`)).not.toBeInTheDocument());

    // Inactive task produces a new result while window is focused -> stays unread until clicked.
    emit('taskSummary/updated', {
      taskId: seed.taskSoloId,
      summary: { ...soloSummary, lastResultAt: newerAt + 1000, updatedAt: newerAt + 1000 },
    });
    expect(await screen.findByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).toHaveTextContent('未看');

    fireEvent.click(screen.getByTestId(`sidebar-task-${seed.taskSoloId}`));
    await waitFor(() => expect(screen.queryByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).not.toBeInTheDocument());
  });

  it('prioritizes todo badge over unread, coexists with running/background status dots, and preserves unread across restart', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { seed, emit, summaries, view } = await mountApp({
      preSeededSeen: { initialized: true, seenByTask: {} },
    });
    const soloSummary = summaries.find((t) => t.id === seed.taskSoloId)!;
    const resultAt = Date.now() + 60_000;

    // 1. Running + unread: status dot and unread badge coexist.
    emit('taskSummary/updated', {
      taskId: seed.taskSoloId,
      summary: { ...soloSummary, activityState: 'background', backgroundTaskCount: 1, lastResultAt: resultAt, updatedAt: resultAt },
    });
    expect(await screen.findByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).toBeInTheDocument();
    expect(screen.getByTestId(`sidebar-task-status-${seed.taskSoloId}`)).toHaveAttribute('data-status', 'background');

    // 2. Todo + unread: todo badge takes precedence, unread badge hidden.
    emit('taskSummary/updated', {
      taskId: seed.taskSoloId,
      summary: { ...soloSummary, activityState: 'needs_user', todoCount: 2, lastResultAt: resultAt, updatedAt: resultAt },
    });
    expect(await screen.findByTestId(`sidebar-task-pending-${seed.taskSoloId}`)).toHaveTextContent('2');
    expect(screen.queryByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).not.toBeInTheDocument();

    // 3. Todo cleared -> unread badge reappears and persists across app restart.
    emit('taskSummary/updated', {
      taskId: seed.taskSoloId,
      summary: { ...soloSummary, activityState: 'idle', todoCount: 0, lastResultAt: resultAt, updatedAt: resultAt },
    });
    expect(await screen.findByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).toBeInTheDocument();

    const persisted = window.localStorage.getItem(TASK_SEEN_STORAGE_KEY);
    expect(persisted).toBeTruthy();
    view.unmount();

    // Simulate app restart with same localStorage and a task whose lastResultAt is newer than seen.
    const h2 = createKernelTestHarness();
    const seed2 = await seedStandardWorkspace(h2, { withoutPendingItems: true });
    const { client: c2, emit: emit2 } = wrapKernelClient(h2.client);
    const list2 = await h2.client.call('task/list', {});
    const solo2 = list2.find((t) => t.id === seed2.taskSoloId)!;
    render(<App injectedClient={c2} />);
    await screen.findByTestId(`sidebar-task-${seed2.taskUiId}`);
    emit2('taskSummary/updated', {
      taskId: seed2.taskSoloId,
      summary: { ...solo2, lastResultAt: resultAt, updatedAt: resultAt },
    });
    expect(await screen.findByTestId(`sidebar-task-unread-${seed2.taskSoloId}`)).toHaveTextContent('未看');
  });

  it('jumps to next pending task via Mod+Shift+J (todo before unread, then shows empty notice)', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const { seed, emit, summaries } = await mountApp();
    const soloSummary = summaries.find((t) => t.id === seed.taskSoloId)!;

    // Empty state: pressing Mod+Shift+J shows a brief notice.
    fireEvent.keyDown(window, { key: 'J', metaKey: true, shiftKey: true });
    expect(await screen.findByText('没有待处理或未看的任务')).toBeInTheDocument();

    // Mark solo task unread, then jump to it via Mod+Shift+J.
    const newerAt = Date.now() + 80_000;
    emit('taskSummary/updated', {
      taskId: seed.taskSoloId,
      summary: { ...soloSummary, lastResultAt: newerAt, updatedAt: newerAt },
    });
    expect(await screen.findByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'J', metaKey: true, shiftKey: true });
    await waitFor(() => {
      const btn = screen.getByTestId(`sidebar-task-${seed.taskSoloId}`).querySelector('button[aria-current="page"]');
      expect(btn).toBeTruthy();
    });
    // Viewing it clears unread.
    await waitFor(() => expect(screen.queryByTestId(`sidebar-task-unread-${seed.taskSoloId}`)).not.toBeInTheDocument());
  });
});
