import { boardFeedEvent } from '../../../../../packages/kernel/src/util/turn-message';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EngineSessionId, AbsPath, BoardEvent, BoardSeq, GitWorkspaceStatus, SeatId, Task, TaskId } from '@swarmide/shared';
import { describe, expect, it, vi } from 'vitest';
import { ActiveTaskSlice } from './slices/activeTask';
import { createKernelTestHarness, seedStandardWorkspace, wrapKernelClient } from '../test/kernelTestHarness';
import { SelectTaskButtons, renderWithSwarm } from '../test/componentTestHelpers';
import { Sidebar } from '../components/Sidebar';
import { DiffView } from '../components/DiffView';
import { App } from '../App';
import { JUMP_MAX_PAGES, SwarmStore, TASK_LIST_COALESCE_MS } from './SwarmStore';

it('confirms running archives, offers undo and restores from the archive list', async () => {
  const h = createKernelTestHarness();
  await seedStandardWorkspace(h, { withoutPendingItems: true });
  const user = userEvent.setup();
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const { client, calls } = wrapKernelClient(h.client);
  try {
    renderWithSwarm(client, <Sidebar />);
    const archive = await screen.findByLabelText('归档任务 打开预览，我要调UI');
    await user.click(archive);
    expect(confirm).toHaveBeenCalledOnce();
    expect(calls.some((c) => c.method === 'task/archive')).toBe(false);
    await user.click(archive);
    await user.click(await screen.findByText('撤销'));
    await user.click(await screen.findByLabelText('归档任务 打开预览，我要调UI'));
    await screen.findByText('撤销');
    await user.click(screen.getByText('已归档'));
    await user.click(await screen.findByText('打开预览，我要调UI'));
    await screen.findByText('已归档，恢复后可发送');
    await user.click(screen.getByLabelText('恢复 打开预览，我要调UI'));
    await screen.findByLabelText('归档任务 打开预览，我要调UI');
    expect(calls.filter((c) => c.method === 'task/unarchive')).toHaveLength(2);
  } finally {
    confirm.mockRestore();
  }
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type Override = Parameters<typeof wrapKernelClient>[1];

async function setup(
  opts: {
    withoutPendingItems?: boolean;
    override?: (method: string, params: unknown, fallback: () => Promise<unknown>) => Promise<unknown> | undefined;
  } = {},
) {
  const h = createKernelTestHarness();
  const seed = await seedStandardWorkspace(h, { withoutPendingItems: opts.withoutPendingItems ?? true });
  const override: Override = (method, params, fallback) =>
    (opts.override?.(method, params, fallback as () => Promise<unknown>) ?? fallback()) as never;
  const wrapped = wrapKernelClient(h.client, override);
  const store = new SwarmStore({ injectedClient: wrapped.client, batchMode: 'sync' });
  store.start();
  await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
  await waitFor(() => expect(store.getState().loading).toBe(false));
  return { h, seed, store, ...wrapped };
}

const callsOf = (calls: { method: string; params: unknown }[], method: string, from = 0) =>
  calls.slice(from).filter((c) => c.method === method);

describe('SwarmStore sync storm & race guards', () => {
  it('uses one startup snapshot and no full refresh for approvals, renames, seat changes or dismissal', async () => {
    const { store, seed, h, calls, emit } = await setup({ withoutPendingItems: false });
    try {
      expect(callsOf(calls, 'task/get')).toHaveLength(1);
      const seat = store.getState().snapshot!.seats.find((s) => s.id === seed.ideaId)!;
      for (let i = 0; i < 10; i++) emit('seat/updated', { seat });
      const before = calls.length;
      await store.actions.respondApproval(seed.regularApprovalId, 'deny');
      await store.actions.renameTask(seed.taskUiId, '改名后');
      await store.actions.renameSeat(seed.ideaId, '新成员名');
      await store.actions.dismissSeat(seed.ideaId, false);
      const live = store.getState().snapshot!;
      const fresh = await h.client.call('task/get', { taskId: seed.taskUiId });
      for (const key of ['activeTurns', 'seatPlans', 'queue']) expect(live).not.toHaveProperty(key);
      expect(live.task.title).toBe('改名后');
      expect(live.seats.find((s) => s.id === seed.ideaId)).toMatchObject({ handle: '新成员名', lifecycle: 'dismissed' });
      expect(live.attention).toEqual(fresh.attention);
      expect(live.assignments).toEqual(fresh.assignments);
      expect(live.seatSessionHints).toEqual(fresh.seatSessionHints);
      expect(callsOf(calls, 'composer/mentionCandidates')).toHaveLength(0);
      for (const method of ['task/get', 'task/list', 'board/page']) expect(callsOf(calls, method, before)).toHaveLength(0);
    } finally {
      store.dispose();
    }
  });

  it('retries transient background failures and preserves known approvals with a warning on persistent failure', async () => {
    let failures = 0;
    const { store, seed, calls } = await setup({
      withoutPendingItems: false,
      override: (method) => (method === 'attention/batch' && failures > 0 ? (failures--, Promise.reject(new Error('offline'))) : undefined),
    });
    try {
      await store.actions.selectTask(seed.taskSoloId);
      const before = calls.length;
      failures = 1;
      await store.actions.refreshTaskList();
      await waitFor(() => expect(callsOf(calls, 'attention/batch', before)).toHaveLength(2));
      const known = store.getState().allPendingApprovals;
      expect(known.length).toBeGreaterThan(0);
      expect(store.getState().notices.some((n) => n.message.includes('待办未能同步'))).toBe(false);
      failures = 10;
      await store.actions.refreshTaskList();
      await waitFor(() => expect(store.getState().notices.some((n) => n.message.includes('待办未能同步'))).toBe(true));
      expect(store.getState().allPendingApprovals).toEqual(known);
      expect(callsOf(calls, 'attention/batch', before)).toHaveLength(4);
    } finally {
      store.dispose();
    }
  });

  it('isolates one unavailable task and stops splitting if both halves fail', async () => {
    let mode = 'initial';
    const seen: string[] = [];
    const { store, calls } = await setup({
      override: (method, params, fallback) => {
        if (mode === 'initial') return;
        if (method === 'task/list')
          return fallback().then((value) => {
            const [first] = value as Task[];
            return [first, ...Array.from({ length: 5 }, (_, i) => ({ ...first, id: 'tsk_bg' + i, todoCount: 1 }))];
          });
        if (method === 'attention/batch') {
          const { taskIds } = params as { taskIds: string[] };
          if (mode === 'offline' || taskIds.includes('tsk_bg0')) return Promise.reject(new Error('unavailable'));
          seen.push(...taskIds);
          return Promise.resolve({
            tasks: taskIds.map((taskId) => ({ taskId, seats: [], attention: [], integrationHead: null })),
            asOfEventSeq: 0,
          });
        }
      },
    });
    try {
      mode = 'one';
      await store.actions.refreshTaskList();
      await waitFor(() => expect(seen.sort()).toEqual(['tsk_bg1', 'tsk_bg2', 'tsk_bg3', 'tsk_bg4']));
      const before = calls.length;
      mode = 'offline';
      await store.actions.refreshTaskList();
      await waitFor(() => expect(callsOf(calls, 'attention/batch', before)).toHaveLength(3));
    } finally {
      store.dispose();
    }
  });

  it('releases a failed selection, retries the same task and drops an empty reconnect’s stale state', async () => {
    let fail = false,
      empty = false;
    const { store, seed, emit } = await setup({
      override: (method) =>
        method === 'board/page' && fail
          ? Promise.reject(new Error('timeout'))
          : empty && method === 'task/list'
            ? Promise.resolve([])
            : undefined,
    });
    try {
      fail = true;
      await store.actions.selectTask(seed.taskSoloId);
      expect(store.getState()).toMatchObject({ switchingTask: false, snapshot: null });
      expect(store.getState().notices.some((n) => n.message.includes('timeout'))).toBe(true);
      fail = false;
      await store.actions.selectTask(seed.taskSoloId);
      expect(store.getState().snapshot?.task.id).toBe(seed.taskSoloId);
      emit('engine/event', {
        taskId: seed.taskUiId,
        seatId: seed.leadId,
        event: { type: 'turn_started', sessionId: 'session-test' as EngineSessionId, backend: 'codex', turnId: null, at: 1000 },
      });
      expect(store.getState().liveStreamsByTask[seed.taskUiId]).toBeDefined();
      empty = true;
      await store.actions.retryConnection();
      expect(store.getState()).toMatchObject({ activeTaskId: null, snapshot: null, tasks: [], liveStreamsByTask: {}, boardEvents: [] });
    } finally {
      store.dispose();
    }
  });

  it('coalesces draft roster changes and ignores runtime churn and other workspaces', async () => {
    const { store, seed, calls, emit } = await setup();
    try {
      const seat = store.getState().snapshot!.seats.find((s) => s.id === seed.ideaId)!;
      store.actions.startDraftTask(seed.projectDir);
      const start = calls.length;
      const method = 'composer/workspaceMentionCandidates';
      emit('seat/updated', { seat });
      emit('seat/updated', { seat: { ...seat, handle: '新版' } });
      await sleep(0);
      for (let i = 0; i < 10; i++) emit('seat/updated', { seat: { ...seat, handle: '新版', runtime: i % 2 ? 'idle' : 'running' } });
      await sleep(0);
      expect(callsOf(calls, method, start)).toHaveLength(1);
      store.actions.startDraftTask('/tmp/different-workspace');
      const next = calls.length;
      emit('seat/updated', { seat });
      await sleep(0);
      expect(callsOf(calls, method, next)).toHaveLength(0);
    } finally {
      store.dispose();
    }
  });

  it('buffers only the loading task while updating the other tasks normally', async () => {
    const hold = deferred<void>();
    let delayed = false;
    const { store, seed, emit } = await setup({
      override: (method, _params, fallback) => (method === 'board/page' && delayed ? hold.promise.then(fallback) : undefined),
    });
    const buffer = vi.spyOn(ActiveTaskSlice.prototype, 'buffer');
    try {
      delayed = true;
      const load = store.actions.refreshActiveSnapshot();
      emit('queue/updated', { taskId: seed.taskSoloId, queue: [] });
      emit('queue/updated', { taskId: seed.taskUiId, queue: [] });
      expect(buffer).toHaveBeenCalledTimes(1);
      expect(buffer.mock.calls[0]?.[0]).toMatchObject({ taskId: seed.taskUiId });
      hold.resolve();
      await load;
    } finally {
      hold.resolve();
      buffer.mockRestore();
      store.dispose();
    }
  });

  it('batches background attention without loading task history and rejects stale responses', async () => {
    const hold = deferred<void>();
    const { store, seed, emit, calls } = await setup({
      withoutPendingItems: false,
      override: (method, _params, fallback) =>
        method === 'attention/batch'
          ? fallback().then(async (value) => {
              await hold.promise;
              return value;
            })
          : undefined,
    });
    try {
      await store.actions.selectTask(seed.taskSoloId);
      const before = calls.length;
      await store.actions.refreshTaskList();
      expect(callsOf(calls, 'attention/batch', before)).toHaveLength(1);
      expect(callsOf(calls, 'task/get', before)).toHaveLength(0);
      emit('attention/updated', { taskId: seed.taskUiId, items: [] }, 99999);
      hold.resolve();
      await sleep(0);
      expect(store.getState().allPendingApprovals.filter((a) => a.taskId === seed.taskUiId)).toEqual([]);
    } finally {
      hold.resolve();
      store.dispose();
    }
  });

  it('does not trigger full task/list polling on bursts of task/updated events; updates in place via taskSummary/updated', async () => {
    const { store, calls, emit, seed } = await setup();
    await sleep(TASK_LIST_COALESCE_MS + 50);
    const before = calls.length;
    const task = store.getState().snapshot!.task;
    for (let i = 0; i < 12; i++) emit('task/updated', { task: { ...task, updatedAt: task.updatedAt + i } });
    await sleep(TASK_LIST_COALESCE_MS + 50);
    expect(callsOf(calls, 'task/list', before)).toHaveLength(0);
    const solo = store.getState().tasks.find((t) => t.id === seed.taskSoloId)!;
    emit('taskSummary/updated', { taskId: seed.taskSoloId, summary: { ...solo, title: '增量更新标题', updatedAt: task.updatedAt + 999 } });
    expect(callsOf(calls, 'task/list', before)).toHaveLength(0);
    expect(store.getState().tasks[0]?.id).toBe(seed.taskSoloId);
    expect(store.getState().tasks[0]?.title).toBe('增量更新标题');
    store.dispose();
  });

  it('explicit refreshTaskList while one is in flight resolves only with a response requested after the call', async () => {
    let hold: Deferred<void> | null = null;
    let renamed = false;
    const { store, h, seed, calls } = await setup({
      override: (method, _p, fallback) => {
        if (method !== 'task/list' || !hold) return undefined;
        const gate = hold;
        hold = null;
        // The held request snapshots the list *before* the rename.
        return fallback().then(async (list) => {
          await gate.promise;
          return list;
        });
      },
    });
    const gate = deferred<void>();
    hold = gate;
    const first = store.actions.refreshTaskList();
    await waitFor(() => expect(hold).toBeNull());
    await h.client.call('task/rename', { taskId: seed.taskSoloId, title: '新标题' });
    renamed = true;
    const before = callsOf(calls, 'task/list').length;
    let secondDone = false;
    const second = store.actions.refreshTaskList().then(() => {
      secondDone = true;
    });
    // Single flight: no second request until the first lands.
    expect(callsOf(calls, 'task/list')).toHaveLength(before);
    gate.resolve();
    await first;
    await second;
    expect(renamed && secondDone).toBe(true);
    expect(callsOf(calls, 'task/list').length).toBe(before + 1);
    expect(store.getState().tasks.find((t) => t.id === seed.taskSoloId)?.title).toBe('新标题');
    store.dispose();
  });

  it('drops a late task bundle for A after a fast A -> B -> A switch', async () => {
    let holdNext: Deferred<void> | null = null;
    const { store, seed } = await setup({
      override: (method, params, fallback) => {
        if (method !== 'task/get' || !holdNext || (params as { taskId: TaskId }).taskId !== 'task-ui-polish') return undefined;
        const gate = holdNext;
        holdNext = null;
        return fallback().then(async (snap) => {
          await gate.promise;
          const s = snap as { task: Task };
          return { ...s, task: { ...s.task, title: 'STALE-A' } };
        });
      },
    });
    const gate = deferred<void>();
    holdNext = gate;
    const staleLoad = store.actions.refreshActiveSnapshot();
    await waitFor(() => expect(holdNext).toBeNull());
    await store.actions.selectTask(seed.taskSoloId);
    expect(store.getState().snapshot?.task.id).toBe(seed.taskSoloId);
    await store.actions.selectTask(seed.taskUiId);
    expect(store.getState().snapshot?.task.title).toBe('打开预览，我要调UI');
    gate.resolve();
    await staleLoad;
    expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId);
    expect(store.getState().snapshot?.task.title).toBe('打开预览，我要调UI');
    expect(store.getState().switchingTask).toBe(false);
    store.dispose();
  });

  it('board/appended handoff triggers zero task/get calls, and stale assignment/updated cannot overwrite a newer bundle', async () => {
    const { store, seed, emit, calls } = await setup();
    const baseline = store.getState().snapshot!.assignments ?? [];
    expect(baseline.length).toBeGreaterThan(0);
    const before = calls.length;
    const ev = {
      seq: 9001 as BoardSeq,
      taskId: seed.taskUiId,
      kind: 'handoff',
      from: { kind: 'seat', seatId: seed.backendId as SeatId },
      to: [],
      body: 'handoff',
      payload: null,
      createdAt: Date.now(),
    } as unknown as BoardEvent;
    emit('board/appended', { event: ev });
    await sleep(20);
    expect(callsOf(calls, 'task/get', before)).toHaveLength(0);

    // Out-of-order older assignment/updated eventSeq is ignored.
    emit('assignment/updated', { taskId: seed.taskUiId, assignment: baseline[0]! }, 950);
    emit('assignment/updated', { taskId: seed.taskUiId, assignment: { ...baseline[0]!, title: '过期标题' } }, 900);
    expect(store.getState().snapshot!.assignments).toEqual(baseline);
    store.dispose();
  });

  it('hydrateBackgroundApprovals does not re-fetch task/get for the active, already-loaded task', async () => {
    const { store, calls, seed } = await setup({ withoutPendingItems: false });
    expect(store.getState().tasks.find((t) => t.id === seed.taskUiId)?.todoCount).toBeGreaterThan(0);
    await sleep(TASK_LIST_COALESCE_MS + 50);
    const before = calls.length;
    await store.actions.refreshTaskList();
    await sleep(20);
    expect(callsOf(calls, 'task/get', before).filter((c) => (c.params as { taskId: TaskId }).taskId === seed.taskUiId)).toHaveLength(0);
    expect(store.getState().allPendingApprovals.some((a) => a.taskId === seed.taskUiId)).toBe(true);
    store.dispose();
  });
});

describe('jumpToSeq beyond the latest 200-event window', () => {
  function seedLongHistory(h: ReturnType<typeof createKernelTestHarness>, taskId: TaskId, n: number): BoardSeq[] {
    const seqs: BoardSeq[] = [];
    const t0 = Date.now() - 1000_000;
    h.store.tx(() => {
      for (let i = 0; i < n; i++) {
        seqs.push(
          h.store.board.appendEvent({ taskId, kind: 'user_message', from: { kind: 'user' }, body: `历史消息 ${i}`, createdAt: t0 + i }).seq,
        );
      }
    });
    return seqs;
  }

  it('pages older board events until the target seq is loaded, then highlights it', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    const seqs = seedLongHistory(h0, seed.taskSoloId, 450);
    const { client, calls } = wrapKernelClient(h0.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    const target = seqs[5]!;
    const before = calls.length;
    await store.actions.jumpToSeq(seed.taskSoloId, target, 'chat');
    const state = store.getState();
    expect(state.activeTaskId).toBe(seed.taskSoloId);
    expect(state.centerTab).toBe('chat');
    expect(state.boardEvents.some((e) => e.seq === target)).toBe(true);
    expect(state.highlightedSeq).toBe(target);
    // Contiguous window: everything from the target to the head is present.
    const loaded = new Set(state.boardEvents.map((e) => e.seq));
    expect(seqs.slice(5).every((s) => loaded.has(s))).toBe(true);
    const pageCalls = callsOf(calls, 'board/page', before).filter((c) => (c.params as { beforeSeq?: number }).beforeSeq !== undefined);
    expect(pageCalls.length).toBeGreaterThanOrEqual(2);
    store.dispose();
  });

  it('pages at most JUMP_MAX_PAGES strictly-decreasing pages, then reports a visible miss without highlighting', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    // Target needs 51 older pages: the cap (50) is hit first.
    const seqs = seedLongHistory(h0, seed.taskSoloId, 200 + JUMP_MAX_PAGES * 200 + 1);
    const { client, calls } = wrapKernelClient(h0.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    await store.actions.selectTask(seed.taskSoloId);
    const before = calls.length;
    await store.actions.jumpToSeq(seed.taskSoloId, seqs[0]!, 'chat');
    const cursors = callsOf(calls, 'board/page', before).map((c) => (c.params as { beforeSeq?: number }).beforeSeq!);
    expect(cursors).toHaveLength(JUMP_MAX_PAGES);
    expect(cursors.every((cur, k) => cur !== undefined && (k === 0 || cur < cursors[k - 1]!))).toBe(true);
    expect(store.getState().highlightedSeq).toBeNull();
    expect(store.getState().notices.some((n) => n.level === 'warn' && n.message.includes(`#${seqs[0]}`))).toBe(true);
    store.dispose();
  }, 60_000);

  it('stops after one request when the backend returns a non-decreasing page (bad cursor)', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    const seqs = seedLongHistory(h0, seed.taskSoloId, 260);
    const { client, calls } = wrapKernelClient(h0.client, ((
      method: string,
      params: { beforeSeq?: number; taskId: TaskId },
      fallback: () => Promise<unknown>,
    ) => {
      if (method === 'board/page' && params.beforeSeq !== undefined) {
        return Promise.resolve([
          {
            seq: params.beforeSeq + 5,
            taskId: params.taskId,
            kind: 'user_message',
            from: { kind: 'user' },
            to: [],
            body: 'x',
            payload: null,
            createdAt: 1,
          },
        ]);
      }
      return fallback();
    }) as never);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    await store.actions.selectTask(seed.taskSoloId);
    const before = calls.length;
    await store.actions.jumpToSeq(seed.taskSoloId, seqs[0]!, 'chat');
    expect(callsOf(calls, 'board/page', before)).toHaveLength(1);
    expect(store.getState().highlightedSeq).toBeNull();
    store.dispose();
  });

  it('pages from the contiguous window floor even when an old out-of-window event was pushed via board/updated', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    const seqs = seedLongHistory(h0, seed.taskSoloId, 450);
    const { client, calls, emit } = wrapKernelClient(h0.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    await store.actions.selectTask(seed.taskSoloId);
    const floor = Math.min(...store.getState().boardEvents.map((e) => e.seq));
    // Kernel re-publishes a very old event (e.g. an old gate whose countdown was paused).
    const [old] = await h0.client.call('board/page', { taskId: seed.taskSoloId, beforeSeq: (seqs[2]! + 1) as BoardSeq, limit: 1 });
    emit('board/updated', { event: { ...old!, body: `${old!.body}（已更新）` } });
    expect(store.getState().boardEvents.some((e) => e.seq === seqs[2])).toBe(true);
    const before = calls.length;
    const target = seqs[100]!;
    await store.actions.jumpToSeq(seed.taskSoloId, target, 'chat');
    const cursors = callsOf(calls, 'board/page', before).map((c) => (c.params as { beforeSeq?: number }).beforeSeq);
    expect(cursors[0]).toBe(floor);
    expect(store.getState().boardEvents.some((e) => e.seq === target)).toBe(true);
    expect(store.getState().highlightedSeq).toBe(target);
    // The live updated copy wins over the paged copy.
    expect(store.getState().boardEvents.find((e) => e.seq === seqs[2])?.body).toContain('（已更新）');
    store.dispose();
  });

  it('a revisit (A -> B -> A) does not reuse the previous visit floor, even if a live append lands before the latest page', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    const seqs = seedLongHistory(h0, seed.taskSoloId, 423);
    let holdLatest: Deferred<void> | null = null;
    const { client, calls, emit } = wrapKernelClient(h0.client, ((
      method: string,
      params: { beforeSeq?: number },
      fallback: () => Promise<unknown>,
    ) => {
      if (method === 'board/page' && params.beforeSeq === undefined && holdLatest) {
        const gate = holdLatest;
        holdLatest = null;
        return fallback().then(async (page) => {
          await gate.promise;
          return page;
        });
      }
      return fallback();
    }) as never);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    // First visit: page the full history in (floor reaches 0).
    await store.actions.jumpToSeq(seed.taskSoloId, seqs[0]!, 'chat');
    expect(store.getState().highlightedSeq).toBe(seqs[0]);
    await store.actions.selectTask(seed.taskUiId);
    const gate = deferred<void>();
    holdLatest = gate;
    const revisit = store.actions.selectTask(seed.taskSoloId);
    await waitFor(() => expect(holdLatest).toBeNull());
    const live = h0.store.board.appendEvent({
      taskId: seed.taskSoloId,
      kind: 'user_message',
      from: { kind: 'user' },
      body: '新消息',
      createdAt: Date.now(),
    });
    emit('board/appended', { event: boardFeedEvent(live) });
    gate.resolve();
    await revisit;
    expect(store.getState().boardEvents.some((e) => e.seq === seqs[100])).toBe(false);
    const before = calls.length;
    await store.actions.jumpToSeq(seed.taskSoloId, seqs[100]!, 'chat');
    expect(callsOf(calls, 'board/page', before).length).toBeGreaterThan(0);
    expect(store.getState().boardEvents.some((e) => e.seq === seqs[100])).toBe(true);
    expect(store.getState().highlightedSeq).toBe(seqs[100]);
    store.dispose();
  });

  it('an ordinary task switch (A -> B -> A) invalidates an in-flight jump and its paged result', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    const seqs = seedLongHistory(h0, seed.taskSoloId, 450);
    let hold: Deferred<void> | null = null;
    const { client } = wrapKernelClient(h0.client, ((method: string, params: { beforeSeq?: number }, fallback: () => Promise<unknown>) => {
      if (method === 'board/page' && params.beforeSeq !== undefined && hold) {
        const gate = hold;
        hold = null;
        return fallback().then(async (page) => {
          await gate.promise;
          return page;
        });
      }
      return fallback();
    }) as never);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    await store.actions.selectTask(seed.taskSoloId);
    const gate = deferred<void>();
    hold = gate;
    const jump = store.actions.jumpToSeq(seed.taskSoloId, seqs[100]!, 'chat');
    await waitFor(() => expect(hold).toBeNull());
    await store.actions.selectTask(seed.taskUiId);
    await store.actions.selectTask(seed.taskSoloId);
    gate.resolve();
    await jump;
    expect(store.getState().boardEvents.some((e) => e.seq === seqs[100])).toBe(false);
    expect(store.getState().highlightedSeq).toBeNull();
    store.dispose();
  });

  it('delayed scroll/clear effects are bound to their jump: switching task drops them; a re-jump to the same seq keeps its highlight', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    const { client } = wrapKernelClient(h0.client);
    const store = new SwarmStore({ injectedClient: client, batchMode: 'sync' });
    store.start();
    await waitFor(() => expect(store.getState().snapshot?.task.id).toBe(seed.taskUiId));
    const target = store.getState().boardEvents[0]!.seq;
    const decoy = document.createElement('div');
    decoy.id = `board-seq-${target}`;
    let scrolled = 0;
    decoy.scrollIntoView = () => {
      scrolled++;
    };
    document.body.appendChild(decoy);
    try {
      await store.actions.jumpToSeq(seed.taskUiId, target, 'chat');
      expect(store.getState().highlightedSeq).toBe(target);
      await store.actions.selectTask(seed.taskSoloId); // within 80ms
      expect(store.getState().highlightedSeq).toBeNull();
      await sleep(120);
      expect(scrolled).toBe(0);

      await store.actions.selectTask(seed.taskUiId);
      await store.actions.jumpToSeq(seed.taskUiId, target, 'chat');
      await sleep(1000);
      await store.actions.jumpToSeq(seed.taskUiId, target, 'chat');
      await sleep(1000); // first jump's 1.8s clear fires here and must not clear the second highlight
      expect(store.getState().highlightedSeq).toBe(target);
      await sleep(900);
      expect(store.getState().highlightedSeq).toBeNull();
    } finally {
      decoy.remove();
      store.dispose();
    }
  });

  it('SearchModal hit older than the latest 200 events scrolls to and highlights the row (App level)', async () => {
    const h0 = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h0, { withoutPendingItems: true });
    const seqs = seedLongHistory(h0, seed.taskSoloId, 423);
    const target = seqs[3]!;
    const { client } = wrapKernelClient(h0.client, (async (m: string, _p: unknown, fb: () => Promise<unknown>) =>
      m === 'search/query'
        ? [{ taskId: seed.taskSoloId, title: '快速排查构建缓存问题', seq: target, snippet: '历史消息 3' }]
        : fb()) as never);
    const user = userEvent.setup();
    render(<App injectedClient={client} />);
    await screen.findByTestId('timeline-activity-mode-switcher');
    await user.click(screen.getByRole('button', { name: /搜索/ }));
    await user.type(await screen.findByPlaceholderText(/搜索任务标题/), '历史消息');
    await user.click(await screen.findByRole('option'));
    await waitFor(() => expect(document.getElementById(`board-seq-${target}`)).not.toBeNull(), { timeout: 4000 });
    const row = document.getElementById(`board-seq-${target}`)!;
    expect(row).toHaveTextContent('历史消息 3');
    await waitFor(() => expect(row.className).toContain('seq-highlight'));
  });
});

