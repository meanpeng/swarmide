import { ATTENTION_BATCH_LIMIT } from '@swarmide/shared';
import type { ApprovalRequest, AttentionItem, KernelClient, TaskId, TaskSummary } from '@swarmide/shared';
import { SKIP, type SyncContext } from '../sync/context';
import { applyApprovalToPending, attentionApprovals } from '../taskState';
import type { NoticeSlice } from './notices';
import type { SystemNotificationSlice } from './systemNotifications';

/**
 * Cross-task pending approvals. The active task's list is authoritative via loadTaskBundle +
 * `approval/updated`; background tasks are loaded in batches with an event-sequence floor.
 * Locally decided ids are remembered so a stale fetch can never resurrect an answered card.
 */
export class ApprovalSlice {
  private readonly decidedIds = new Set<string>();
  private byTask: Record<string, ApprovalRequest[]> = {};
  private readonly decisionTodo = new Map<TaskId, number>();
  private readonly attentionSeq = new Map<TaskId, number>();
  private requestSeq = 0;
  private readonly bgSeq = new Map<string, number>();

  constructor(
    private readonly ctx: SyncContext,
    private readonly notices: NoticeSlice,
    private readonly systemNotifications: SystemNotificationSlice,
  ) {}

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
    this.bgSeq.delete(taskId);
  }

  countForTask(taskId: TaskId): number {
    return (this.byTask[taskId]?.length ?? 0) + (this.decisionTodo.get(taskId) ?? 0);
  }

  clearTaskIfNonEmpty(taskId: TaskId): void {
    this.bgSeq.delete(taskId);
    if (!this.countForTask(taskId)) return;
    this.forgetTask(taskId);
    this.ctx.setState(this.viewState(), SKIP);
  }

  async hydrateBackground(
    c: KernelClient,
    taskSummaries: TaskSummary[],
    activeLoaded = this.ctx.state.snapshot?.task.id ?? null,
  ): Promise<void> {
    const { ctx } = this;
    let cleared = false;
    for (const t of taskSummaries) {
      if (t.todoCount === 0) {
        this.bgSeq.delete(t.id);
        if (!this.countForTask(t.id)) continue;
        this.forgetTask(t.id);
        cleared = true;
      }
    }
    if (cleared) ctx.setState(this.viewState(), SKIP);
    const ids = taskSummaries.filter((t) => t.todoCount > 0 && t.id !== activeLoaded).map((t) => t.id);
    const generation = ctx.connectionGen;
    const seq = ++this.requestSeq;
    for (const id of ids) this.bgSeq.set(id, seq);
    const current = () => !ctx.disposed && ctx.state.client === c && ctx.connectionGen === generation;
    const failed: TaskId[] = [];
    const load = async (taskIds: TaskId[]) => {
      const batch = await c.call('attention/batch', { taskIds }).catch(() => null);
      if (!batch || !current()) return false;
      let changed = false;
      for (const { taskId, attention, seats, integrationHead } of batch.tasks) {
        if (this.bgSeq.get(taskId) !== seq) continue;
        ctx.recordSeatHandles(taskId, seats, true);
        this.systemNotifications.seedIntegrationHead(taskId, integrationHead, batch.asOfEventSeq);
        if (!this.setAttention(taskId, attention, batch.asOfEventSeq)) continue;
        this.systemNotifications.seedAttention(taskId, attention);
        changed = true;
      }
      if (changed) ctx.setState(this.viewState(), SKIP);
      return true;
    };
    for (let offset = 0; offset < ids.length && current(); offset += ATTENTION_BATCH_LIMIT) {
      let pending = ids.slice(offset, offset + ATTENTION_BATCH_LIMIT);
      if (await load(pending)) continue;
      // Bisect only while one half succeeds. A disconnected kernel costs at most two extra calls.
      do {
        pending = pending.filter((id) => this.bgSeq.get(id) === seq);
        if (!pending.length || !current()) break;
        const mid = Math.ceil(pending.length / 2);
        const left = pending.slice(0, mid),
          right = pending.slice(mid);
        const leftOk = await load(left);
        if (!current()) return;
        const rightOk = right.length > 0 && (await load(right));
        if (!leftOk && !rightOk) break;
        if (leftOk && rightOk) {
          pending = [];
          break;
        }
        pending = leftOk ? right : left;
      } while (pending.length > 1);
      failed.push(...pending);
    }
    if (current() && failed.some((id) => this.bgSeq.get(id) === seq))
      this.notices.push('warn', '部分后台任务的待办未能同步，请打开对应任务查看最新状态。');
  }
}
