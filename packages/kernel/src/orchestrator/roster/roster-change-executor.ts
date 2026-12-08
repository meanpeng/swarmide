import type { StoredRosterChangeGate } from '../../util/roster-gate';
import type {
  BoardRecord, BoardSeq, RosterChangeDecisionResult,
  RosterChangePlanItem, Seat, SeatId, Task, TaskId,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import { resolveRepoKey } from '../../experience/repo-key';
import { emitSeat, emitTask, isLeadFullAccess, requireTask } from '../context';
import { verifyRosterChangeFingerprints } from './roster-change';
import {
  applyRosterChangeInTx, type AppliedExecution, type RosterChangeExecutorDeps,
  type RosterChangeOpsPort, type RosterChangePlan,
} from './roster-change-apply';

export type { RosterChangeExecutorDeps, RosterChangeOpsPort, RosterChangePlan };

type ValidationOutcome =
  | { kind: 'ok'; task: Task; gp: StoredRosterChangeGate | null; copiesBySourceSeat: Map<SeatId, Seat[]>; runningSeatIds: Set<SeatId> }
  | { kind: 'stale'; reason: string }
  | { kind: 'idempotent'; result: RosterChangeDecisionResult };

interface ExecutionHolds {
  seatsToRetire: Array<{ seat: Seat; discardUnmergedWork: boolean }>;
  patchedHoldSeatIds: Set<SeatId>;
}

/** Step 1 (validate): Zero-await synchronous validation of task, gate CAS, fingerprints, affected seats, and busy state. */
function validateRosterChangeExecution(
  exec: RosterChangeExecutorDeps,
  taskId: TaskId,
  gateSeq: BoardSeq | null,
  plan: RosterChangePlan,
  patchItems: readonly RosterChangePlanItem[],
  dismissItems: readonly RosterChangePlanItem[],
): ValidationOutcome {
  const { store } = exec.ctx;
  const task = store.tasks.getTask(taskId);
  if (!task || task.status === 'archived' || task.status === 'completed') {
    return { kind: 'stale', reason: `任务已${!task ? '不存在' : task.status === 'archived' ? '归档' : '完成'}` };
  }
  if (gateSeq === null && !isLeadFullAccess(store, taskId)) {
    throw new KernelError('conflict', '主控完全放行已关闭，变更未执行；请通过 roster_change 审批流程重新提议');
  }

  let gp: StoredRosterChangeGate | null = null;
  if (gateSeq !== null) {
    const curGate = store.gates.getGateEvent(taskId, gateSeq);
    gp = (curGate?.payload as StoredRosterChangeGate | null) ?? null;
    if (!curGate || gp?.type !== 'roster_change') throw new KernelError('not_found', `roster_change gate #${gateSeq} not found`);
    if (gp.status === 'approved' && typeof gp.receiptSeq === 'number') {
      return {
        kind: 'idempotent',
        result: { gateSeq, status: 'approved', receiptSeq: gp.receiptSeq, ...(typeof gp.auditSeq === 'number' ? { auditSeq: gp.auditSeq } : {}) },
      };
    }
    if (gp.status === 'superseded') throw new KernelError('conflict', gp.resolution ?? `成员变更提议 #${gateSeq} 已失效`);
    if (gp.status !== 'pending') throw new KernelError('conflict', `成员变更提议 #${gateSeq} 已处理（${gp.status}）`);
  }

  const recomputeAffected = (item: RosterChangePlanItem) => {
    const curSeat = store.tasks.getSeat(taskId, item.seatId);
    if (!curSeat) return [];
    return exec.workspaceSync.computeAffectedTasksForPlan(task, curSeat, item.kind === 'patch' && item.patch?.ephemeral === false);
  };
  const drift = verifyRosterChangeFingerprints(
    store, task, plan.fingerprints, plan.items, (dir, h) => exec.state.isHandleClaimed(dir, h), recomputeAffected,
  );
  if (drift) return { kind: 'stale', reason: drift };

  const copiesBySourceSeat = new Map<SeatId, Seat[]>();
  const runningSeatIds = new Set<SeatId>();
  for (const item of patchItems) {
    const cur = store.tasks.getSeat(taskId, item.seatId)!;
    if (item.patch?.charter || item.patch?.permission || item.patch?.model) {
      const busy = exec.seatOps.seatBusyReason(cur);
      if (busy) {
        const charterOnly = Boolean(item.patch.charter && !item.patch.permission && !item.patch.model);
        const canApplyWhileActive = charterOnly && cur.lifecycle === 'active'
          && !exec.deps.assignments.isAssigning(cur.id)
          && !exec.deps.checks.hasPreflight(cur.taskId, cur.id)
          && !exec.deps.sessions.hasOpeningSession(cur.id)
          && !exec.deps.sessions.hasActiveContextAction(cur.id);
        if (!canApplyWhileActive) throw new KernelError('conflict', `成员 @${cur.handle} 当前${busy}，请待其空闲后再批准`);
        if (cur.runtime === 'running' || cur.runtime === 'awaiting_approval' || exec.deps.turns.has(cur.id)) {
          runningSeatIds.add(cur.id);
        }
      }
    }
  }
  for (const item of dismissItems) {
    const cur = store.tasks.getSeat(taskId, item.seatId)!;
    const busy = exec.seatOps.outstandingWorkReason(taskId, cur.id);
    if (busy) throw new KernelError('conflict', `成员 @${cur.handle} ${busy}，请先结案或等待空闲后再${item.dismiss?.mergeIntoHandle ? '合并' : '解雇'}`);
    const copies = store.tasks.activeSeatsForMember(cur.memberId).filter((copy) => copy.taskId !== taskId);
    for (const copy of copies) {
      const cb = exec.seatOps.outstandingWorkReason(copy.taskId, copy.id);
      if (cb) throw new KernelError('conflict', `其他任务「${store.tasks.getTask(copy.taskId)?.title ?? copy.taskId}」中的 @${cur.handle} ${cb}，无法执行工作区${item.dismiss?.mergeIntoHandle ? '合并' : '解雇'}`);
    }
    copiesBySourceSeat.set(cur.id, copies);
    if (item.dismiss?.mergeIntoSeatId) {
      const tgt = store.tasks.getSeat(taskId, item.dismiss.mergeIntoSeatId)!;
      const tb = exec.seatOps.outstandingWorkReason(taskId, tgt.id);
      if (tb) throw new KernelError('conflict', `合并目标 @${tgt.handle} ${tb}，请先结案或等待空闲后再合并`);
      if (task.projectDir && !tgt.ephemeral) {
        for (const copy of store.tasks.activeSeatsForMember(tgt.memberId).filter((copy) => copy.taskId !== taskId)) {
          const tcb = exec.seatOps.outstandingWorkReason(copy.taskId, copy.id);
          if (tcb) throw new KernelError('conflict', `其他任务「${store.tasks.getTask(copy.taskId)?.title ?? copy.taskId}」中的合并目标 @${tgt.handle} ${tcb}，无法合并`);
        }
      }
    }
  }
  return { kind: 'ok', task, gp, copiesBySourceSeat, runningSeatIds };
}

/** Step 2 (plan): Collect hold sets, acquire retiring locks, and run non-destructive worktree & repoKey pre-checks. */
function collectExecutionHolds(
  exec: RosterChangeExecutorDeps,
  taskId: TaskId,
  patchItems: readonly RosterChangePlanItem[],
  dismissItems: readonly RosterChangePlanItem[],
  copiesBySourceSeat: ReadonlyMap<SeatId, Seat[]>,
  runningSeatIds: ReadonlySet<SeatId>,
): ExecutionHolds {
  const { store } = exec.ctx;
  const seatsToRetire: Array<{ seat: Seat; discardUnmergedWork: boolean }> = [];
  for (const item of dismissItems) {
    const cur = store.tasks.getSeat(taskId, item.seatId)!;
    seatsToRetire.push({ seat: cur, discardUnmergedWork: item.dismiss?.discardUnmergedWork === true });
    for (const copy of copiesBySourceSeat.get(cur.id) ?? []) {
      seatsToRetire.push({ seat: copy, discardUnmergedWork: false });
    }
  }
  const patchedHoldSeatIds = new Set<SeatId>();
  for (const item of patchItems) {
    if ((item.patch?.charter || item.patch?.permission || item.patch?.model) && !runningSeatIds.has(item.seatId)) {
      patchedHoldSeatIds.add(item.seatId);
    }
  }
  for (const { seat } of seatsToRetire) exec.state.retiring.add(seat.id);
  for (const sid of patchedHoldSeatIds) exec.state.retiring.add(sid);
  return { seatsToRetire, patchedHoldSeatIds };
}

async function runPreChecks(
  exec: RosterChangeExecutorDeps,
  task: Task,
  seatsToRetire: readonly { seat: Seat; discardUnmergedWork: boolean }[],
): Promise<string | null> {
  for (const { seat, discardUnmergedWork } of seatsToRetire) {
    await exec.ctx.worktrees.assertRemovableWorktree(seat.taskId, seat.id, { discardUnmergedWork });
  }
  return task.projectDir ? await resolveRepoKey(task.projectDir) : null;
}

/** Step 4a (publish teardown): Close sessions/terminals and remove worktrees while retired seats stay held. */
async function teardownPostCommit(
  exec: RosterChangeExecutorDeps,
  taskId: TaskId,
  applied: AppliedExecution,
  seatsToRetire: readonly { seat: Seat; discardUnmergedWork: boolean }[],
  patchedHoldSeatIds: ReadonlySet<SeatId>,
): Promise<void> {
  const { store } = exec.ctx;
  for (const sid of applied.seatsToRevoke) {
    const s = store.tasks.findSeatAnyTask(sid);
    if (s) void exec.deps.checks.cancel(s.taskId, sid);
    exec.deps.sessions.revokeSeatMcp(sid);
    exec.deps.turns.delete(sid);
  }
  // Close invalidated old sessions of revised seats BEFORE retiring teardown (while held in `state.retiring`),
  // so revised seats never run on stale system prompts and never get interrupted by later retiring I/O.
  for (const entry of applied.sessionsToClosePostCommit) {
    await exec.deps.sessions.closeSession(entry.sessionId).catch(() => undefined);
  }
  for (const { seatId, model } of applied.modelChangedSeats) {
    exec.deps.gates.resolveQuotaGatesOfSeat(taskId, seatId, 'switched', model);
  }
  const retiringIds = new Set(seatsToRetire.map((r) => r.seat.id));
  let releasedPatched = false;
  for (const sid of patchedHoldSeatIds) {
    if (!retiringIds.has(sid)) {
      exec.state.retiring.delete(sid);
      emitSeat(exec.ctx, taskId, sid);
      releasedPatched = true;
    }
  }
  if (releasedPatched) exec.ctx.drainQueue();

  for (const { seat, oldSessionId, worktreePath, discardUnmergedWork } of applied.retireCleanupTasks) {
    await exec.deps.terminals.closeSeat(seat.taskId, seat.id).catch(() => undefined);
    if (oldSessionId) await exec.deps.sessions.closeSession(oldSessionId).catch(() => undefined);
    if (worktreePath) {
      try {
        await exec.ctx.worktrees.removeSeatWorktree(seat.taskId, seat.id, { discardUnmergedWork });
        store.runtime.deletePendingWorktreeCleanup(worktreePath);
        const wt = store.runtime.worktreeByPath(worktreePath);
        if (wt) exec.ctx.emit('worktree/updated', { worktree: wt });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        store.runtime.recordPendingWorktreeCleanupError(worktreePath, msg, exec.ctx.now());
        exec.ctx.emit('kernel/notice', {
          level: 'warn',
          message: `成员 @${seat.handle} 已退场，但清理其工作树失败（归档任务或重启时可重试）：${msg}`,
          taskId: seat.taskId,
        });
      }
    }
  }
}

/** Step 4b (publish events): Emit RPC events, publish experience mirrors, and drain queue. */
async function publishAppliedEvents(
  exec: RosterChangeExecutorDeps,
  taskId: TaskId,
  gateSeq: BoardSeq | null,
  applied: AppliedExecution,
): Promise<void> {
  const { store } = exec.ctx;
  for (const seq of applied.supersededOtherGates) exec.deps.gates.emitGateUpdated(taskId, seq);
  if (gateSeq !== null) exec.deps.gates.emitGateUpdated(taskId, gateSeq);
  for (const { taskId: tid, seatId: sid } of applied.emittedSeats.values()) emitSeat(exec.ctx, tid, sid);
  for (const tid of applied.emittedTasks) emitTask(exec.ctx, tid);
  for (const { taskId: tid, seq } of applied.appendedEvents) {
    const ev = store.board.getEvent(tid, seq);
    if (ev) exec.ctx.emit('board/appended', { event: ev });
  }
  for (const m of applied.experienceMerges) await exec.deps.experience.publishSeatMerge(m.dirs, m.sourceHandle, m.targetHandle, taskId);
  exec.ctx.drainQueue();
}

export async function executeRosterChangePlan(
  exec: RosterChangeExecutorDeps,
  taskId: TaskId,
  gateSeq: BoardSeq | null,
  plan: RosterChangePlan,
  actor: 'user' | 'lead',
): Promise<RosterChangeDecisionResult> {
  const { store } = exec.ctx;
  const initTask = requireTask(store, taskId);
  const actorLabel = actor === 'lead' ? '主控' : '用户';

  return exec.state.withRosterLocks(initTask.projectDir, taskId, plan.lockHandles, async () => {
    const failStale = (reason: string): RosterChangeDecisionResult => {
      if (gateSeq === null) throw new KernelError('conflict', reason);
      const now = exec.ctx.now();
      const curGate = store.gates.getGateEvent(taskId, gateSeq)!;
      const curGp = curGate.payload as StoredRosterChangeGate;
      const curTask = store.tasks.getTask(taskId)!;
      let receipt!: BoardRecord;
      store.tx(() => {
        receipt = store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: `成员变更提议 #${gateSeq} 已失效（${reason}），未执行任何更改；请重新核对成员状态后再提议。`,
          refs: [gateSeq], payload: { type: 'roster_change_decision', gateSeq, decision: 'superseded', reason }, createdAt: now,
        });
        if (curTask.status !== 'archived') store.board.insertDelivery(taskId, receipt.seq, curTask.leadSeatId, 'lead');
        store.gates.updatePayload(taskId, gateSeq, { ...curGp, status: 'superseded', resolution: reason, decidedAt: now, receiptSeq: receipt.seq });
        store.tasks.touchTask(taskId, now);
      });
      exec.deps.gates.emitGateUpdated(taskId, gateSeq);
      exec.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
      exec.ctx.drainQueue();
      return { gateSeq, status: 'superseded', receiptSeq: receipt.seq, reason };
    };

    const patchItems = plan.items.filter((it) => it.kind === 'patch');
    const dismissItems = plan.items.filter((it) => it.kind === 'dismiss');

    // 1. Initial lock-protected validation (direct permission, CAS fingerprints & affected cross-task seats, busy/outstanding work).
    const initial = validateRosterChangeExecution(exec, taskId, gateSeq, plan, patchItems, dismissItems);
    if (initial.kind === 'idempotent') return initial.result;
    if (initial.kind === 'stale') return failStale(initial.reason);

    // 2. Non-destructive worktree pre-check across ALL seats to retire BEFORE any mutation or destructive teardown.
    const { seatsToRetire, patchedHoldSeatIds } = collectExecutionHolds(exec, taskId, patchItems, dismissItems, initial.copiesBySourceSeat, initial.runningSeatIds);
    let committed = false;
    const now = exec.ctx.now();
    let applied!: AppliedExecution;

    try {
      const preResolvedRepoKey = await runPreChecks(exec, initial.task, seatsToRetire);

      // 3. Final synchronous re-validation immediately before SQLite tx (ZERO awaits between here and commit!).
      const finalCheck = validateRosterChangeExecution(exec, taskId, gateSeq, plan, patchItems, dismissItems);
      if (finalCheck.kind === 'idempotent') return finalCheck.result;
      if (finalCheck.kind === 'stale') return failStale(finalCheck.reason);

      // 4. Single atomic SQLite transaction committing all DB mutations, audit event & gate resolution.
      applied = applyRosterChangeInTx(exec, {
        taskId, liveTask: finalCheck.task, gateSeq, gp: finalCheck.gp, plan, patchItems, dismissItems,
        copiesBySourceSeat: finalCheck.copiesBySourceSeat, preResolvedRepoKey, actor, actorLabel,
        runningSeatIds: finalCheck.runningSeatIds, now,
      });
      committed = true;

      // 5. Post-commit teardown & cleanup (sessions, terminals, retryable worktrees).
      await teardownPostCommit(exec, taskId, applied, seatsToRetire, patchedHoldSeatIds);
    } finally {
      for (const { seat } of seatsToRetire) exec.state.retiring.delete(seat.id);
      for (const sid of patchedHoldSeatIds) exec.state.retiring.delete(sid);
      if (!committed) exec.ctx.drainQueue();
    }

    // 6. Emit events, refresh mirrors & drain queue.
    await publishAppliedEvents(exec, taskId, gateSeq, applied);
    return {
      gateSeq: gateSeq ?? applied.auditEv.seq,
      status: 'approved',
      receiptSeq: applied.receiptSeq ?? applied.auditEv.seq,
      auditSeq: applied.auditEv.seq,
      applied: applied.applied,
    };
  });
}
