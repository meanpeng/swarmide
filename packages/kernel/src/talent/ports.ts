import {
  type EventName, type ModelRef, type RosterMirrorResolveResult, type Seat, type SeatId, type Task, type TaskId,
} from '@swarmide/shared';
import type { KernelEvents } from '../util/kernel-events';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { RosterSync } from '../roster/roster';
import { requireTask } from '../util/lookups';

export interface TalentServiceDeps {
  readonly store: Store;
  readonly roster: RosterSync;
  now(): number;
  emit<E extends EventName>(event: E, payload: KernelEvents[E]): void;
  flushSegment(taskId: TaskId, seatId: SeatId): void;
  drainQueue(): void;
  /** Returns the active turn's pinned model, segment & live span ID when a seat is mid-turn in this process. */
  getActiveTurnModel?(seatId: SeatId): { segmentId: string | null; model: ModelRef; spanId?: string | null } | null;
}

/** Résumé writes are a lead-only capability, checked against the stored seat. */
export function assertLeadSeat(store: Store, taskId: TaskId, seat: Seat): Task {
  const task = requireTask(store, taskId);
  if (seat.role !== 'lead' || task.leadSeatId !== seat.id) throw new KernelError('bad_request', 'forbidden: 只有任务主控可以写入模型简历');
  return task;
}

export function activeSpanOf(deps: Pick<TalentServiceDeps, 'getActiveTurnModel'>, seatId: SeatId) {
  const active = deps.getActiveTurnModel?.(seatId);
  return active?.spanId ? { spanId: active.spanId, segmentId: active.segmentId } : null;
}

export function publishTalentUpdate(deps: Pick<TalentServiceDeps, 'roster' | 'emit'>, reason: 'records' | 'claims' | 'mirror', profileKeys: Array<string | null | undefined>, forceMirror = false): RosterMirrorResolveResult['mirror'] {
  const mirror = deps.roster.flushMirror(forceMirror ? { force: true } : undefined);
  deps.emit('talent/updated', { reason, profileKeys: [...new Set(profileKeys.filter((k): k is string => Boolean(k)))] });
  return mirror;
}
