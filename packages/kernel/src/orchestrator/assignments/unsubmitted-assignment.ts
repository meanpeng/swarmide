import type { AssignmentId, Seat, SeatId, TaskId } from '@swarmide/shared';
import { KernelError } from '../../errors';
import { fromSnapshotOf, type OrchestratorContext } from '../context';

export function resolveAssignmentCheckers(ctx: OrchestratorContext, taskId: TaskId, author: SeatId, handles: string[]): Seat[] {
  const ids = handles.length
    ? handles.map((handle) => ctx.resolveTargetSeat(taskId, handle).id)
    : ctx.store.tasks.checkersOf(taskId, author);
  return [...new Set(ids)]
    .map((id) => ctx.store.tasks.getSeat(taskId, id))
    .filter((seat): seat is Seat => seat?.lifecycle === 'active' && seat.id !== author);
}

/** `cancel` carries the lead's reason (trimmed, non-empty); `bind` the reviewer handles to add. */
export type UnsubmittedChange = { action: 'cancel'; reason: string } | { action: 'bind'; checkers: string[] };

/** The caller holds the author's submission lock. The synchronous transaction shares the mailbox's delivery state. */
export function changeUnsubmittedAssignment(
  ctx: OrchestratorContext,
  taskId: TaskId,
  lead: Seat,
  id: AssignmentId,
  change: UnsubmittedChange,
) {
  const { store } = ctx;
  const { event, receipt } = store.tx(() => {
    const task = store.tasks.getTask(taskId);
    if (!task || (task.status !== 'active' && task.status !== 'paused')) throw new KernelError('conflict', '任务已结束');
    const currentLead = store.tasks.getSeat(taskId, lead.id);
    if (task.leadSeatId !== lead.id || currentLead?.role !== 'lead' || currentLead.lifecycle !== 'active') {
      throw new KernelError('bad_request', '只有本任务在岗主控可以修改派工单');
    }
    const assignment = store.workflow.getAssignment(taskId, id);
    if (!assignment) throw new KernelError('not_found', '任务中没有该派工单');
    if (
      assignment.deliverySha !== null ||
      assignment.reviewRound > 0 ||
      store.board.hasAssignmentCandidate(taskId, id) ||
      store.workflow.verdicts(taskId, id).length
    ) {
      throw new KernelError('conflict', '该派工已有候选或审查历史，不能撤单或补绑审查人');
    }
    if (assignment.state !== 'working') throw new KernelError('conflict', `派工单当前为 ${assignment.state}，仅可修改 working 派工`);

    const refs = store.board.assignmentEventRefs(taskId, id, 0);
    const from = { kind: 'seat', seatId: currentLead.id } as const;
    const base = { taskId, kind: 'system' as const, from, fromSnapshot: fromSnapshotOf(currentLead), refs, createdAt: ctx.now() };
    if (change.action === 'cancel') {
      const { reason } = change;
      const deliveries = store.board
        .deliveriesFor(taskId, assignment.seatId, ['pending', 'delivered', 'consumed', 'unknown_outcome'])
        .filter((delivery) => refs.includes(delivery.seq));
      if (deliveries.some(({ state }) => state === 'delivered' || state === 'unknown_outcome')) {
        throw new KernelError('conflict', '该单派工消息正在投递或投递结果未知，请先等成员回合收口');
      }
      if (deliveries.some(({ state }) => state === 'consumed') && store.tasks.getSeat(taskId, assignment.seatId)?.runtime !== 'idle') {
        throw new KernelError('conflict', '成员已收到该单且尚未空闲，请等待成员回合收口');
      }
      store.workflow.updateAssignment(taskId, id, { state: 'cancelled' }, base.createdAt);
      for (const delivery of deliveries.filter(({ state }) => state === 'pending')) {
        store.board.removePendingDelivery(taskId, delivery.seq, assignment.seatId);
      }
      const fact = store.board.appendEvent({
        ...base,
        body: `主控撤销派工「${assignment.title}」。${reason}`,
        payload: { type: 'assignment_cancelled', assignmentId: id, seatId: assignment.seatId, reason },
      });
      return { event: store.board.getEvent(taskId, fact.seq)!, receipt: { assignmentId: id, state: 'cancelled' as const, seq: fact.seq } };
    }
    if (store.tasks.getSeat(taskId, assignment.seatId)?.lifecycle !== 'active') throw new KernelError('conflict', '作者已不在岗');
    const checkers = resolveAssignmentCheckers(ctx, taskId, assignment.seatId, change.checkers);
    if (!checkers.length) throw new KernelError('bad_request', '请指定至少一名在岗的独立审查人');
    const ids = [...new Set([...assignment.checkerSeatIds, ...checkers.map((seat) => seat.id)])];
    store.workflow.setAssignmentCheckers(taskId, id, ids);
    store.workflow.updateAssignment(taskId, id, {}, base.createdAt);
    const handles = ids.map((checker) => store.tasks.getSeat(taskId, checker)!.handle);
    const fact = store.board.appendEvent({
      ...base,
      body: `主控为派工「${assignment.title}」绑定审查人 ${handles.map((handle) => '@' + handle).join('、')}。`,
      payload: { type: 'assignment_checkers_bound', assignmentId: id, seatId: assignment.seatId, checkerSeatIds: ids },
    });
    return {
      event: store.board.getEvent(taskId, fact.seq)!,
      receipt: { assignmentId: id, state: 'working' as const, seq: fact.seq, checkers: handles },
    };
  });
  ctx.emit('board/appended', { event });
  ctx.drainQueue();
  return receipt;
}
