import type { BackendKind, BoardSeq, Effort, EpochMs, SeatId, TaskId, TurnId } from '../core';

export type BoardEventKind =
  | 'user_message' | 'agent_message' | 'handoff' | 'review_request'
  | 'review_verdict' | 'gate' | 'system';

export type BoardActor = { kind: 'user' } | { kind: 'seat'; seatId: SeatId } | { kind: 'kernel' };

/**
 * A board row as the kernel stores and reads it; `payload` is whatever the write path stored. Clients never
 * see this type: the RPC wire carries the typed `BoardEvent` union (`board/events.ts`), built by the kernel's
 * board feed projection.
 */
export interface BoardRecord {
  taskId: TaskId;
  seq: BoardSeq;
  kind: BoardEventKind;
  from: BoardActor;
  to: SeatId[];
  body: string;
  refs: BoardSeq[];
  /** Seat identity at send time; `effort` and `segmentId` bind in-flight turns to their actual model segment. */
  fromSnapshot: { handle: string; modelId: string; backend: BackendKind; effort?: Effort | null; segmentId?: string | null } | null;
  payload: unknown;
  turnId: TurnId | null;
  /** Kernel turn this row belongs to, when any. */
  kernelTurnId: string | null;
  createdAt: EpochMs;
}
