import { EventSequence } from '../sync/eventSequence';
import type { KernelClient, TaskId } from '@swarmide/shared';
import type { NoticeSlice } from './notices';
import { errorMsg, BOARD_PAGE_LIMIT, type SyncContext } from '../sync/context';
import {
  applyTaskProjection,
  foldBufferedSnapshotEvents,
  isTaskProjection,
  mergeBoardEvents,
  projectionKey,
  type TaskProjectionEvent,
  type BufferedEvent,
} from '../taskState';
import type { ApprovalSlice } from './approvals';
import type { SeatPlanSlice } from './seatPlans';
import type { BoardWindowSlice } from './boardWindow';
import type { StreamSlice } from './streams';
import type { SystemNotificationSlice } from './systemNotifications';

/**
 * Active task bundle loading (`task/get` + `board/page`, folded with events
 * that arrived mid-fetch) and direct full-value application of the kernel's narrow projection
 * events that share the bundle's event-sequence floor.
 */
export class ActiveTaskSlice {
  private pending: BufferedEvent[] | null = null;
  private readonly sequence = new EventSequence();

  constructor(
    private readonly ctx: SyncContext,
    private readonly approvals: ApprovalSlice,
    private readonly board: BoardWindowSlice,
    private readonly streams: StreamSlice,
    private readonly seatPlans: SeatPlanSlice,
    private readonly systemNotifications: SystemNotificationSlice,
    private readonly notices: NoticeSlice,
  ) {}

  get loading() {
    return this.pending !== null;
  }

  buffer(item: BufferedEvent) {
    this.pending?.push(item);
  }

  teardown(): void {
    this.pending = null;
    this.sequence.reset();
  }

  /** Reloads the active task's bundle, if any. */
  async refreshActive(): Promise<void> {
    const { client, activeTaskId } = this.ctx.state;
    if (client && activeTaskId) await this.loadBundle(client, activeTaskId);
  }

  applyProjection(c: KernelClient, item: TaskProjectionEvent): void {
    const { ctx } = this;
    if (ctx.disposed || ctx.state.client !== c || ctx.state.activeTaskId !== item.taskId || ctx.state.snapshot?.task.id !== item.taskId)
      return;
    const key = projectionKey(item);
    if (!this.sequence.accept(key, item.eventSeq)) return;
    ctx.patchActiveSnap(item.taskId, (s) => applyTaskProjection(s, item), item.kind !== 'idleRoster/updated');
  }

  async loadBundle(c: KernelClient, taskId: TaskId): Promise<void> {
    const { ctx } = this;
    // Only the newest active load can commit. Superseded loads stop retaining events immediately.
    const buffer: BufferedEvent[] = [];
    this.pending = buffer;
    const current = () => this.pending === buffer && ctx.state.client === c && ctx.state.activeTaskId === taskId;
    try {
      const [snapRes, eventsRes] = await Promise.all([
        c.call('task/get', { taskId }),
        c.call('board/page', { taskId, limit: BOARD_PAGE_LIMIT }),
      ]);
      if (!current()) return;
      // Include summaries for turns older than the recent window, without replacing buffered live updates.
      const historySummaries = await this.board.summariesFor(c, snapRes, eventsRes);
      if (!current()) return;
      const asOf = snapRes.asOfEventSeq;
      const postSnapBuffer = buffer.filter((item) => item.eventSeq > asOf).sort((a, b) => a.eventSeq - b.eventSeq);
      const { mergedSnap, mergedEvents, mergedQueue } = foldBufferedSnapshotEvents(
        taskId,
        { ...snapRes, turnSummaries: [...snapRes.turnSummaries, ...historySummaries] },
        eventsRes,
        postSnapBuffer,
      );

      this.sequence.reset(asOf);
      for (const item of postSnapBuffer) {
        if (isTaskProjection(item) && item.taskId === taskId) this.sequence.accept(projectionKey(item), item.eventSeq);
      }

      ctx.recordSeatHandles(taskId, mergedSnap.seats);
      this.approvals.setAttention(taskId, mergedSnap.attention, this.sequence.get('attention/updated'));
      this.systemNotifications.seedAttention(taskId, mergedSnap.attention);
      this.systemNotifications.seedWorktrees(taskId, mergedSnap.worktrees, asOf);
      const retained = ctx.state.boardEvents.filter((e) => e.taskId === taskId);
      const boardEvents = mergeBoardEvents(retained, mergedEvents);
      this.board.updateFloor(taskId, retained, eventsRes);

      ctx.setState({
        snapshot: mergedSnap,
        boardEvents,
        seatPlans: this.seatPlans.hydrate(taskId, snapRes.seatPlans, asOf, postSnapBuffer),
        ...this.approvals.viewState(),
        switchingTask: false,
      });
      if (Array.isArray(snapRes.activeTurns)) this.streams.replayActiveTurns(taskId, snapRes.activeTurns, postSnapBuffer);
      if (mergedQueue !== undefined) ctx.hydrateQueuedMessages(taskId, mergedQueue);
    } catch (error) {
      if (!current()) return;
      ctx.setState({ switchingTask: false });
      this.notices.push('error', '加载任务失败，' + errorMsg(error), taskId);
    } finally {
      if (this.pending === buffer) this.pending = null;
    }
  }
}
