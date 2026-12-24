import { DEFAULT_APPROVAL_DENIAL } from '@swarmide/shared';
import type { KernelClient, TaskId } from '@swarmide/shared';
import type { SwarmActions } from '../swarmTypes';
import { EMPTY_ACTIVE_TASK_PATCH, SKIP, TASK_NOT_CONNECTED_ERR, isSameModelRef } from '../sync/context';
import type { StoreParts } from '../sync/parts';
import {
  activeSnapshot,
  omitKey,
  saveDraftConfig,
  saveIsolatedWorktreePref,
  saveTimelineActivityModes,
  type DraftTaskConfig,
} from '../taskState';

/** Connection, task lifecycle, approvals, gate decisions, seat management and quota actions. */
export function createTaskActions(p: StoreParts) {
  const { ctx, approvals, taskList, activeTask, streams, notices } = p;
  const inFlightDecisions = new Map<string, Promise<void>>();

  const withActiveTask = async (fn: (c: KernelClient, tid: TaskId) => Promise<void>) => {
    if (ctx.state.client && ctx.state.activeTaskId) await fn(ctx.state.client, ctx.state.activeTaskId);
  };
  const refreshActiveSnapshot = () => activeTask.refreshActive();
  const refreshTaskList = () => taskList.refresh();
  /** Concurrent clicks on the same gate share a single decision. */
  const runGateDecision = (key: string, call: (c: KernelClient) => Promise<void>) => {
    const existing = inFlightDecisions.get(key);
    if (existing) return existing;
    const c = ctx.state.client;
    if (!c) return Promise.reject(new Error(TASK_NOT_CONNECTED_ERR));
    const run = call(c).finally(() => inFlightDecisions.delete(key));
    inFlightDecisions.set(key, run);
    return run;
  };

  const selectTask: SwarmActions['selectTask'] = async (taskId) => {
    const c = ctx.state.client;
    if (!c) return;
    ctx.setState(
      ctx.state.activeTaskId !== taskId
        ? { ...EMPTY_ACTIVE_TASK_PATCH, activeTaskId: taskId, primaryNav: 'task', switchingTask: true }
        : { activeTaskId: taskId, primaryNav: 'task', switchingTask: !ctx.state.snapshot },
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
      if (ctx.state.client !== c) return null;
      const isolatedWorktree = Boolean(opts.projectDir && opts.isolatedWorktree);
      const draftConfig: DraftTaskConfig = {
        projectDir: opts.projectDir,
        model: { ...opts.lead },
        permission: opts.permission,
        isolatedWorktree,
      };
      saveDraftConfig(draftConfig);
      if (opts.projectDir) saveIsolatedWorktreePref(opts.projectDir, isolatedWorktree);
      ctx.recordSeatHandles(snap.task.id, snap.seats);
      ctx.setState(
        {
          ...EMPTY_ACTIVE_TASK_PATCH,
          draftConfig,
          activeTaskId: snap.task.id,
          snapshot: activeSnapshot(snap),
          seatPlans: p.seatPlans.hydrate(snap.task.id, snap.seatPlans, snap.asOfEventSeq, []),

          switchingTask: false,
          primaryNav: 'task',
          centerTab: 'chat',
        },
        { deferEmit: true },
      );
      return snap;
    },
    renameTask: async (taskId, title) => {
      if (!ctx.state.client) return;
      await ctx.state.client.call('task/rename', { taskId, title });
    },
    listArchivedTasks: async () => {
      const c = ctx.state.client;
      if (!c) throw new Error(TASK_NOT_CONNECTED_ERR);
      return (await c.call('task/list', { includeArchived: true })).filter((t) => t.status === 'archived');
    },
    unarchiveTask: async (taskId) => {
      const c = ctx.state.client;
      if (!c) throw new Error(TASK_NOT_CONNECTED_ERR);
      await c.call('task/unarchive', { taskId });
    },
    archiveTask: async (taskId) => {
      const c = ctx.state.client;
      if (!c) throw new Error(TASK_NOT_CONNECTED_ERR);
      await c.call('task/archive', { taskId });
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
        if (updated[0]) {
          ctx.setState({ drawerSeatId: null, inspectedTool: null }, SKIP);
          await selectTask(updated[0].id);
        } else ctx.setState({ ...EMPTY_ACTIVE_TASK_PATCH, activeTaskId: null });
      }
    },
    decideStaffing: async (taskId, proposalSeq, decision, rows) => {
      const c = ctx.state.client;
      if (!c || ctx.state.activeTaskId !== taskId) return;
      await c.call('staffing/decide', { taskId, proposalSeq, decision, rows });
    },
    respondApproval: async (approvalId, decision, reason) => {
      const c = ctx.state.client;
      if (!c) return;
      const payload =
        decision === 'deny'
          ? { decision: 'deny' as const, message: reason?.trim() || DEFAULT_APPROVAL_DENIAL }
          : { decision: 'allow' as const, scope: decision === 'allow_session' ? ('session' as const) : ('once' as const) };
      const updated = await c.call('approval/respond', { approvalId, decision: payload });
      if (ctx.state.client === c) approvals.publishDecisions([updated]);
    },
    respondApprovalBatch: async (approvalIds) => {
      const c = ctx.state.client;
      if (!c || !approvalIds.length) return [];
      const { results } = await c.call('approval/respondBatch', { approvalIds, decision: { decision: 'allow', scope: 'once' } });
      if (ctx.state.client === c) approvals.publishDecisions(results.flatMap((r) => (r.ok && r.approval ? [r.approval] : [])));
      return results;
    },
    answerAskUser: async (taskId, gateSeq, answers) => {
      await ctx.requireTaskClient(taskId).call('gate/answerAskUser', { taskId, gateSeq, answers });
    },
    pauseAskUserTimeout: async (taskId, gateSeq) => {
      await ctx.requireTaskClient(taskId).call('gate/pauseAskUserTimeout', { taskId, gateSeq });
    },
    cancelAskUser: async (taskId, gateSeq) => {
      await ctx.requireTaskClient(taskId).call('gate/cancelAskUser', { taskId, gateSeq });
    },
    decideReviewEscalation: (taskId, gateSeq, decision) =>
      runGateDecision(`esc:${taskId}:${gateSeq}:${decision}`, async (c) => {
        await c.call('review/decideEscalation', { taskId, gateSeq, decision });
      }),
    waitForQuotaReset: (taskId, gateSeq) =>
      runGateDecision(`quota:${taskId}:${gateSeq}:wait`, async (c) => {
        await c.call('gate/decideQuotaBlocked', { taskId, gateSeq, decision: 'wait' });
      }),
    retrySeat: async (taskId, seatId) => {
      await ctx.requireTaskClient(taskId).call('seat/retry', { taskId, seatId });
    },
    renameSeat: async (seatId, handle) => {
      const { c, tid } = ctx.requireActiveTask();
      await c.call('seat/rename', { taskId: tid, seatId, handle });
    },
    dismissSeat: (seatId, discardUnmergedWork) =>
      withActiveTask(async (c, tid) => {
        await c.call('seat/dismiss', { taskId: tid, seatId, discardUnmergedWork });
      }),
    clearIdleSeats: async (seatIds) => {
      const { c, tid } = ctx.requireActiveTask();
      return c.call('seat/clearIdleRoster', { taskId: tid, seatIds: [...seatIds] });
    },
    stageSeatModel: (seatId, model) => {
      const seat = ctx.state.snapshot?.seats.find((s) => s.id === seatId);
      ctx.setState({
        pendingSeatModels:
          seat && isSameModelRef(seat.model, model)
            ? omitKey(ctx.state.pendingSeatModels, seatId)
            : { ...ctx.state.pendingSeatModels, [seatId]: { ...model } },
      });
    },
    setSeatModel: (seatId, model) =>
      withActiveTask(async (c, tid) => {
        await c.call('seat/setModel', { taskId: tid, seatId, model });
        const nextPending = omitKey(ctx.state.pendingSeatModels, seatId);
        if (nextPending !== ctx.state.pendingSeatModels) ctx.setState({ pendingSeatModels: nextPending }, SKIP);
      }),
    setSeatPermission: (seatId, permission, confirmFullAccess) =>
      withActiveTask(async (c, tid) => {
        await c.call('seat/setPermission', { taskId: tid, seatId, permission, confirmFullAccess });
      }),
    interruptSeat: (seatId) =>
      withActiveTask(async (c, tid) => {
        await c.call('session/interrupt', { taskId: tid, seatId });
      }),
    compactSeat: (seatId) =>
      withActiveTask(async (c, tid) => {
        const res = await c.call('session/compact', { taskId: tid, seatId });
        // A native compaction shows its own progress and result.
        if (res.mode === 'summary_relay') notices.push('info', '原会话无法压缩，已换新会话：下一条消息只带近期进展摘要', tid);
      }),
    resetSeatSession: (seatId) =>
      withActiveTask(async (c, tid) => {
        await c.call('session/reset', { taskId: tid, seatId });
      }),
    refreshQuotas: async () => {
      if (ctx.state.client) ctx.setState({ quotas: await ctx.state.client.call('quota/refresh', {}) }, SKIP);
    },
  } satisfies Partial<SwarmActions>;
}
