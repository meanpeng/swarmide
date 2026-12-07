import type { BackendKind, ModelRef, Seat, SeatId, Task, TaskId } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';

export const ALL_BACKENDS: readonly BackendKind[] = ['claude-code', 'codex', 'antigravity'];

export function requireTask(store: Store, taskId: TaskId, message = `task ${taskId} not found`): Task {
  const task = store.tasks.getTask(taskId);
  if (!task) throw new KernelError('not_found', message);
  return task;
}

export function requireSeat(store: Store, taskId: TaskId, seatId: SeatId, message = `seat ${seatId} not found`): Seat {
  const seat = store.tasks.getSeat(taskId, seatId);
  if (!seat) throw new KernelError('not_found', message);
  return seat;
}

export function isLeadFullAccess(store: Store, taskId: TaskId): boolean {
  const task = store.tasks.getTask(taskId);
  return !!task && store.tasks.getSeat(taskId, task.leadSeatId)?.permission === 'full_access';
}

export function fromSnapshotOf(
  seat: Seat,
  pinned?: { model: ModelRef; segmentId: string | null } | null,
): { handle: string; modelId: string; backend: BackendKind; effort: Seat['model']['effort']; segmentId?: string | null } {
  const m = pinned?.model ?? seat.model;
  return {
    handle: seat.handle,
    modelId: m.modelId,
    backend: m.backend,
    effort: m.effort ?? null,
    ...(pinned?.segmentId ? { segmentId: pinned.segmentId } : {}),
  };
}
