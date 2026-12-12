import {
  DECISION_GATE_KINDS,
  type Assignment,
  type BoardRecord,
  type BoardSeq,
  type Seat,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import { supersededGatePayload, type OrchestratorContext, type StoredCheckpointMarker, type TaskCheckpoint } from '../context';
import type { CheckpointRollbackReceipt } from './checkpoint-history';

export interface TaskRollbackCommit {
  taskId: TaskId;
  turnSeq: BoardSeq;
  /** Lead seat that owns the checkpoint. */
  seatId: SeatId;
  restore: boolean;
  marker: StoredCheckpointMarker;
  snapshot: TaskCheckpoint;
  /** Seats as listed before worktrees were restored and later hires dismissed. */
  seats: Seat[];
  dismissIds: Set<SeatId>;
  dismissed: Seat[];
  dismissedIds: Set<SeatId>;
  failed: Seat[];
  /** Seats still active after the rollback. */
  seatIds: SeatId[];
  recoveryRefs: NonNullable<CheckpointRollbackReceipt['recoveryRefs']>;
}

/**
 * Commits a task-wide checkpoint rollback in one transaction, after worktrees are restored and later hires dismissed:
 * drops queued and in-flight mail newer than the checkpoint, idles seats, cancels assignments that moved since,
 * supersedes affected decision gates, reactivates the task and appends the rollback receipt.
 */
export function commitTaskRollback(
  ctx: OrchestratorContext,
  rollback: TaskRollbackCommit,
): { receipt: BoardRecord; clearedPlans: SeatId[]; changedGates: BoardSeq[] } {
  const { store } = ctx;
  const { taskId, turnSeq, seatId, restore, marker, snapshot, seats, dismissIds, dismissed, dismissedIds, failed, seatIds, recoveryRefs } =
    rollback;
  const changedGates: BoardSeq[] = [];
  const { receipt, clearedPlans } = store.tx(() => {
    const clearedPlans = store.seatPlans.deleteTask(taskId);
    const now = ctx.now();
    const originalQueue = new Set(snapshot.queueIds);
    for (const item of store.board.listQueued(taskId)) {
      if (!originalQueue.has(item.id) || dismissIds.has(item.seatId)) store.board.deleteQueued(taskId, item.id);
    }
    for (const seat of seats) {
      if (seat.lifecycle !== 'active' && !dismissIds.has(seat.id)) continue;
      store.runtime.forgetSeatNativeSessions(taskId, seat.id);
      const pending = store.board
        .deliveriesFor(taskId, seat.id, ['pending', 'delivered', 'unknown_outcome'])
        .filter((delivery) => delivery.seq >= marker.contextBeforeSeq || dismissedIds.has(seat.id));
      store.board.setDeliveryState(
        taskId,
        seat.id,
        pending.map(({ seq }) => seq),
        'failed',
        now,
      );
      if (!dismissedIds.has(seat.id)) {
        store.tasks.updateSeat(taskId, seat.id, { runtime: 'idle', statusReason: null });
        store.tasks.updateSeatExt(taskId, seat.id, { crashCount: 0 });
      }
    }
    const originalAssignments = new Map(snapshot.assignments.map((a) => [a.id, a]));
    const cancelled = new Set<Assignment['id']>();
    for (const a of store.workflow.assignmentsOf(taskId)) {
      const original = originalAssignments.get(a.id);
      const changed =
        !original ||
        a.updatedAt !== original.updatedAt ||
        a.state !== original.state ||
        a.reviewRound !== original.reviewRound ||
        a.deliverySha !== original.deliverySha;
      const activityLater =
        a.state === 'in_review' && store.board.assignmentEventRefs(taskId, a.id, a.reviewRound).some((seq) => seq > snapshot.boardSeq);
      if (a.state === 'cancelled' || (a.state === 'accepted' && !restore) || (!changed && !activityLater && !dismissedIds.has(a.seatId)))
        continue;
      store.workflow.updateAssignment(taskId, a.id, { state: 'cancelled' }, now);
      cancelled.add(a.id);
    }
    const note = '任务已回退，该事项已自动关闭。';
    for (const gate of store.gates.pendingGates(taskId, DECISION_GATE_KINDS)) {
      const payload = gate.payload as {
        type: string;
        assignmentId?: Assignment['id'];
        askerSeatId?: SeatId;
        seatId?: SeatId;
        seatIds?: SeatId[];
      };
      const affectedSeats = [
        ...(payload.askerSeatId ? [payload.askerSeatId] : []),
        ...(payload.seatId ? [payload.seatId] : []),
        ...(Array.isArray(payload.seatIds) ? payload.seatIds : []),
      ];
      if (
        gate.seq <= snapshot.boardSeq &&
        !(payload.assignmentId && cancelled.has(payload.assignmentId)) &&
        !affectedSeats.some((id) => dismissedIds.has(id))
      )
        continue;
      store.gates.updatePayload(taskId, gate.seq, 'pending', supersededGatePayload(payload, note, now, true));
      changedGates.push(gate.seq);
    }
    if (store.tasks.getTask(taskId)?.status !== 'active') store.tasks.updateTask(taskId, { status: 'active' }, now);
    store.tasks.updateTaskExt(taskId, { pauseReason: null });
    const receipt = store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      refs: [turnSeq],
      body:
        `任务已回退到 #${turnSeq} 回合开始前，${restore ? '已还原检查点涉及的独立工作树' : '已保留继续在岗成员和集成工作树的当前改动'}。` +
        (dismissed.length ? `已解雇 ${dismissed.map((seat) => `@${seat.handle}`).join('、')}。` : '') +
        (failed.length ? `${failed.map((seat) => `@${seat.handle}`).join('、')} 的工作树清理或解雇失败，请重试回退。` : ''),
      payload: {
        type: 'checkpoint_rollback',
        seatId,
        seatIds,
        contextBeforeSeq: marker.contextBeforeSeq,
        recoveryRef: recoveryRefs.find((entry) => entry.seatId === null)?.ref ?? null,
        recoveryRefs,
        ...(failed.length ? { dismissalFailures: failed.map((seat) => seat.id) } : {}),
      } satisfies CheckpointRollbackReceipt,
      createdAt: now,
    });
    return { receipt, clearedPlans };
  });
  return { receipt, clearedPlans, changedGates };
}
