import type { KernelClient, TaskId } from '@swarmide/shared';
import type { SwarmActions } from '../swarmTypes';
import { EMPTY_ACTIVE_TASK_PATCH, SKIP, TASK_NOT_CONNECTED_ERR, isSameModelRef } from '../sync/context';
import type { StoreParts } from '../sync/parts';
import { applySeatUpdateToCandidates, deriveCandidatesFromSeats, omitKey, saveDraftConfig, saveTimelineActivityModes, type DraftTaskConfig } from '../taskState';

/** Connection, task lifecycle, approvals, gate decisions, seat management and quota actions. */
export function createTaskActions(p: StoreParts) {
  const { ctx, approvals, taskList, activeTask, streams, notices } = p;
  const inFlightDecisions = new Map<string, Promise<unknown>>();

  const withActiveTask = async (fn: (c: KernelClient, tid: TaskId) => Promise<void>) => {
    if (ctx.state.client && ctx.state.activeTaskId) await fn(ctx.state.client, ctx.state.activeTaskId);
  };
  const refreshActiveSnapshot = () => activeTask.refreshActive();
  const refreshTaskList = () => taskList.refresh();
  const refreshBoth = async (onlyIfTaskId?: TaskId) => {
    if (!onlyIfTaskId || ctx.state.activeTaskId === onlyIfTaskId) await refreshActiveSnapshot();
    await refreshTaskList();
  };
  /** Dedupes concurrent clicks on the same gate decision into one request + refresh. */
  const runGateDecision = <R = void>(key: string, taskId: TaskId, call: (c: KernelClient) => Promise<R>): Promise<R> => {
    const existing = inFlightDecisions.get(key);
    if (existing) return existing as Promise<R>;
    const c = ctx.state.client;
    if (!c) return Promise.reject(new Error(TASK_NOT_CONNECTED_ERR));
    const run = (async () => {
      try {
        const result = await call(c);
        await refreshBoth(taskId);
        return result;
      } finally {
        inFlightDecisions.delete(key);
      }
    })();
    inFlightDecisions.set(key, run);
    return run;
  };

  const selectTask: SwarmActions['selectTask'] = async (taskId) => {
    const c = ctx.state.client;
    if (!c) return;
    ctx.setState(
      ctx.state.activeTaskId !== taskId
        ? { ...EMPTY_ACTIVE_TASK_PATCH, activeTaskId: taskId, primaryNav: 'task', switchingTask: true }
        : { activeTaskId: taskId, primaryNav: 'task' },
    );
    await activeTask.loadBundle(c, taskId);
  };

  return {
    retryConnection: async () => {
      if (typeof window !== 'undefined' && window.swarmDesktop) await window.swarmDesktop.retryKernel();
      await p.connect();
    },
    selectTask,
    refreshTaskList,
    refreshActiveSnapshot,
    createTask: async (opts) => {
      const c = ctx.state.client;
      if (!c) return null;
      const snap = await c.call('task/create', opts);
      const draftConfig: DraftTaskConfig = { projectDir: opts.projectDir, model: { ...opts.lead }, permission: opts.permission };
      saveDraftConfig(draftConfig);
      await refreshTaskList();
      ctx.recordSeatHandles(snap.task.id, snap.seats);
      ctx.setState({
        ...EMPTY_ACTIVE_TASK_PATCH, draftConfig, activeTaskId: snap.task.id, snapshot: snap,
        mentionCandidates: deriveCandidatesFromSeats(snap.task.id, snap.seats),
        switchingTask: false, primaryNav: 'task', centerTab: 'chat',
      }, { deferEmit: true });
      return snap;
    },
    renameTask: async (taskId, title) => {
      if (!ctx.state.client) return;
      await ctx.state.client.call('task/rename', { taskId, title });
      await refreshTaskList();
    },
    archiveTask: async (taskId) => {
      const c = ctx.state.client;
      if (!c) return;
      await c.call('task/archive', { taskId });
      await refreshTaskList();
      if (ctx.state.client !== c) return;
      const updated = ctx.state.tasks.filter((t) => t.id !== taskId);
      approvals.forgetTask(taskId);
      const nextModes = omitKey(ctx.state.timelineActivityModeByTask, taskId);
      if (nextModes !== ctx.state.timelineActivityModeByTask) saveTimelineActivityModes(nextModes);
      ctx.setState({
        tasks: updated,
        queuedMessagesByTask: omitKey(ctx.state.queuedMessagesByTask, taskId),
        liveStreamsByTask: omitKey(streams.drain(), taskId),
        timelineActivityModeByTask: nextModes,
        ...approvals.viewState(),
      });
      if (ctx.state.activeTaskId === taskId) {
        if (updated[0]) { ctx.setState({ drawerSeatId: null, inspectedTool: null }, SKIP); await selectTask(updated[0].id); }
        else ctx.setState({ ...EMPTY_ACTIVE_TASK_PATCH, activeTaskId: null });
      }
    },
    decideStaffing: async (taskId, proposalSeq, decision, rows) => {
      const c = ctx.state.client;
      if (!c || ctx.state.activeTaskId !== taskId) return;
      await c.call('staffing/decide', { taskId, proposalSeq, decision, rows });
      await activeTask.loadBundle(c, taskId);
      await refreshTaskList();
    },
    respondApproval: async (approvalId, decision) => {
      const c = ctx.state.client;
      if (!c) return;
      const payload = decision === 'deny'
        ? { decision: 'deny' as const, message: '用户拒绝了此操作' }
        : { decision: 'allow' as const, scope: decision === 'allow_session' ? ('session' as const) : ('once' as const) };
      const updated = await c.call('approval/respond', { approvalId, decision: payload });
      approvals.publishDecisions([updated]);
      await refreshBoth(updated.taskId);
    },
    respondApprovalBatch: async (approvalIds) => {
      const c = ctx.state.client;
      if (!c || !approvalIds.length) return [];
      const { results } = await c.call('approval/respondBatch', { approvalIds, decision: { decision: 'allow', scope: 'once' } });
      approvals.publishDecisions(results.flatMap((r) => (r.ok && r.approval ? [r.approval] : [])));
      await refreshBoth();
      return results;
    },
    answerAskUser: async (taskId, gateSeq, answer, selectedOption) => {
      await ctx.requireTaskClient(taskId).call('gate/answerAskUser', Array.isArray(answer) ? { taskId, gateSeq, answers: answer } : { taskId, gateSeq, answer, selectedOption });
    },
    pauseAskUserTimeout: async (taskId, gateSeq) => { await ctx.requireTaskClient(taskId).call('gate/pauseAskUserTimeout', { taskId, gateSeq }); },
    cancelAskUser: async (taskId, gateSeq) => { await ctx.requireTaskClient(taskId).call('gate/cancelAskUser', { taskId, gateSeq }); },
    decideReviewEscalation: (taskId, gateSeq, decision) =>
      runGateDecision(`esc:${taskId}:${gateSeq}:${decision}`, taskId, async (c) => { await c.call('review/decideEscalation', { taskId, gateSeq, decision }); }),
    decideRosterChange: (taskId, gateSeq, decision) =>
      runGateDecision(`roster:${taskId}:${gateSeq}:${decision}`, taskId, (c) => c.call('seat/decideRosterChange', { taskId, gateSeq, decision })),
    waitForQuotaReset: (taskId, gateSeq) =>
      runGateDecision(`quota:${taskId}:${gateSeq}:wait`, taskId, async (c) => { await c.call('gate/decideQuotaBlocked', { taskId, gateSeq, decision: 'wait' }); }),
    retrySeat: async (taskId, seatId) => { await ctx.requireTaskClient(taskId).call('seat/retry', { taskId, seatId }); },
    renameSeat: async (seatId, handle) => {
      const { c, tid } = ctx.requireActiveTask();
      const res = await c.call('seat/rename', { taskId: tid, seatId, handle });
      ctx.setState({ mentionCandidates: applySeatUpdateToCandidates(ctx.state.mentionCandidates, res.seat) }, SKIP);
      await refreshBoth();
      return { migratedExperiences: res.migratedExperiences };
    },
    dismissSeat: (seatId, discardUnmergedWork) =>
      withActiveTask(async (c, tid) => {
        const dismissed = await c.call('seat/dismiss', { taskId: tid, seatId, discardUnmergedWork });
        ctx.setState({ mentionCandidates: applySeatUpdateToCandidates(ctx.state.mentionCandidates, dismissed) }, SKIP);
        await refreshBoth();
      }),
    clearIdleSeats: async (seatIds) => {
      const { c, tid } = ctx.requireActiveTask();
      const result = await c.call('seat/clearIdleRoster', { taskId: tid, seatIds: [...seatIds] });
      ctx.setState({ mentionCandidates: result.removed.reduce(applySeatUpdateToCandidates, ctx.state.mentionCandidates) }, SKIP);
      if (ctx.state.activeTaskId === tid) await refreshBoth();
      return result;
    },
    stageSeatModel: (seatId, model) => {
      const seat = ctx.state.snapshot?.seats.find((s) => s.id === seatId);
      ctx.setState({
        pendingSeatModels: seat && isSameModelRef(seat.model, model)
          ? omitKey(ctx.state.pendingSeatModels, seatId)
          : { ...ctx.state.pendingSeatModels, [seatId]: { ...model } },
      });
    },
    setSeatModel: (seatId, model) =>
      withActiveTask(async (c, tid) => {
        await c.call('seat/setModel', { taskId: tid, seatId, model });
        const nextPending = omitKey(ctx.state.pendingSeatModels, seatId);
        if (nextPending !== ctx.state.pendingSeatModels) ctx.setState({ pendingSeatModels: nextPending }, SKIP);
        await refreshActiveSnapshot();
      }),
    setSeatPermission: (seatId, permission, confirmFullAccess) =>
      withActiveTask(async (c, tid) => { await c.call('seat/setPermission', { taskId: tid, seatId, permission, confirmFullAccess }); await refreshActiveSnapshot(); }),
    interruptSeat: (seatId) => withActiveTask(async (c, tid) => { await c.call('session/interrupt', { taskId: tid, seatId }); }),
    compactSeat: (seatId) =>
      withActiveTask(async (c, tid) => {
        const res = await c.call('session/compact', { taskId: tid, seatId });
        notices.push('info', res.mode === 'native' ? '已触发原生上下文压缩' : '已触发摘要接力压缩', tid);
        await refreshActiveSnapshot();
      }),
    resetSeatSession: (seatId) => withActiveTask(async (c, tid) => { await c.call('session/reset', { taskId: tid, seatId }); await refreshActiveSnapshot(); }),
    refreshQuotas: async () => { if (ctx.state.client) ctx.setState({ quotas: await ctx.state.client.call('quota/refresh', {}) }, SKIP); },
  } satisfies Partial<SwarmActions>;
}
