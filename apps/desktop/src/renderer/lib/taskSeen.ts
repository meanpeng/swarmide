import type { TaskId, TaskSummary } from '@swarmide/shared';
import { safeLocalStorage } from './utils';

export const TASK_SEEN_STORAGE_KEY = 'swarmide:taskSeen:v1';

export type TaskSeenMap = Record<string, number>;

export interface TaskSeenRecord {
  initialized: boolean;
  seenByTask: TaskSeenMap;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function emptyTaskSeenRecord(): TaskSeenRecord {
  return { initialized: false, seenByTask: {} };
}

export function loadTaskSeen(storage: StorageLike | undefined = safeLocalStorage()): TaskSeenRecord {
  if (!storage) return emptyTaskSeenRecord();
  try {
    const raw = storage.getItem(TASK_SEEN_STORAGE_KEY);
    if (!raw) return emptyTaskSeenRecord();
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyTaskSeenRecord();
    const obj = parsed as Record<string, unknown>;
    const seenByTask: TaskSeenMap = {};
    if (obj.seenByTask && typeof obj.seenByTask === 'object' && !Array.isArray(obj.seenByTask)) {
      for (const [k, v] of Object.entries(obj.seenByTask as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) seenByTask[k] = v;
      }
    }
    return { initialized: obj.initialized === true, seenByTask };
  } catch {
    return emptyTaskSeenRecord();
  }
}

export function saveTaskSeen(record: TaskSeenRecord, storage: StorageLike | undefined = safeLocalStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(TASK_SEEN_STORAGE_KEY, JSON.stringify({ initialized: record.initialized, seenByTask: record.seenByTask }));
  } catch {
    /* ignore storage quota errors */
  }
}

/**
 * Reconciles seen records against a full non-archived task list:
 * - On first upgrade (`!initialized`), every existing task's current `lastResultAt` is recorded as seen so none light up at once.
 * - Thereafter, records for tasks no longer in the non-archived list (archived or deleted) are pruned.
 */
export function reconcileTaskSeenWithList(
  record: TaskSeenRecord,
  tasks: readonly Pick<TaskSummary, 'id' | 'status' | 'lastResultAt'>[],
): { record: TaskSeenRecord; changed: boolean } {
  if (!record.initialized) {
    const seenByTask: TaskSeenMap = { ...record.seenByTask };
    for (const task of tasks) {
      if (task.status !== 'archived' && task.lastResultAt !== null && task.lastResultAt > 0) {
        const prev = seenByTask[task.id] ?? -1;
        if (task.lastResultAt > prev) seenByTask[task.id] = task.lastResultAt;
      }
    }
    return { record: { initialized: true, seenByTask }, changed: true };
  }
  const liveIds = new Set<string>();
  for (const task of tasks) {
    if (task.status !== 'archived') liveIds.add(task.id);
  }
  let changed = false;
  const next: TaskSeenMap = {};
  for (const [id, at] of Object.entries(record.seenByTask)) {
    if (liveIds.has(id)) next[id] = at;
    else changed = true;
  }
  return changed ? { record: { initialized: true, seenByTask: next }, changed: true } : { record, changed: false };
}

export function pruneTaskSeen(record: TaskSeenRecord, taskId: TaskId): { record: TaskSeenRecord; changed: boolean } {
  if (!(taskId in record.seenByTask)) return { record, changed: false };
  const next = { ...record.seenByTask };
  delete next[taskId];
  return { record: { initialized: record.initialized, seenByTask: next }, changed: true };
}

export function markTaskSeen(
  record: TaskSeenRecord,
  taskId: TaskId,
  lastResultAt: number | null,
): { record: TaskSeenRecord; changed: boolean } {
  if (lastResultAt === null || !Number.isFinite(lastResultAt) || lastResultAt <= 0) return { record, changed: false };
  const prev = record.seenByTask[taskId];
  if (prev !== undefined && prev >= lastResultAt) return { record, changed: false };
  return {
    record: { initialized: true, seenByTask: { ...record.seenByTask, [taskId]: lastResultAt } },
    changed: true,
  };
}

export function isTaskUnread(task: Pick<TaskSummary, 'id' | 'status' | 'lastResultAt'>, seenByTask: Readonly<TaskSeenMap>): boolean {
  if (task.status === 'archived') return false;
  if (task.lastResultAt === null || !Number.isFinite(task.lastResultAt) || task.lastResultAt <= 0) return false;
  const seenAt = seenByTask[task.id];
  return seenAt === undefined || task.lastResultAt > seenAt;
}

/**
 * Picks the next task that needs the user's attention, cycling forward from `activeTaskId`:
 * 1. Tasks with pending user action (`todoCount > 0`),
 * 2. Tasks with an unseen result (`isTaskUnread`).
 * Pass `includeCurrent: true` when the user is currently away from the active task's chat view.
 */
export function pickNextPendingTask<T extends Pick<TaskSummary, 'id' | 'status' | 'todoCount' | 'lastResultAt'>>(
  orderedTasks: readonly T[],
  activeTaskId: TaskId | null,
  seenByTask: Readonly<TaskSeenMap>,
  opts: { includeCurrent?: boolean } = {},
): T | null {
  if (orderedTasks.length === 0) return null;
  const cur = activeTaskId ? orderedTasks.findIndex((t) => t.id === activeTaskId) : -1;
  const candidates =
    cur < 0
      ? orderedTasks
      : opts.includeCurrent
        ? [...orderedTasks.slice(cur + 1), ...orderedTasks.slice(0, cur), orderedTasks[cur]!]
        : [...orderedTasks.slice(cur + 1), ...orderedTasks.slice(0, cur)];

  const todoTarget = candidates.find((t) => t.status !== 'archived' && t.todoCount > 0);
  if (todoTarget) return todoTarget;
  return candidates.find((t) => isTaskUnread(t, seenByTask)) ?? null;
}
