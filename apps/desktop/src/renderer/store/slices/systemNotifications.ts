import {
  parseGatePayload,
  type AttentionItem,
  type BoardEvent,
  type SystemPayload,
  type TaskId,
  type TaskSummary,
  type WorktreeInfo,
} from '@swarmide/shared';
import type { DesktopNotificationClick, DesktopNotificationOptions } from '@shared-desktop/desktopApi';
import {
  dispatchSystemNotification,
  getNotificationSettings,
  isWindowFocused,
  shouldDeliverNotification,
  type NotificationEventCategory,
} from '../../lib/notifications';
import type { SyncContext } from '../sync/context';

export interface SystemNotificationDeps {
  getSettings?: typeof getNotificationSettings;
  isFocused?: typeof isWindowFocused;
  dispatch?: (opts: DesktopNotificationOptions) => boolean | Promise<boolean>;
}

const truncate = (text: string, max = 120): string => {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  return singleLine.length <= max ? singleLine : `${singleLine.slice(0, max - 1)}…`;
};

const attentionKey = (taskId: TaskId, item: AttentionItem): string => `${taskId}:${item.source}:${item.id}`;

/**
 * Translates live kernel events into OS notifications for events that require user attention:
 * - User-owned attention items (ask_user, approvals, staffing/roster/review escalation/quota gates)
 * - Merge confirmation readiness (integration worktree updated, merge_preview gate, integration checks)
 * - Round completion (`TaskSummary.anyRunning` true -> false without pending todos)
 *
 * Initial snapshot/list state is seeded during bootstrap so startup and reconnects never cause notification storms.
 */
export class SystemNotificationSlice {
  private hydrated = false;
  private readonly seenAttention = new Set<string>();
  private readonly unseededBgTasks = new Set<TaskId>();
  private readonly seenBoardEvents = new Set<string>();
  private readonly prevRunningByTask = new Map<TaskId, boolean>();
  private readonly integrationHeadByTask = new Map<TaskId, string | null>();
  private readonly worktreeSeqByTask = new Map<TaskId, number>();
  private readonly pendingMergeByTask = new Set<TaskId>();
  private pendingClick: DesktopNotificationClick | null = null;

  private readonly getSettings: typeof getNotificationSettings;
  private readonly isFocused: typeof isWindowFocused;
  private readonly dispatch: (opts: DesktopNotificationOptions) => boolean | Promise<boolean>;

  constructor(
    private readonly ctx: SyncContext,
    deps: SystemNotificationDeps = {},
  ) {
    this.getSettings = deps.getSettings ?? getNotificationSettings;
    this.isFocused = deps.isFocused ?? isWindowFocused;
    this.dispatch = deps.dispatch ?? dispatchSystemNotification;
  }

  reset(): void {
    this.hydrated = false;
    this.seenAttention.clear();
    this.unseededBgTasks.clear();
    this.seenBoardEvents.clear();
    this.prevRunningByTask.clear();
    this.integrationHeadByTask.clear();
    this.worktreeSeqByTask.clear();
    this.pendingMergeByTask.clear();
  }

  queueClick(target: DesktopNotificationClick): void {
    this.pendingClick = target;
  }

  consumePendingClick(): DesktopNotificationClick | null {
    const next = this.pendingClick;
    this.pendingClick = null;
    return next;
  }

  seedInitialTasks(tasks: readonly TaskSummary[]): void {
    for (const t of tasks) {
      this.prevRunningByTask.set(t.id, t.anyRunning);
      if (t.todoCount > 0) this.unseededBgTasks.add(t.id);
    }
  }

  seedAttention(taskId: TaskId, items: readonly AttentionItem[]): void {
    this.unseededBgTasks.delete(taskId);
    for (const item of items) {
      if (item.owner === 'user' && item.status === 'pending') {
        this.seenAttention.add(attentionKey(taskId, item));
      }
    }
  }

  seedWorktrees(taskId: TaskId, worktrees: readonly WorktreeInfo[], eventSeq = 0): void {
    const integration = worktrees.find((w) => w.seatId === null);
    this.seedIntegrationHead(taskId, integration?.headSha ?? null, eventSeq);
  }

