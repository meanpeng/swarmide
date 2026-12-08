import type { BoardEvent, KernelClient, RpcEvents } from '@swarmide/shared';
import type { SwarmState } from '../swarmTypes';
import {
  applyBoardEventToSnapshot, applySeatToSnapshot, applySeatUpdateToCandidates,
  applySessionToSnapshot, mergeBoardEvents, omitKey, upsertQuotaSnapshot, upsertWorktree, type BufferedEvent,
} from '../taskState';
import { SKIP, isSameModelRef } from './context';
import { refreshModels } from './bootstrap';
import type { StoreParts } from './parts';

/**
 * Subscribes the store to kernel events for one client generation. Buffered kinds are mirrored
 * into every in-flight snapshot buffer so fetches can fold events that raced the response.
 * Returns the unsubscribe function.
 */
export function bindClientSubscriptions(parts: StoreParts, c: KernelClient, gen: number): () => void {
  const { ctx, approvals, taskList, streams, notices, activeTask, mentions, experience, seatPlans, systemNotifications } = parts;
  let agyCatalogRefreshed = false;

  const onBuf = <K extends BufferedEvent['kind']>(kind: K, fn: (payload: RpcEvents[K], eventSeq: number) => void) =>
    c.on(kind, (payload, eventSeq) => {
      const entry = { eventSeq, kind, ...payload } as BufferedEvent;
      for (const buf of ctx.inFlightBuffers) buf.push(entry);
      fn(payload, eventSeq);
    });

  const handleBoardEvent = (event: BoardEvent) => {
    const { state } = ctx;
    if (event.taskId !== state.activeTaskId) return;
    const nextBoard = mergeBoardEvents(state.boardEvents.filter((e) => e.taskId === event.taskId), [event]);
    const nextSnap = state.snapshot?.task.id === event.taskId ? applyBoardEventToSnapshot(state.snapshot, event) : state.snapshot;
    ctx.setState({ boardEvents: nextBoard, snapshot: nextSnap });
  };

  const unsubs = [
    onBuf('task/updated', ({ task }) => {
      ctx.patchActiveSnap(task.id, (s) => ({ ...s, task }), false);
    }),
    onBuf('seat/updated', ({ seat }) => {
      ctx.recordSeatHandles(seat.taskId, [seat]);
      const nextVer = activeTask.bumpSeatVersion(seat.taskId);

      const staged = ctx.state.pendingSeatModels[seat.id];
      if (staged && (seat.lifecycle === 'dismissed' || isSameModelRef(seat.model, staged))) {
        ctx.setState({ pendingSeatModels: omitKey(ctx.state.pendingSeatModels, seat.id) }, SKIP);
      }
      if (seat.taskId === ctx.state.activeTaskId) {
        const { state } = ctx;
        const patch: Partial<SwarmState> = { mentionCandidates: applySeatUpdateToCandidates(state.mentionCandidates, seat) };
        if (state.snapshot?.task.id === seat.taskId) patch.snapshot = applySeatToSnapshot(state.snapshot, seat);
        if (seat.lifecycle === 'dismissed' && state.focusSeatId === seat.id) patch.focusSeatId = null;
        ctx.setState(patch);
        void c.call('composer/mentionCandidates', { taskId: seat.taskId }).then((cands) => {
          if (ctx.state.activeTaskId === seat.taskId && ctx.state.client === c && activeTask.isLatestSeatVersion(seat.taskId, nextVer)) {
            ctx.setState({ mentionCandidates: cands.filter((cand) => cand.taskId === seat.taskId) }, SKIP);
          }
        });
      }
      const draftDir = ctx.currentDraftProjectDir();
      if (seat.role === 'member' && draftDir) mentions.fetch(c, draftDir, false);
    }),
    onBuf('session/updated', ({ session }) => {
      ctx.patchActiveSnap(session.taskId, (s) => applySessionToSnapshot(s, session));
    }),
    onBuf('board/updated', ({ event }) => handleBoardEvent(event)),
    onBuf('board/appended', ({ event }) => { handleBoardEvent(event); streams.applyBoardMessage(event); systemNotifications.onBoardEvent(event); }),
    onBuf('approval/updated', ({ approval }) => {
      approvals.record(approval);
      ctx.setState({ allPendingApprovals: approvals.recomputeAll() }, SKIP);
    }),
    onBuf('worktree/updated', ({ worktree }, eventSeq) => {
      ctx.patchActiveSnap(worktree.taskId, (s) => ({ ...s, worktrees: upsertWorktree(s.worktrees, worktree) }));
      systemNotifications.onWorktreeUpdated(worktree, eventSeq);
    }),
    onBuf('queue/updated', ({ taskId, queue }) => ctx.hydrateQueuedMessages(taskId, queue)),
    onBuf('seatPlan/updated', ({ taskId, seatId, plan }, eventSeq) => seatPlans.apply(c, taskId, seatId, plan, eventSeq)),
    onBuf('assignment/updated', (payload, eventSeq) => activeTask.applyProjection(c, { kind: 'assignment/updated', eventSeq, ...payload })),
    onBuf('attention/updated', (payload, eventSeq) => {
      if (approvals.setAttention(payload.taskId, payload.items, eventSeq)) {
        ctx.setState(approvals.viewState(), SKIP);
        systemNotifications.onAttentionUpdated(payload.taskId, payload.items);
      }
      activeTask.applyProjection(c, { kind: 'attention/updated', eventSeq, ...payload });
    }),
    onBuf('turn/summary', (payload, eventSeq) => {
      activeTask.applyProjection(c, { kind: 'turn/summary', eventSeq, ...payload });
      streams.applySummary(payload.summary);
    }),
    onBuf('idleRoster/updated', (payload, eventSeq) => activeTask.applyProjection(c, { kind: 'idleRoster/updated', eventSeq, ...payload })),
    onBuf('turn/item', (item) => { streams.applyTurnItem(item); }),
    onBuf('engine/event', ({ taskId, seatId, event }) => {
      if (!agyCatalogRefreshed && event.type === 'session_ready' && event.backend === 'antigravity') {
        agyCatalogRefreshed = true;
        void refreshModels(ctx, c, 'antigravity', gen).then((ok) => { agyCatalogRefreshed = ok; });
      }
      streams.applyEngineEvent(taskId, seatId, event);
    }),
    c.on('taskSummary/updated', ({ taskId, summary }, eventSeq) => {
      if (taskList.applySummary(c, taskId, summary, eventSeq)) {
        systemNotifications.onTaskSummaryUpdated(taskId, summary);
      }
    }),
    c.on('quota/updated', ({ snapshot: q }) => ctx.setState({ quotas: upsertQuotaSnapshot(ctx.state.quotas, q) }, SKIP)),
    c.on('kernel/notice', ({ level, message, taskId }) => notices.push(level, message, taskId)),
    c.on('experience/updated', (ev) => {
      ctx.setState({ experienceChangeSeq: ctx.state.experienceChangeSeq + 1 }, SKIP);
      experience.onUpdated(c, ev);
    }),
  ];
  return () => { for (const unsub of unsubs) unsub(); };
}
