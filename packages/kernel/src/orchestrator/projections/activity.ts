import type { Assignment, EngineSessionId, SeatId, TaskActivityState, TaskActivityView, TaskId, TaskWait } from '@swarmide/shared';
import type { Store } from '../../db/store';
import type { ActivitySeat } from '../../db/task-seat-repo';
import { isLiveRuntime } from '../../util/task-activity';

/** Checkers who have not voted on the delivery under review. */
function pendingCheckers(store: Store, a: Assignment): SeatId[] {
  const voted = new Set(
    store.workflow
      .verdicts(a.taskId, a.id, a.reviewRound)
      .filter((v) => v.reviewedSha === a.deliverySha)
      .map((v) => v.checkerSeatId),
  );
  return a.checkerSeatIds.filter((id) => !voted.has(id));
}

function waitsOf(store: Store, a: Assignment): TaskWait[] {
  const wait = (seatId: SeatId, reason: TaskWait['reason']): TaskWait => ({ seatId, assignmentId: a.id, reason });
  switch (a.state) {
    case 'working':
      return [wait(a.seatId, 'work')];
    case 'changes_requested':
      return [wait(a.seatId, 'rework')];
    case 'verifying':
      return [wait(a.seatId, 'check')];
    case 'in_review':
      return pendingCheckers(store, a).map((id) => wait(id, 'review'));
    default:
      return []; // `arbitrating` is the lead's move, `needs_user` the user's
  }
}

/** Task activity (contract v5): `state` is the task summary's, the rest comes from active seats and open assignments. */
export function buildTaskActivity(
  store: Store,
  taskId: TaskId,
  state: TaskActivityState,
  backgroundOf: (id: EngineSessionId) => number | null,
  seats: readonly ActivitySeat[] = store.tasks.activitySeats(taskId),
  assignments: readonly Assignment[] = store.workflow.assignmentsOf(taskId),
): TaskActivityView {
  const seatById = new Map(seats.map((s) => [s.id, s]));
  const background: TaskActivityView['background'] = {};
  for (const s of seats) {
    const count = s.currentSessionId ? backgroundOf(s.currentSessionId) : 0;
    if (count !== 0) background[s.id] = count;
  }
  const busy = (s: ActivitySeat | undefined): boolean => s !== undefined && (isLiveRuntime(s.runtime) || (background[s.id] ?? 0) > 0);

  const lead = seats.find((s) => s.role === 'lead');
  const open = assignments.filter((a) => a.state !== 'accepted' && a.state !== 'cancelled' && seatById.has(a.seatId));
  let waitingFor: TaskWait[] = [];
  if (!lead || !isLiveRuntime(lead.runtime)) {
    // Someone assigned but not working is not being waited for: the state then reads `stalled` or names the fault.
    waitingFor = open.flatMap((a) => waitsOf(store, a)).filter((w) => w.reason === 'check' || busy(seatById.get(w.seatId)));
    const listed = new Set(waitingFor.map((w) => w.seatId));
    for (const s of seats)
      if (s.role === 'member' && busy(s) && !listed.has(s.id)) waitingFor.push({ seatId: s.id, assignmentId: null, reason: 'reply' });
  }
  return {
    state,
    waitingFor,
    background,
    openAssignments: open.length,
    leadStopReason: lead ? store.turnSummaries.lastStopReason(taskId, lead.id) : null,
  };
}
