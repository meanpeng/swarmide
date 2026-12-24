import type { TaskId } from '@swarmide/shared';

type Listener = () => void;

const listenersByTask = new Map<string, Set<Listener>>();
const pendingByTask = new Set<string>();

/**
 * Requests the timeline for `taskId` to immediately jump to the bottom and re-arm follow mode.
 * Scoped strictly to `taskId` so switching to another task during an in-flight send never scrolls the other task.
 */
export function requestTimelineScrollToBottom(taskId: TaskId | string): void {
  const listeners = listenersByTask.get(taskId);
  if (!listeners || listeners.size === 0) {
    pendingByTask.add(taskId);
    return;
  }
  pendingByTask.delete(taskId);
  for (const listener of listeners) listener();
}

/**
 * Subscribes a mounted timeline for `taskId` to explicit scroll-to-bottom requests.
 * If a request arrived just before mount (e.g. creating a new task), consumes and fires it immediately.
 */
export function subscribeTimelineScrollToBottom(taskId: TaskId | string, listener: Listener): () => void {
  let set = listenersByTask.get(taskId);
  if (!set) {
    set = new Set();
    listenersByTask.set(taskId, set);
  }
  set.add(listener);
  if (pendingByTask.delete(taskId)) listener();
  return () => {
    const current = listenersByTask.get(taskId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByTask.delete(taskId);
  };
}
