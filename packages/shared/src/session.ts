import type { AbsPath, BackendKind, BoardSeq, EngineSessionId, EpochMs, ModelRef, SeatId, TaskId } from './core';
import type { ContextUsage, InputCacheUsage, TokenRate } from './metrics';

export type EngineSessionState = 'starting' | 'ready' | 'closed' | 'crashed';

export interface EngineSession {
  id: EngineSessionId;
  taskId: TaskId;
  seatId: SeatId;
  backend: BackendKind;
  nativeId: string | null;
  model: ModelRef;
  cwd: AbsPath;
  state: EngineSessionState;
  successionReason: 'model_switch' | 'summary_relay' | 'crash_restart' | 'manual_reassign' | null;
  previousSessionId: EngineSessionId | null;
  context: ContextUsage | null;
  rate: TokenRate | null;
  inputCache?: InputCacheUsage | null;
  pid: number | null;
  createdAt: EpochMs;
  closedAt: EpochMs | null;
}

export interface ResumableSessionHint {
  sessionId: EngineSessionId;
  nativeId: string | null;
  backend: BackendKind;
  model: ModelRef;
  state: EngineSessionState;
  createdAt: EpochMs;
}

export interface SeatSessionHint {
  /** Authoritative active or resumable session for this seat (`null` if none or invalidated by `context_reset`). */
  resumableSession: ResumableSessionHint | null;
  /** Latest `context_reset` board seq for this seat across full task history. */
  lastContextResetSeq: BoardSeq | null;
  /** Timestamp of the latest `context_reset` event for this seat, if any. */
  lastContextResetAt: EpochMs | null;
}