describe('DiffView git/status request epoch', () => {
  const status = (paths: string[]): GitWorkspaceStatus => ({
    isGitRepo: true,
    branch: 'main',
    headSha: 'abc',
    totalFiles: paths.length,
    rawDiffStat: '',
    files: paths.map((path) => ({ path, status: 'modified', staged: false, additions: 1, deletions: 0, unifiedDiff: null })),
  });

  it('discards a slow git/status response for the previous task after switching to another project', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const otherDir = '/tmp/swarm-other-project' as AbsPath;
    const pending = new Map<string, Deferred<GitWorkspaceStatus>>();
    const { client } = wrapKernelClient(h.client, ((
      method: string,
      params: { projectDir?: string; taskId?: TaskId },
      fallback: () => Promise<unknown>,
    ) => {
      if (method === 'git/status') {
        const d = deferred<GitWorkspaceStatus>();
        pending.set(params.projectDir!, d);
        return d.promise;
      }
      if (method === 'task/get' && params.taskId === seed.taskSoloId) {
        return fallback().then((snap) => {
          const s = snap as { task: Task };
          return { ...s, task: { ...s.task, projectDir: otherDir } };
        });
      }
      return fallback();
    }) as never);
    renderWithSwarm(
      client,
      <>
        <SelectTaskButtons />
        <DiffView />
      </>,
    );
    await screen.findByTestId('delivery-item-workspace', undefined, { timeout: 4000 });
    const workspaceCount = () => screen.getByTestId('workspace-file-count').dataset.count;
    await waitFor(() => expect(pending.has(seed.projectDir)).toBe(true));
    const slowA = pending.get(seed.projectDir)!;

    await user.click(await screen.findByTestId(`select-task-${seed.taskSoloId}`));
    await waitFor(() => expect(pending.has(otherDir)).toBe(true));
    pending.get(otherDir)!.resolve(status(['b.ts']));
    await waitFor(() => expect(workspaceCount()).toBe('1'));

    slowA.resolve(status(['stale-1.ts', 'stale-2.ts', 'stale-3.ts']));
    await sleep(30);
    expect(workspaceCount()).toBe('1');
    expect(screen.getByRole('button', { name: /刷新变更/ })).toBeEnabled();
  });

  it('a revert finishing after switching to another project does not refresh or overwrite the new project status', async () => {
    const user = userEvent.setup();
    const h = createKernelTestHarness();
    const seed = await seedStandardWorkspace(h, { withoutPendingItems: true });
    const otherDir = '/tmp/swarm-other-project' as AbsPath;
    const statusCalls: string[] = [];
    const revert = deferred<{ ok: true }>();
    const { client, calls } = wrapKernelClient(h.client, ((
      method: string,
      params: { projectDir?: string; taskId?: TaskId },
      fallback: () => Promise<unknown>,
    ) => {
      if (method === 'git/status') {
        statusCalls.push(params.projectDir!);
        return Promise.resolve(status(params.projectDir === otherDir ? ['b-only.ts'] : ['a-1.ts', 'a-2.ts']));
      }
      if (method === 'git/revert') return revert.promise;
      if (method === 'delivery/list') return Promise.resolve([]);
      if (method === 'task/get' && params.taskId === seed.taskSoloId) {
        return fallback().then((snap) => {
          const s = snap as { task: Task };
          return { ...s, task: { ...s.task, projectDir: otherDir } };
        });
      }
      return fallback();
    }) as never);
    renderWithSwarm(
      client,
      <>
        <SelectTaskButtons />
        <DiffView />
      </>,
    );
    const workspaceCount = () => screen.getByTestId('workspace-file-count').dataset.count;
    await waitFor(() => expect(workspaceCount()).toBe('2'), { timeout: 4000 });
    await user.click(screen.getByTestId('delivery-item-workspace'));
    const revertBtn = await screen.findByTestId('git-revert-file-btn');
    await user.click(revertBtn);
    await user.click(await screen.findByTestId('git-revert-file-btn'));
    await waitFor(() => expect(callsOf(calls, 'git/revert')).toHaveLength(1));

    await user.click(await screen.findByTestId(`select-task-${seed.taskSoloId}`));
    await waitFor(() => expect(workspaceCount()).toBe('1'));
    const statusCountBefore = statusCalls.length;
    revert.resolve({ ok: true });
    await sleep(50);
    expect(statusCalls.slice(statusCountBefore)).toEqual([]);
    expect(workspaceCount()).toBe('1');
  });
});
