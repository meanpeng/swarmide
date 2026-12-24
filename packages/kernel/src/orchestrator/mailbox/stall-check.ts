import { DECISION_GATE_KINDS, isHostInterruptedStatusReason, type EngineSessionId, type TaskId } from '@swarmide/shared';
import type { OrchestratorContext } from '../context';

export interface StallCheckDeps {
  readonly checks: { hasPreflight(taskId: TaskId): boolean };
  readonly sessions: { hasBackgroundTasks(id: EngineSessionId): boolean };
}

/**
 * "Nobody is working" (docs/ORCHESTRATION_REBUILD.md §5), derived from state only: the task is active, no seat is
 * running, queued or awaiting approval, no mail or user card is pending, yet assignments are still open. The lead
 * is told once per distinct set of open work; there is no counter and no escalation to the user.
 */
export function checkStall(ctx: OrchestratorContext, deps: StallCheckDeps, taskId: TaskId, drainQueue: () => void): void {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId);
  if (!task || task.status !== 'active' || deps.checks.hasPreflight(taskId)) return;
  const seats = store.tasks.listSeats(taskId).filter((s) => s.lifecycle === 'active');
  const lead = seats.find((s) => s.id === task.leadSeatId);
  if (lead && isHostInterruptedStatusReason(lead.statusReason)) return;
  if (
    seats.some(
      (s) =>
        s.runtime === 'quota_blocked' ||
        s.runtime === 'running' ||
        s.runtime === 'queued' ||
        s.runtime === 'awaiting_approval' ||
        (s.currentSessionId && deps.sessions.hasBackgroundTasks(s.currentSessionId)),
    )
  )
    return;
  if (
    store.board.pendingDeliveryCount(taskId) > 0 ||
    store.workflow.pendingApprovals(taskId).length > 0 ||
    store.gates.pendingGates(taskId, DECISION_GATE_KINDS).length > 0
  )
    return;

  const activeSeatIds = new Set(seats.map((s) => s.id));
  const open = store.workflow
    .assignmentsOf(taskId)
    .filter(
      (a) =>
        activeSeatIds.has(a.seatId) &&
        (a.state === 'working' ||
          a.state === 'verifying' ||
          a.state === 'in_review' ||
          a.state === 'changes_requested' ||
          a.state === 'arbitrating'),
    );
  if (!open.length) return;
  const pendingWork = JSON.stringify(open.map((a) => [a.id, a.state, a.reviewRound, a.updatedAt]));
  if ((store.board.lastSystemEvent(taskId, 'stall')?.payload as { pendingWork?: string } | null)?.pendingWork === pendingWork) return;
  const ev = store.tx(() => {
    const e = store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: `[无人在干活] 当前没有成员在执行或等待审批，仍有 ${open.length} 项派工单未结：${open.map((a) => `${a.id}（${a.state}）`).join('、')}。请主控核实并安排下一步。`,
      payload: { type: 'stall', stage: 1, pendingWork },
      createdAt: ctx.now(),
    });
    store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
    return store.board.getEvent(taskId, e.seq)!;
  });
  ctx.emit('board/appended', { event: ev });
  drainQueue();
}