  seedIntegrationHead(taskId: TaskId, head: string | null, eventSeq: number) {
    if (eventSeq < (this.worktreeSeqByTask.get(taskId) ?? 0)) return;
    this.worktreeSeqByTask.set(taskId, eventSeq);
    this.integrationHeadByTask.set(taskId, head);
  }

  markHydrated(): void {
    this.hydrated = true;
  }

  onAttentionUpdated(taskId: TaskId, items: readonly AttentionItem[]): void {
    if (!this.hydrated || this.unseededBgTasks.has(taskId)) {
      this.seedAttention(taskId, items);
      return;
    }
    const taskTitle = this.taskTitle(taskId);
    for (const item of items) {
      if (item.owner !== 'user' || item.status !== 'pending') continue;
      const key = attentionKey(taskId, item);
      if (this.seenAttention.has(key)) continue;
      this.seenAttention.add(key);

      if (item.source === 'approval') {
        const body = truncate(item.summary || item.title || '需要你批准工具或命令执行');
        this.emit('approvals', taskId, `需要审批 · ${taskTitle}`, body, { taskId, tab: 'chat' });
        continue;
      }

      const gate = item.detail;
      switch (gate.type) {
        case 'ask_user': {
          const prompt = gate.questions[0]?.question || item.title || '成员向你发起了提问';
          this.emit('questionsAndDecisions', taskId, `需要你回答 · ${taskTitle}`, truncate(prompt), { taskId, tab: 'chat' });
          break;
        }
        case 'staffing_proposal': {
          const body = gate.rows.length > 0 ? `提议招聘 ${gate.rows.length} 位成员，请确认` : item.title || '有新的招聘提议待确认';
          this.emit('questionsAndDecisions', taskId, `招聘提议待确认 · ${taskTitle}`, truncate(body), { taskId, tab: 'chat' });
          break;
        }
        case 'review_escalation': {
          const body = `@${gate.authorHandle} 的派工单需要你决定`;
          this.emit('questionsAndDecisions', taskId, `等你决定 · ${taskTitle}`, truncate(body), { taskId, tab: 'chat' });
          break;
        }
        case 'quota_blocked': {
          const body = `@${gate.seatHandle} · ${gate.reason || '模型额度受限，请选择处理方式'}`;
          this.emit('questionsAndDecisions', taskId, `模型额度受阻 · ${taskTitle}`, truncate(body), { taskId, tab: 'chat' });
          break;
        }
      }
    }
  }

  onWorktreeUpdated(worktree: WorktreeInfo, eventSeq = 0): void {
    if (worktree.seatId !== null) return;
    const { taskId } = worktree;
    const prevSeq = this.worktreeSeqByTask.get(taskId) ?? 0;
    if (eventSeq > 0 && eventSeq < prevSeq) return;
    if (eventSeq > prevSeq) this.worktreeSeqByTask.set(taskId, eventSeq);

    const prevHead = this.integrationHeadByTask.get(taskId);
    this.integrationHeadByTask.set(taskId, worktree.headSha);

    if (worktree.state === 'merged' || worktree.state === 'removed') {
      this.pendingMergeByTask.delete(taskId);
      return;
    }
    if (!this.hydrated) return;

    const hasNewCandidate =
      worktree.state === 'ready' && Boolean(worktree.headSha) && worktree.headSha !== worktree.baseSha && worktree.headSha !== prevHead;
    if (!hasNewCandidate) return;

    if (this.prevRunningByTask.get(taskId)) {
      this.pendingMergeByTask.add(taskId);
      return;
    }
    const taskTitle = this.taskTitle(taskId);
    this.emit('mergeConfirmation', taskId, `等待合入确认 · ${taskTitle}`, '集成分支已有待合入提交，点击查看差异并确认合入', {
      taskId,
      tab: 'diff',
    });
  }

