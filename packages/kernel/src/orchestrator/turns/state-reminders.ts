import type { AssignmentId, BoardRecord, Seat, TaskId } from '@swarmide/shared';
import type { OrchestratorContext } from '../context';

/**
 * State-derived reminders at turn end (docs/ORCHESTRATION_REBUILD.md §5). They read only assignment, seat, delivery
 * and board-event state: no tool steps, logs or message text.
 */
const OPEN_FOR_AUTHOR: ReadonlySet<string> = new Set(['working', 'changes_requested']);

/** Requests from this seat that still await a result (pending or claimed). */
function pendingCommandRequests(ctx: OrchestratorContext, taskId: TaskId, seatId: string): number {
  const answered = new Set(ctx.store.execution.kernelEventsOfType(taskId, 'command_response').map((e) => String(e.payload.requestId)));
  return ctx.store.execution
    .kernelEventsOfType(taskId, 'command_request')
    .filter((e) => e.payload.seatId === seatId && !answered.has(String(e.payload.requestId))).length;
}

/**
 * "Member stopped without delivering": a member's turn ended for good (not interrupted, not retried, not a quota
 * stop), assignments of its are still `working` / `changes_requested`, the turn produced no submit, handoff or
 * question, and no mail is waiting to wake the member again. A member whose turn failed for good (`runtime=failed`)
 * is always reported: nothing will wake it. Appends the fact for the lead inside the caller's transaction and
 * returns it, or null.
 */
export function memberStoppedReminder(
  ctx: OrchestratorContext,
  seat: Seat,
  turnStartedAt: number,
  stopReason: string,
  reason: string | null,
): BoardRecord | null {
  const { store } = ctx;
  const task = store.tasks.getTask(seat.taskId);
  if (!task || task.status !== 'active' || seat.role !== 'member' || seat.lifecycle !== 'active') return null;
  const failed = stopReason === 'error';
  const open = store.workflow.assignmentsOf(seat.taskId, seat.id).filter((a) => OPEN_FOR_AUTHOR.has(a.state));
  if (!failed) {
    if (!open.length) return null;
    const since = (kind: string) =>
      store.execution.seatEventsOfKind(seat.taskId, seat.id, kind).filter((e) => e.createdAt >= turnStartedAt);
    // A question counts only while it is still open: a long turn may ask early, get the answer, and stop much later.
    const openQuestions = new Set(store.gates.pendingGates(seat.taskId, ['ask_user']).map((g) => g.seq));
    if (
      since('review_request').length ||
      since('handoff').length ||
      since('gate').some((e) => e.payload?.type === 'ask_user' && openQuestions.has(e.seq as never))
    )
      return null;
    if (store.board.deliveriesFor(seat.taskId, seat.id, ['pending']).length) return null;
  }
  const pending = pendingCommandRequests(ctx, seat.taskId, seat.id);
  const ids = open.map((a) => a.id as AssignmentId);
  const body = [
    failed
      ? `@${seat.handle} 执行失败并已停下：${reason ?? '未知原因'}。${open.length ? `名下派工单 ${open.map((a) => `${a.id}（${a.title}）`).join('、')} 仍未交付。` : ''}`
      : `@${seat.handle} 的回合已结束${reason ? `（${reason}）` : ''}，但派工单 ${open.map((a) => `${a.id}（${a.title}，${a.state}）`).join('、')} 仍未交付。`,
    pending ? `该成员还有 ${pending} 条命令申请等你处理（respond_command）。` : '',
    '请决定下一步：定向追问、换模型（switch_model）、或通过仲裁/重新派活改派。',
  ]
    .filter(Boolean)
    .join('\n');
  const ev = store.board.appendEvent({
    taskId: seat.taskId,
    kind: 'system',
    from: { kind: 'kernel' },
    body,
    payload: { type: 'member_stopped', seatId: seat.id, assignmentIds: ids, stopReason, reason, pendingCommandRequests: pending },
    createdAt: ctx.now(),
  });
  store.board.insertDelivery(seat.taskId, ev.seq, task.leadSeatId, 'lead');
  return store.board.getEvent(seat.taskId, ev.seq)!;
}
