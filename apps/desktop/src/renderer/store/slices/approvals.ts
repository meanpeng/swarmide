import type { ApprovalRequest, AttentionItem, KernelClient, TaskId, TaskSummary } from '@swarmide/shared';
import { SKIP, type SyncContext } from '../sync/context';
import { applyApprovalToPending, attentionApprovals } from '../taskState';
import type { SystemNotificationSlice } from './systemNotifications';

/**
 * Cross-task pending approvals. The active task's list is authoritative via loadTaskBundle +
 * `approval/updated`; background tasks are hydrated from `task/get` with event-buffer replay.
 * Locally decided ids are remembered so a stale fetch can never resurrect an answered card.
 */
export class ApprovalSlice {
  private readonly decidedIds = new Set<string>();
  private byTask: Record<string, ApprovalRequest[]> = {};
  private readonly decisionTodo = new Map<TaskId, number>();
  private readonly attentionSeq = new Map<TaskId, number>();
  private readonly bgSeq = new Map<string, number>();

  constructor(private readonly ctx: SyncContext, private readonly systemNotifications?: SystemNotificationSlice) {}

  resetDecided(): void {
    this.decidedIds.clear();
    this.byTask = {};
    this.decisionTodo.clear();
    this.attentionSeq.clear();
    this.bgSeq.clear();
  }

  recomputeAll(): ApprovalRequest[] {
    const combined: ApprovalRequest[] = [];
    for (const list of Object.values(this.byTask)) {
      for (const item of list) if (item.state === 'pending' && !this.decidedIds.has(item.id)) combined.push(item);
    }
    return combined.sort((a, b) => b.createdAt - a.createdAt);
  }

  record(approval: ApprovalRequest): void {
    if (approval.state !== 'pending') this.decidedIds.add(approval.id);
    this.byTask = { ...this.byTask, [approval.taskId]: applyApprovalToPending(this.byTask[approval.taskId] ?? [], approval) };
  }

  /** Records decisions and republishes the combined list. */
  publishDecisions(approvals: ApprovalRequest[]): void {
    for (const a of approvals) this.record(a);
    this.ctx.setState(this.viewState(), SKIP);
  }

  filterUndecided(list: ApprovalRequest[]): ApprovalRequest[] {
    return list.filter((a) => a.state === 'pending' && !this.decidedIds.has(a.id));
  }

  setAttention(taskId: TaskId, items: readonly AttentionItem[], eventSeq: number): boolean {
    if (eventSeq < (this.attentionSeq.get(taskId) ?? 0)) return false;
    this.attentionSeq.set(taskId, eventSeq);
    this.decisionTodo.set(taskId, items.filter((item) => item.source === 'gate' && item.countsAsTodo).length);
    this.byTask[taskId] = this.filterUndecided(attentionApprovals(items));
    return true;
  }

  viewState() {
    return { allPendingApprovals: this.recomputeAll(), decisionTodoByTask: Object.fromEntries(this.decisionTodo) };
  }

  forgetTask(taskId: TaskId): void {
    delete this.byTask[taskId];
    this.decisionTodo.delete(taskId);
  }

  countForTask(taskId: TaskId): number {
    return (this.byTask[taskId]?.length ?? 0) + (this.decisionTodo.get(taskId) ?? 0);
  }

  clearTaskIfNonEmpty(taskId: TaskId): void {
    if (!this.countForTask(taskId)) return;
    this.forgetTask(taskId);
    this.ctx.setState(this.viewState(), SKIP);
  }

  async hydrateBackground(c: KernelClient, taskSummaries: TaskSummary[]): Promise<void> {
    const { ctx } = this;
    let cleared = false;
    for (const t of taskSummaries) {
      if (t.todoCount === 0 && this.countForTask(t.id)) {
        this.forgetTask(t.id);
        cleared = true;
      }
    }
    if (cleared) ctx.setState(this.viewState(), SKIP);
    // The active task's approvals are already authoritative via loadTaskBundle + approval/updated
    // events, so re-fetching its whole task/get bundle here would only duplicate work.
    const activeLoaded = ctx.state.snapshot?.task.id === ctx.state.activeTaskId ? ctx.state.activeTaskId : null;
    const pendingTasks = taskSummaries.filter((t) => t.todoCount > 0 && t.id !== activeLoaded);
    if (!pendingTasks.length) return;

    await Promise.all(pendingTasks.map((t) => ctx.withEventBuffer(async (buffer) => {
      const seq = ++ctx.snapReqSeq;
      this.bgSeq.set(t.id, seq);
      try {
        const snap = await c.call('task/get', { taskId: t.id });
        if (ctx.state.client !== c || this.bgSeq.get(t.id) !== seq) return;
        // A newer full bundle of this task already owns its approvals.
        if ((ctx.bundleAppliedSeq.get(t.id) ?? 0) > seq) return;
        ctx.recordSeatHandles(t.id, snap.seats);
        const current = buffer.filter((item) => item.kind === 'attention/updated' && item.taskId === t.id)
          .sort((a, b) => b.eventSeq - a.eventSeq)[0];
        const latest = current?.kind === 'attention/updated' && current.eventSeq > snap.asOfEventSeq ? current : null;
        const resolvedItems = latest?.items ?? snap.attention;
        if (!this.setAttention(t.id, resolvedItems, latest?.eventSeq ?? snap.asOfEventSeq)) return;
        this.systemNotifications?.seedAttention(t.id, resolvedItems);
        this.systemNotifications?.seedWorktrees(t.id, snap.worktrees, snap.asOfEventSeq);
        ctx.setState(this.viewState(), SKIP);
      } catch { /* ignore transient failure */ }
    })));
  }
}
