import { AsyncLocalStorage } from 'node:async_hooks';
import type { BoardActor, ModelRef, SeatId, TaskId, TurnId } from '@swarmide/shared';

/** The seat turn a swarm tool call runs in; events the call writes for that seat belong to that turn. */
export interface ToolTurnScope {
  taskId: TaskId;
  seatId: SeatId;
  /** The turn's id while it is still the seat's current turn; null once it has ended. */
  currentTurnId: () => TurnId | null;
  /** Kernel turn id while it is still the seat's current turn; null once it has ended. */
  currentKernelTurnId: () => string | null;
  /** Model execution segment & model active when this turn started (remains pinned even if seat.model is switched mid-turn). */
  segmentId?: string | null;
  model?: ModelRef;
}

export const toolTurnScope = new AsyncLocalStorage<ToolTurnScope>();

const ACTOR_KEYS = ['seatId', 'actorSeatId', 'authorSeatId'] as const;

type ScopedEvent = { taskId: TaskId; from: BoardActor; payload?: unknown };

/** The active tool scope when the calling seat is the event's actor. */
function actorScope(e: ScopedEvent): ToolTurnScope | null {
  const scope = toolTurnScope.getStore();
  if (!scope || scope.taskId !== e.taskId) return null;
  const p = e.payload && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : null;
  const actedBySeat = e.from.kind === 'seat'
    ? e.from.seatId === scope.seatId
    : e.from.kind === 'kernel' && ACTOR_KEYS.some((k) => p?.[k] === scope.seatId);
  return actedBySeat ? scope : null;
}

/** Engine-native turn id for an event written inside a tool call, when the calling seat is the event's actor. */
export function scopedTurnId(e: ScopedEvent): TurnId | null {
  return actorScope(e)?.currentTurnId() ?? null;
}

/** Kernel turn id for an event written inside a tool call, when the calling seat is the event's actor. */
export function scopedKernelTurnId(e: ScopedEvent): string | null {
  return actorScope(e)?.currentKernelTurnId() ?? null;
}

/** Active turn's pinned model & segment for a seat writing an event/verdict/draft inside a tool call. */
export function scopedTurnActor(taskId: TaskId, seatId: SeatId): { segmentId: string | null; model?: ModelRef } | null {
  const scope = toolTurnScope.getStore();
  if (!scope || scope.taskId !== taskId || scope.seatId !== seatId) return null;
  return { segmentId: scope.segmentId ?? null, model: scope.model };
}