  onBoardEvent(event: BoardEvent): void {
    if (!this.hydrated) return;

    if (event.kind === 'gate') {
      const gate = parseGatePayload(event.payload);
      if (gate?.type !== 'merge_preview' || gate.status === 'merged') return;
      if (!this.markBoardEventSeen(event)) return;
      const taskTitle = this.taskTitle(event.taskId);
      this.pendingMergeByTask.delete(event.taskId);
      if (gate.status === 'conflict') {
        this.emit('mergeConfirmation', event.taskId, `合入存在冲突 · ${taskTitle}`, `目标分支 ${gate.targetBranch} 存在合入冲突，请查看`, {
          taskId: event.taskId,
          tab: 'diff',
        });
      } else if (gate.status === 'stale') {
        this.emit(
          'mergeConfirmation',
          event.taskId,
          `合入预览已过期 · ${taskTitle}`,
          `目标分支 ${gate.targetBranch} 或候选提交已变化，请刷新预览后确认`,
          { taskId: event.taskId, tab: 'diff' },
        );
      } else {
        this.emit('mergeConfirmation', event.taskId, `等待合入确认 · ${taskTitle}`, `目标分支 ${gate.targetBranch} 已有待确认合入变更`, {
          taskId: event.taskId,
          tab: 'diff',
        });
      }
      return;
    }

    if (event.kind === 'system' && event.payload && typeof event.payload === 'object' && 'type' in event.payload) {
      const payload = event.payload as SystemPayload;
      if (payload.type !== 'integration_check_result') return;
      if (!this.markBoardEventSeen(event)) return;
      const passed = payload.results.length === payload.scripts.length && payload.results.every((r) => r.status === 'passed');
      const taskTitle = this.taskTitle(event.taskId);
      this.emit(
        'mergeConfirmation',
        event.taskId,
        passed ? `集成检查已通过 · ${taskTitle}` : `集成检查未通过 · ${taskTitle}`,
        passed ? '所有集成检查已通过，点击前往核对并确认合入' : '部分集成检查未通过，点击查看详情',
        { taskId: event.taskId, tab: 'diff' },
      );
    }
  }

  onTaskSummaryUpdated(taskId: TaskId, summary: TaskSummary | null): void {
    if (!summary || summary.status === 'archived') {
      this.ctx.forgetSeatHandles(taskId);
      this.integrationHeadByTask.delete(taskId);
      this.worktreeSeqByTask.delete(taskId);
      this.unseededBgTasks.delete(taskId);
      for (const seen of [this.seenAttention, this.seenBoardEvents])
        for (const key of seen) if (key.startsWith(taskId + ':')) seen.delete(key);
      this.prevRunningByTask.delete(taskId);
      this.pendingMergeByTask.delete(taskId);
      return;
    }
    const wasRunning = this.prevRunningByTask.get(taskId);
    this.prevRunningByTask.set(taskId, summary.anyRunning);
    if (!this.hydrated) return;

    if (wasRunning === true && !summary.anyRunning) {
      const hasPendingMerge = this.pendingMergeByTask.delete(taskId);
      if (summary.todoCount > 0) return;

      if (hasPendingMerge && this.getSettings().events.mergeConfirmation) {
        this.emit('mergeConfirmation', taskId, `等待合入确认 · ${summary.title}`, '本轮已完成并合入集成分支，点击查看差异并确认合入', {
          taskId,
          tab: 'diff',
        });
        return;
      }

      const body =
        summary.failedSeatCount > 0 ? `有 ${summary.failedSeatCount} 个成员执行异常，请查看详情` : '当前回合已完成，可查看回复并继续';
      this.emit('turnEnded', taskId, `回合已结束 · ${summary.title}`, body, { taskId, tab: 'chat' });
    }
  }

  private markBoardEventSeen(event: BoardEvent): boolean {
    const key = `${event.taskId}:${event.seq}`;
    if (this.seenBoardEvents.has(key)) return false;
    this.seenBoardEvents.add(key);
    return true;
  }

  private taskTitle(taskId: TaskId): string {
    const found =
      this.ctx.state.tasks.find((t) => t.id === taskId)?.title ??
      (this.ctx.state.snapshot?.task.id === taskId ? this.ctx.state.snapshot.task.title : null);
    return found?.trim() || '当前任务';
  }

  private emit(category: NotificationEventCategory, taskId: TaskId, title: string, body: string, click: DesktopNotificationClick): void {
    const settings = this.getSettings();
    const { state } = this.ctx;
    const isActiveTaskVisible = state.primaryNav === 'task' && state.activeTaskId === taskId;
    if (!shouldDeliverNotification(settings, category, { windowFocused: this.isFocused(), isActiveTaskVisible })) {
      return;
    }
    void this.dispatch({ title, body, silent: settings.silent, click });
  }
}
