import type { KernelClient, TaskId } from '@swarmide/shared';
import { BOARD_PAGE_LIMIT, type SyncContext } from '../sync/context';
import { applyTaskProjection, deriveCandidatesFromSeats, foldBufferedSnapshotEvents, isTaskProjection, mergeBoardEvents, projectionKey, type TaskProjectionEvent } from '../taskState';
import type { ApprovalSlice } from './approvals';
import type { SeatPlanSlice } from './seatPlans';
import type { BoardWindowSlice } from './boardWindow';
import type { StreamSlice } from './streams';
import type { SystemNotificationSlice } from './systemNotifications';

/**
 * Active task bundle loading (`task/get` + `board/page` + mention candidates, folded with events
 * that arrived mid-fetch) and direct full-value application of the kernel's narrow projection
 * events that share the bundle's event-sequence floor.
 */
export class ActiveTaskSlice {
  /** Per-task `seat/updated` counter; a mention-candidate refetch only applies if no newer seat update landed. */
  private readonly seatVersionByTask = new Map<string, number>();
  private snapshotSeq = 0;
  /** Each entity can receive an independent delta after the same snapshot. */
  private readonly projectionSeqByChannel = new Map<string, number>();

  constructor(
    private readonly ctx: SyncContext,
    private readonly approvals: ApprovalSlice,
    private readonly board: BoardWindowSlice,
    private readonly streams: StreamSlice,
    private readonly seatPlans: SeatPlanSlice,
    private readonly systemNotifications?: SystemNotificationSlice,
  ) {}

  teardown(): void {
    this.projectionSeqByChannel.clear();
  }

  bumpSeatVersion(taskId: TaskId): number {
    const next = (this.seatVersionByTask.get(taskId) ?? 0) + 1;
    this.seatVersionByTask.set(taskId, next);
    return next;
  }

  isLatestSeatVersion(taskId: TaskId, version: number): boolean { return this.seatVersionByTask.get(taskId) === version; }

  /** Reloads the active task's bundle, if any. */
  async refreshActive(): Promise<void> {
    const { client, activeTaskId } = this.ctx.state;
    if (client && activeTaskId) await this.loadBundle(client, activeTaskId);
  }

  applyProjection(c: KernelClient, item: TaskProjectionEvent): void {
    const { ctx } = this;
    if (ctx.disposed || ctx.state.client !== c || ctx.state.activeTaskId !== item.taskId || ctx.state.snapshot?.task.id !== item.taskId) return;
    const key = projectionKey(item);
    if (item.eventSeq <= (this.projectionSeqByChannel.get(key) ?? this.snapshotSeq)) return;
    this.projectionSeqByChannel.set(key, item.eventSeq);
    ctx.patchActiveSnap(item.taskId, (s) => applyTaskProjection(s, item), item.kind !== 'idleRoster/updated');
  }

  async loadBundle(c: KernelClient, taskId: TaskId): Promise<void> {
    const { ctx } = this;
    const reqSeq = ++ctx.snapReqSeq;
    ctx.bundleLatestSeq.set(taskId, reqSeq);
    await ctx.withEventBuffer(async (buffer) => {
      const [snapRes, eventsRes, candidatesRes] = await Promise.all([
        c.call('task/get', { taskId }),
        c.call('board/page', { taskId, limit: BOARD_PAGE_LIMIT }),
        c.call('composer/mentionCandidates', { taskId }),
      ]);
      // Include summaries for turns older than the recent window, without replacing buffered live updates.
      const historySummaries = await this.board.summariesFor(c, snapRes, eventsRes);
      // Drop late bundles superseded by a newer request for the same task (e.g. A -> B -> A).
      if (ctx.state.activeTaskId !== taskId || ctx.state.client !== c || ctx.bundleLatestSeq.get(taskId) !== reqSeq) return;
      ctx.bundleAppliedSeq.set(taskId, reqSeq);

      const asOf = typeof snapRes.asOfEventSeq === 'number' ? snapRes.asOfEventSeq : null;
      const postSnapBuffer = (asOf !== null ? buffer.filter((item) => item.eventSeq > asOf) : buffer)
        .slice().sort((a, b) => a.eventSeq - b.eventSeq);

      const { mergedSnap, mergedEvents, seatTouchedDuringFetch, mergedQueue } =
        foldBufferedSnapshotEvents(taskId, { ...snapRes, turnSummaries: [...snapRes.turnSummaries, ...historySummaries] }, eventsRes, postSnapBuffer);

      this.snapshotSeq = asOf ?? 0;
      this.projectionSeqByChannel.clear();
      for (const item of postSnapBuffer) {
        if (isTaskProjection(item) && item.taskId === taskId) this.projectionSeqByChannel.set(projectionKey(item), item.eventSeq);
      }

      const activeMemberIds = new Set(mergedSnap.seats.filter((s) => s.taskId === taskId && s.role === 'member' && s.lifecycle === 'active').map((s) => s.id));
      const mentionCandidates = seatTouchedDuringFetch
        ? deriveCandidatesFromSeats(taskId, mergedSnap.seats)
        : candidatesRes.filter((cand) => cand.taskId === taskId && activeMemberIds.has(cand.seatId));

      ctx.recordSeatHandles(taskId, mergedSnap.seats);
      this.approvals.setAttention(taskId, mergedSnap.attention, this.projectionSeqByChannel.get('attention/updated') ?? this.snapshotSeq);
      this.systemNotifications?.seedAttention(taskId, mergedSnap.attention);
      this.systemNotifications?.seedWorktrees(taskId, mergedSnap.worktrees, asOf ?? 0);
      const retained = ctx.state.boardEvents.filter((e) => e.taskId === taskId);
      const boardEvents = mergeBoardEvents(retained, mergedEvents);
      this.board.updateFloor(taskId, retained, eventsRes);

      ctx.setState({
        snapshot: mergedSnap, boardEvents, mentionCandidates,
        seatPlans: this.seatPlans.hydrate(taskId, mergedSnap.seatPlans, asOf, postSnapBuffer),
        ...this.approvals.viewState(),
        switchingTask: false,
      });
      if (Array.isArray(snapRes.activeTurns)) this.streams.replayActiveTurns(taskId, snapRes.activeTurns, postSnapBuffer);
      if (mergedQueue !== undefined) ctx.hydrateQueuedMessages(taskId, mergedQueue);
    });
  }
}
