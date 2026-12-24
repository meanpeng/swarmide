import type { KernelClient, TaskId, TaskSummary } from '@swarmide/shared';
import { TASK_LIST_COALESCE_MS, type SyncContext } from '../sync/context';
import { applyTaskSummaryUpdate } from '../taskState';
import type { ApprovalSlice } from './approvals';
import type { TaskSeenSlice } from './taskSeen';

/**
 * Task list synchronization: incremental updates arrive via `taskSummary/updated` (in-place upsert
 * or removal preserving `updatedAt DESC` order and guarded by monotonic per-task `eventSeq`),
 * while full `task/list` fetches (bootstrap, explicit refresh, event-gap recovery) stay
 * single-flight and fold any `taskSummary/updated` events that arrived mid-flight.
 */
export class TaskListSlice {
  private reqSeq = 0;
  private appliedSeq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: KernelClient | null = null;
  private rerun = false;
  private waiters: (() => void)[] = [];
  private readonly summarySeqByTask = new Map<TaskId, number>();
  private readonly inFlightOverlays = new Map<number, Map<TaskId, TaskSummary | null>>();

  constructor(
    private readonly ctx: SyncContext,
    private readonly approvals: ApprovalSlice,
    private readonly taskSeen?: TaskSeenSlice,
  ) {}

  teardown(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.rerun = false;
    this.inFlight = null;
    this.summarySeqByTask.clear();
    this.inFlightOverlays.clear();
    this.flushWaiters();
  }

  /** Reserves a request epoch for a caller-issued `task/list` (bootstrap). */
  beginExternalRequest(): number {
    const seq = ++this.reqSeq;
    this.inFlightOverlays.set(seq, new Map());
    return seq;
  }

  /** Marks an external request as applied; returns the list that is actually committed. */
  commitExternal(seq: number, list: TaskSummary[]): TaskSummary[] {
    const overlay = this.consumeOverlay(seq);
    if (seq > this.appliedSeq) this.appliedSeq = seq;
    // A newer task/list may already have landed; bootstrap from whichever list is committed.
    return seq === this.appliedSeq ? this.foldOverlay(list, overlay) : this.ctx.state.tasks;
  }

  /** Applies one incremental `taskSummary/updated` event in place with monotonic `eventSeq` protection. */
  applySummary(c: KernelClient, taskId: TaskId, summary: TaskSummary | null, eventSeq: number): boolean {
    const { ctx } = this;
    if (ctx.disposed || ctx.state.client !== c) return false;
    const prevSeq = this.summarySeqByTask.get(taskId) ?? 0;
    if (eventSeq <= prevSeq) return false;
    this.summarySeqByTask.set(taskId, eventSeq);

    for (const overlay of this.inFlightOverlays.values()) overlay.set(taskId, summary);

    const nextTasks = applyTaskSummaryUpdate(ctx.state.tasks, taskId, summary);
    if (nextTasks !== ctx.state.tasks) ctx.setState({ tasks: nextTasks });

    if (!summary || summary.status === 'archived' || summary.todoCount === 0) {
      this.approvals.clearTaskIfNonEmpty(taskId);
    } else if (taskId !== ctx.state.activeTaskId && this.approvals.countForTask(taskId) < summary.todoCount) {
      void this.approvals.hydrateBackground(c, [summary]);
    }
    return true;
  }

  /** Coalesced full `task/list` refresh (used for event-gap recovery). */
  queue(): void {
    if (!this.ctx.state.client || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, TASK_LIST_COALESCE_MS);
  }

  /** Explicit refresh: fold any pending coalesced refresh into a request that starts after this call. */
  async refresh(): Promise<void> {
    if (!this.ctx.state.client) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(resolve);
      this.kick();
    });
  }

  private consumeOverlay(seq: number): Map<TaskId, TaskSummary | null> | undefined {
    const overlay = this.inFlightOverlays.get(seq);
    for (const key of this.inFlightOverlays.keys()) {
      if (key <= seq) this.inFlightOverlays.delete(key);
    }
    return overlay;
  }

  private foldOverlay(list: TaskSummary[], overlay: Map<TaskId, TaskSummary | null> | undefined): TaskSummary[] {
    if (!overlay?.size) return list;
    let merged = list;
    for (const [taskId, summary] of overlay) {
      if (!summary || summary.status === 'archived') {
        merged = applyTaskSummaryUpdate(merged, taskId, summary);
      } else {
        const inList = merged.find((t) => t.id === taskId);
        if (!inList || summary.updatedAt >= inList.updatedAt) {
          merged = applyTaskSummaryUpdate(merged, taskId, summary);
        }
      }
    }
    return merged;
  }

  private flushWaiters(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const done of waiters) done();
  }

  private kick(): void {
    const { ctx } = this;
    const c = ctx.state.client;
    // Single flight per client; a request still pending on a torn-down client must not block the new one.
    if (c && this.inFlight === c) {
      this.rerun = true;
      return;
    }
    const waiters = this.waiters;
    this.waiters = [];
    if (!c) {
      for (const done of waiters) done();
      return;
    }
    this.inFlight = c;
    const reqSeq = ++this.reqSeq;
    this.inFlightOverlays.set(reqSeq, new Map());
    let request: Promise<TaskSummary[]>;
    try {
      request = c.call('task/list', { includeArchived: false });
    } catch (err) {
      request = Promise.reject(err);
    }
    void request
      .then(
        (list) => {
          const overlay = this.consumeOverlay(reqSeq);
          if (ctx.state.client !== c || reqSeq <= this.appliedSeq) return;
          this.appliedSeq = reqSeq;
          const merged = this.foldOverlay(list, overlay);
          ctx.setState({ tasks: merged });
          this.taskSeen?.onFullTaskList(merged);
          void this.approvals.hydrateBackground(c, merged);
        },
        () => {
          this.inFlightOverlays.delete(reqSeq);
        },
      )
      .finally(() => {
        for (const done of waiters) done();
        if (this.inFlight !== c) return;
        this.inFlight = null;
        if (this.rerun || this.waiters.length) {
          this.rerun = false;
          if (ctx.state.client === c) this.kick();
          else this.flushWaiters();
        }
      });
  }
}
