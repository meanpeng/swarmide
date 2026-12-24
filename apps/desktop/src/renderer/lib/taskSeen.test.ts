import { describe, expect, it } from 'vitest';
import type { AbsPath, TaskId, TaskSummary } from '@swarmide/shared';
import {
  TASK_SEEN_STORAGE_KEY,
  isTaskUnread,
  loadTaskSeen,
  markTaskSeen,
  pickNextPendingTask,
  pruneTaskSeen,
  reconcileTaskSeenWithList,
  saveTaskSeen,
  type StorageLike,
} from './taskSeen';
import { SyncContext } from '../store/sync/context';
import { TaskSeenSlice } from '../store/slices/taskSeen';

const T1 = 'task-1' as TaskId;
const T2 = 'task-2' as TaskId;
const T3 = 'task-3' as TaskId;
const T4 = 'task-4' as TaskId;

function makeMemoryStorage(): StorageLike & { raw: () => string | null } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    raw: () => map.get(TASK_SEEN_STORAGE_KEY) ?? null,
  };
}

const task = (id: TaskId, overrides: Partial<TaskSummary> = {}): TaskSummary => ({
  id,
  title: id,
  status: 'active',
  projectDir: '/tmp/repo' as AbsPath,
  memberHandles: [],
  avatarSlots: {},
  anyRunning: false,
  todoCount: 0,
  failedSeatCount: 0,
  activityState: 'idle',
  backgroundTaskCount: 0,
  lastResultAt: null,
  updatedAt: 1000,
  ...overrides,
});

describe('taskSeen pure helpers', () => {
  it('marks all existing tasks as seen on first upgrade so none light up at once', () => {
    const storage = makeMemoryStorage();
    const initial = loadTaskSeen(storage);
    expect(initial.initialized).toBe(false);

    const existing = [task(T1, { lastResultAt: 100 }), task(T2, { lastResultAt: 200 }), task(T3, { lastResultAt: null })];
    const { record, changed } = reconcileTaskSeenWithList(initial, existing);
    expect(changed).toBe(true);
    expect(record.initialized).toBe(true);
    expect(isTaskUnread(existing[0]!, record.seenByTask)).toBe(false);
    expect(isTaskUnread(existing[1]!, record.seenByTask)).toBe(false);
    expect(isTaskUnread(existing[2]!, record.seenByTask)).toBe(false);

    // Subsequent new result on T2 marks it unread, and survives reload.
    saveTaskSeen(record, storage);
    const reloaded = loadTaskSeen(storage);
    expect(isTaskUnread(task(T2, { lastResultAt: 300 }), reloaded.seenByTask)).toBe(true);
    expect(isTaskUnread(task(T1, { lastResultAt: 100 }), reloaded.seenByTask)).toBe(false);
  });

  it('prunes archived or deleted tasks on full list reconciliation and incremental removal', () => {
    const rec = { initialized: true, seenByTask: { [T1]: 100, [T2]: 200, [T3]: 300 } };
    const afterPrune = pruneTaskSeen(rec, T2);
    expect(afterPrune.changed).toBe(true);
    expect(afterPrune.record.seenByTask).toEqual({ [T1]: 100, [T3]: 300 });

    const afterList = reconcileTaskSeenWithList(afterPrune.record, [task(T1, { lastResultAt: 100 })]);
    expect(afterList.changed).toBe(true);
    expect(afterList.record.seenByTask).toEqual({ [T1]: 100 });
  });

  it('advances seen timestamp monotonically', () => {
    const base = { initialized: true, seenByTask: { [T1]: 200 } };
    expect(markTaskSeen(base, T1, 150).changed).toBe(false);
    expect(markTaskSeen(base, T1, 200).changed).toBe(false);
    const updated = markTaskSeen(base, T1, 350);
    expect(updated.changed).toBe(true);
    expect(updated.record.seenByTask[T1]).toBe(350);
  });

  it('picks next pending task prioritizing todoCount > 0 before unread, wrapping forward from activeTaskId', () => {
    const list = [
      task(T1, { lastResultAt: 500 }), // unread
      task(T2, { todoCount: 1, lastResultAt: 500 }), // todo
      task(T3, { lastResultAt: 500 }), // unread
      task(T4, { todoCount: 2, lastResultAt: 500 }), // todo
    ];
    const seen = {};

    // From T1 -> first todo after T1 is T2
    expect(pickNextPendingTask(list, T1, seen)?.id).toBe(T2);
    // From T2 -> next todo after T2 is T4
    expect(pickNextPendingTask(list, T2, seen)?.id).toBe(T4);
    // From T4 -> wraps around to T2 (todo beats unread T1/T3)
    expect(pickNextPendingTask(list, T4, seen)?.id).toBe(T2);

    // When no todos exist, cycles through unread tasks wrapping forward
    const unreadOnly = [task(T1, { lastResultAt: 500 }), task(T2, { lastResultAt: 100 }), task(T3, { lastResultAt: 500 })];
    const seenT2 = { [T2]: 100 };
    expect(pickNextPendingTask(unreadOnly, T1, seenT2)?.id).toBe(T3);
    expect(pickNextPendingTask(unreadOnly, T3, seenT2)?.id).toBe(T1);

    // When only current task is unread: excluded if already viewing chat, included if away from chat
    const onlyCurrent = [task(T1, { lastResultAt: 500 }), task(T2, { lastResultAt: 100 })];
    expect(pickNextPendingTask(onlyCurrent, T1, seenT2)).toBeNull();
    expect(pickNextPendingTask(onlyCurrent, T1, seenT2, { includeCurrent: true })?.id).toBe(T1);
  });
});

