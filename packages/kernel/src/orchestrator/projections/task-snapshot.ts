import type { TaskId, TaskSnapshot } from '@swarmide/shared';
import type { Store } from '../../db/store';
import type { TurnStream } from '../turns/turn-stream';
import type { SeatPlans } from '../seat-plans';
import type { RosterService } from '../roster/roster-service';
import { requireTask } from '../context';
import { buildAssignmentViews } from './assignment-views';
import { buildAttention } from './attention';
import { computeSeatSessionHints } from './session-hints';

const RECENT_TURN_SUMMARIES = 100;
export interface SnapshotSources {
  readonly store: Store;
  readonly rosterService: Pick<RosterService, 'idleRosterSeatIds'>;
  readonly turns: Pick<TurnStream, 'snapshots'>;
  readonly seatPlans: Pick<SeatPlans, 'forTask'>;
}

export function taskSnapshot({ store, rosterService, turns, seatPlans: plans }: SnapshotSources, taskId: TaskId): TaskSnapshot {
  const task = requireTask(store, taskId);
  const seats = store.tasks.listSeats(taskId);
  const sessions = store.runtime.sessionsOfTask(taskId);
  const rows = store.workflow.assignmentsOf(taskId);
  const assignments = buildAssignmentViews(store, taskId, rows);
  const attention = buildAttention(store, taskId);
  const seatPlans = plans.forTask(taskId, { seats, assignments: rows });
  const idleRosterSeatIds = rosterService.idleRosterSeatIds(task);
  const seatSessionHints = computeSeatSessionHints(seats, sessions, store.board.contextResetEvents(taskId));
  return {
    task,
    seats,
    sessions,
    asOfEventSeq: 0,
    worktrees: store.runtime.worktrees(taskId),
    headSeq: store.board.headSeq(taskId),
    activeTurns: turns.snapshots(taskId),
    queue: store.board.listQueued(taskId),
    seatSessionHints,
    seatPlans,
    idleRosterSeatIds,
    turnSummaries: store.turnSummaries.recent(taskId, RECENT_TURN_SUMMARIES),
    assignments,
    attention,
  };
}
