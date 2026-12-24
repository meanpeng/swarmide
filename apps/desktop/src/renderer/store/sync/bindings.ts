import type { BoardEvent, KernelClient, RpcEvents } from '@swarmide/shared';
import type { SwarmState } from '../swarmTypes';
import {
  applyBoardEventToSnapshot,
  applySeatToSnapshot,
  applySessionToSnapshot,
  mergeBoardEvents,
  omitKey,
  upsertQuotaSnapshot,
  upsertWorktree,
  type BufferedEvent,
} from '../taskState';
import { SKIP, isSameModelRef } from './context';
import { refreshModels } from './bootstrap';
import type { StoreParts } from './parts';

function bufferTaskId(payload: RpcEvents[BufferedEvent['kind']]) {
  if ('taskId' in payload) return payload.taskId;
  if ('task' in payload) return payload.task.id;
  if ('seat' in payload) return payload.seat.taskId;
  if ('session' in payload) return payload.session.taskId;
  if ('worktree' in payload) return payload.worktree.taskId;
  return payload.event.taskId;
}

/**
 * Subscribes the store to kernel events for one client generation. The active load folds events that race its snapshot.
 * Returns the unsubscribe function.
 */
export function bindClientSubscriptions(parts: StoreParts, c: KernelClient, gen: number): () => void {
  const { ctx, approvals, taskList, streams, notices, activeTask, mentions, experience, seatPlans, systemNotifications, taskSeen } = parts;
  let agyCatalogRefreshed = false;

  const onBuf = <K extends BufferedEvent['kind']>(kind: K, fn: (payload: RpcEvents[K], eventSeq: number) => void) =>
    c.on(kind, (payload, eventSeq) => {
      if (activeTask.loading) {
        const taskId = bufferTaskId(payload);
        if (taskId === ctx.state.activeTaskId) activeTask.buffer({ eventSeq, kind, ...payload } as BufferedEvent);
      }
      fn(payload, eventSeq);
    });

  const handleBoardEvent = (event: BoardEvent) => {
    const { state } = ctx;
    if (event.taskId !== state.activeTaskId) return;
    const base = state.boardEvents[0]?.taskId === event.taskId ? state.boardEvents : [];
    const nextBoard = !base.length || base.at(-1)!.seq < event.seq ? [...base, event] : mergeBoardEvents(base, [event]);
    const nextSnap = state.snapshot?.task.id === event.taskId ? applyBoardEventToSnapshot(state.snapshot, event) : state.snapshot;
    ctx.setState({ boardEvents: nextBoard, snapshot: nextSnap });
  };

  const unsubs = [
    onBuf('task/updated', ({ task }) => {
      ctx.patchActiveSnap(task.id, (s) => ({ ...s, task }), false);
    }),
    onBuf('seat/updated', ({ seat }) => {
      ctx.recordSeatHandles(seat.taskId, [seat]);

      const staged = ctx.state.pendingSeatModels[seat.id];
      if (staged && (seat.lifecycle === 'dismissed' || isSameModelRef(seat.model, staged))) {
        ctx.setState({ pendingSeatModels: omitKey(ctx.state.pendingSeatModels, seat.id) }, SKIP);
      }
      if (seat.taskId === ctx.state.activeTaskId) {
        const { state } = ctx;
        const patch: Partial<SwarmState> = {};
        if (state.snapshot?.task.id === seat.taskId) patch.snapshot = applySeatToSnapshot(state.snapshot, seat);
        if (seat.lifecycle === 'dismissed' && state.focusSeatId === seat.id) patch.focusSeatId = null;
        ctx.setState(patch);
      }
      mentions.onSeat(seat);
    }),
    onBuf('session/updated', ({ session }) => {
      ctx.patchActiveSnap(session.taskId, (s) => applySessionToSnapshot(s, session));
    }),
    onBuf('board/updated', ({ event }) => handleBoardEvent(event)),
    onBuf('board/appended', ({ event }) => {
      handleBoardEvent(event);
      streams.applyBoardMessage(event);
      systemNotifications.onBoardEvent(event);
    }),
    c.on('approval/updated', ({ approval }) => {
      approvals.record(approval);
      ctx.setState({ allPendingApprovals: approvals.recomputeAll() }, SKIP);
    }),
    onBuf('worktree/updated', ({ worktree }, eventSeq) => {
      ctx.patchActiveSnap(worktree.taskId, (s) => ({ ...s, worktrees: upsertWorktree(s.worktrees, worktree) }));
      systemNotifications.onWorktreeUpdated(worktree, eventSeq);
    }),
    onBuf('queue/updated', ({ taskId, queue }) => ctx.hydrateQueuedMessages(taskId, queue)),
    onBuf('seatPlan/updated', ({ taskId, seatId, plan }, eventSeq) => seatPlans.apply(c, taskId, seatId, plan, eventSeq)),
    onBuf('sessionHint/updated', (payload, eventSeq) =>
      activeTask.applyProjection(c, { kind: 'sessionHint/updated', eventSeq, ...payload }),
    ),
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
    onBuf('activity/updated', (payload, eventSeq) => activeTask.applyProjection(c, { kind: 'activity/updated', eventSeq, ...payload })),
    onBuf('turn/item', (item) => {
      streams.applyTurnItem(item);
    }),
    onBuf('engine/event', ({ taskId, seatId, event }) => {
      if (!agyCatalogRefreshed && event.type === 'session_ready' && event.backend === 'antigravity') {
        agyCatalogRefreshed = true;
        void refreshModels(ctx, c, 'antigravity', gen).then((ok) => {
          agyCatalogRefreshed = ok;
        });
      }
      streams.applyEngineEvent(taskId, seatId, event);
    }),
    c.on('taskSummary/updated', ({ taskId, summary }, eventSeq) => {
      if (taskList.applySummary(c, taskId, summary, eventSeq)) {
        taskSeen.onTaskSummaryUpdated(taskId, summary);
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
  return () => {
    for (const unsub of unsubs) unsub();
  };
}