describe('TaskSeenSlice visibility and persistence', () => {
  it('keeps active task unread while window is unfocused or not on chat, and clears upon focus / returning to chat', () => {
    const storage = makeMemoryStorage();
    saveTaskSeen({ initialized: true, seenByTask: { [T1]: 100, [T2]: 100 } }, storage);
    let focused = false;
    const ctx = new SyncContext(undefined, 'sync');
    const slice = new TaskSeenSlice(ctx, { isFocused: () => focused, storage });

    const t1New = task(T1, { lastResultAt: 500 });
    const t2New = task(T2, { lastResultAt: 500 });
    ctx.setState({ tasks: [t1New, t2New], activeTaskId: T1, primaryNav: 'task', centerTab: 'chat' });

    // Window unfocused: T1 stays unread even though it is active.
    slice.onTaskSummaryUpdated(T1, t1New);
    expect(isTaskUnread(t1New, ctx.state.taskSeenById)).toBe(true);

    // Window returns to foreground: T1 is cleared, T2 remains unread.
    focused = true;
    slice.syncActiveVisible();
    expect(isTaskUnread(t1New, ctx.state.taskSeenById)).toBe(false);
    expect(isTaskUnread(t2New, ctx.state.taskSeenById)).toBe(true);

    // User switches to diff tab, then T1 gets another result -> stays unread until returning to chat.
    const t1Newer = task(T1, { lastResultAt: 900 });
    ctx.setState({ tasks: [t1Newer, t2New], centerTab: 'diff' });
    slice.onTaskSummaryUpdated(T1, t1Newer);
    expect(isTaskUnread(t1Newer, ctx.state.taskSeenById)).toBe(true);

    ctx.setState({ centerTab: 'chat' });
    slice.syncActiveVisible();
    expect(isTaskUnread(t1Newer, ctx.state.taskSeenById)).toBe(false);

    // Archiving T2 cleans its persisted record.
    slice.onTaskSummaryUpdated(T2, { ...t2New, status: 'archived' });
    expect(loadTaskSeen(storage).seenByTask[T2]).toBeUndefined();
  });
});
