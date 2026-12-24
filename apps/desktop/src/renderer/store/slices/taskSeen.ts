import type { TaskId, TaskSummary } from '@swarmide/shared';
import { isWindowFocused } from '../../lib/notifications';
import {
  loadTaskSeen,
  markTaskSeen,
  pruneTaskSeen,
  reconcileTaskSeenWithList,
  saveTaskSeen,
  type StorageLike,
  type TaskSeenRecord,
} from '../../lib/taskSeen';
import { SKIP, type SyncContext } from '../sync/context';

export interface TaskSeenDeps {
  isFocused?: () => boolean;
  storage?: StorageLike;
}

/**
 * Local display-only tracking of which task result the user has already seen.
 * Persists in localStorage; never written to the kernel or board.
 */
export class TaskSeenSlice {
  private record: TaskSeenRecord;
  private readonly isFocused: () => boolean;
  private readonly storage: StorageLike | undefined;
  private listening = false;
  private readonly handleVisibilityOrFocus = () => {
    this.syncActiveVisible();
  };

  constructor(
    private readonly ctx: SyncContext,
    deps: TaskSeenDeps = {},
  ) {
    this.isFocused = deps.isFocused ?? isWindowFocused;
    this.storage = deps.storage;
    this.record = loadTaskSeen(this.storage);
    ctx.state = { ...ctx.state, taskSeenById: this.record.seenByTask };
  }

  start(): void {
    if (this.listening || typeof window === 'undefined' || typeof document === 'undefined') return;
    this.listening = true;
    window.addEventListener('focus', this.handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', this.handleVisibilityOrFocus);
  }

  dispose(): void {
    if (!this.listening || typeof window === 'undefined' || typeof document === 'undefined') return;
    this.listening = false;
    window.removeEventListener('focus', this.handleVisibilityOrFocus);
    document.removeEventListener('visibilitychange', this.handleVisibilityOrFocus);
  }

  /** Reconciles persisted state with a complete non-archived `task/list` payload. */
  onFullTaskList(tasks: readonly TaskSummary[]): void {
    const res = reconcileTaskSeenWithList(this.record, tasks);
    if (res.changed) this.commit(res.record);
    this.syncActiveVisible();
  }

  /** Handles an incremental `taskSummary/updated` event (pruning archived/deleted tasks). */
  onTaskSummaryUpdated(taskId: TaskId, summary: TaskSummary | null): void {
    if (!summary || summary.status === 'archived') {
      const res = pruneTaskSeen(this.record, taskId);
      if (res.changed) this.commit(res.record);
      return;
    }
    this.syncActiveVisible();
  }

  /** Marks the currently open task as seen when the window is in the foreground and chat is visible. */
  syncActiveVisible(): void {
    const { state } = this.ctx;
    if (state.primaryNav !== 'task' || state.centerTab !== 'chat' || !state.activeTaskId) return;
    if (!this.isFocused()) return;
    const task = state.tasks.find((t) => t.id === state.activeTaskId);
    if (!task) return;
    const res = markTaskSeen(this.record, task.id, task.lastResultAt);
    if (res.changed) this.commit(res.record);
  }

  private commit(next: TaskSeenRecord): void {
    this.record = next;
    saveTaskSeen(next, this.storage);
    this.ctx.setState({ taskSeenById: next.seenByTask }, SKIP);
  }
}
