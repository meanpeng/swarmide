import type { BoardRecord, BoardSeq, CheckpointPhase, Seat, SeatId, TaskId } from '@swarmide/shared';
import type { Store } from '../../db/store';

/** Checkpoint lineage on the board: fork origins, rollback receipts, and the conversation relay a rewound or forked seat resumes from. */

export interface CheckpointForkOrigin {
  type: 'checkpoint_fork';
  sourceTaskId: TaskId;
  sourceTurnSeq: BoardSeq;
  seatId: SeatId;
  phase: CheckpointPhase;
  contextBeforeSeq: number;
  isolatedWorktree?: boolean;
}

export interface CheckpointRollbackReceipt {
  type: 'checkpoint_rollback';
  seatId: SeatId;
  contextBeforeSeq: BoardSeq;
  recoveryRef: string | null;
  seatIds?: SeatId[];
  recoveryRefs?: Array<{ seatId: SeatId | null; ref: string }>;
  dismissalFailures?: SeatId[];
}

export function forkOrigin(store: Store, taskId: TaskId): CheckpointForkOrigin | null {
  return (store.board.lastSystemEvent(taskId, 'checkpoint_fork')?.payload as CheckpointForkOrigin | undefined) ?? null;
}

const HISTORY_LENGTH = 12;

/** Read the logical conversation through a timeline boundary, following earlier rewinds. */
function conversation(store: Store, taskId: TaskId, seatId: SeatId, beforeSeq: number, limit: number): BoardRecord[] {
  const rows: BoardRecord[] = [];
  while (rows.length < limit && beforeSeq > 1) {
    const boundary = store.board.lastCheckpointRollback(taskId, seatId, beforeSeq);
    rows.push(...store.board.checkpointConversation(taskId, seatId, boundary?.seq ?? 0, beforeSeq, limit - rows.length));
    if (!boundary) break;
    beforeSeq = (boundary.payload as CheckpointRollbackReceipt).contextBeforeSeq;
  }
  return rows.reverse();
}

export function checkpointRelay(store: Store, seat: Seat): string | null {
  const { taskId, id } = seat;
  const end = (store.board.headSeq(taskId) ?? 0) + 1;
  const rollback = store.board.lastCheckpointRollback(taskId, id, end);
  const origin = seat.role === 'lead' ? forkOrigin(store, taskId) : null;
  if (!rollback && !origin) return null;
  const local = conversation(store, taskId, id, end, HISTORY_LENGTH);
  const inherited: BoardRecord[][] = [];
  let remaining = HISTORY_LENGTH - local.length;
  let cursor = origin;
  while (cursor && remaining > 0) {
    const source = conversation(store, cursor.sourceTaskId, cursor.seatId, cursor.contextBeforeSeq, remaining);
    inherited.push(source);
    remaining -= source.length;
    cursor = store.tasks.getTask(cursor.sourceTaskId)?.leadSeatId === cursor.seatId ? forkOrigin(store, cursor.sourceTaskId) : null;
  }
  const lines = [...inherited.reverse().flat(), ...local].map((event) => {
    const label = event.fromSnapshot?.handle ?? '用户';
    return `[${event.taskId === taskId ? '' : '来源任务 '}#${event.seq} ${label}] ${event.body.replace(/\s+/g, ' ').slice(0, 500)}`;
  });
  const headline = rollback ? '会话已从历史检查点回退，请根据当前工作树继续。' : '此任务从历史检查点分叉，请根据当前工作树继续。';
  return [headline, ...lines].join('\n');
}
