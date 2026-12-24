import type {
  Assignment,
  BackendKind,
  CheckpointPhase,
  EngineSessionId,
  EventName,
  ModelRef,
  QueuedMessageId,
  Seat,
  SeatId,
  TaskId,
  TurnCheckpointMarker,
  TurnId,
  TurnStep,
  WorktreeInfo,
} from '@swarmide/shared';
import type { KernelEvents } from '../util/kernel-events';
import type { KernelAdapter } from '../adapters/types';
import type { Store } from '../db/store';
import type { WorktreeManager } from '../worktree/manager';

export interface SnapshotRef {
  ref: string;
  baseSha: string;
  state: WorktreeInfo['state'];
}

export interface TaskCheckpoint {
  boardSeq: number;
  activeSeatIds: SeatId[];
  queueIds: QueuedMessageId[];
  assignments: Pick<Assignment, 'id' | 'updatedAt' | 'state' | 'deliverySha' | 'reviewRound'>[];
  repo: string | null;
  integration: SnapshotRef | null;
  baseline: { head: string; ref: string } | null;
  members: Partial<Record<SeatId, SnapshotRef>>;
  incomplete: boolean;
}

export interface StoredCheckpointMarker extends TurnCheckpointMarker {
  taskSnapshots?: Partial<Record<CheckpointPhase, TaskCheckpoint>>;
}

export interface ActiveTurnState {
  /** Immutable kernel-assigned turn identifier (allocated at TurnStream.begin, never changes on backend turnId backfill). */
  readonly kernelTurnId: string;
  taskId: TaskId;
  seatId: SeatId;
  role: Seat['role'];
  sessionId: EngineSessionId;
  backend: BackendKind;
  /** Model execution segment & model active when this turn started (for per-segment attribution even if seat.model switches mid-turn). */
  segmentId: string | null;
  model: ModelRef;
  deliveredSeqs: number[];
  contractUpdate?: { version: string; commit: () => void };
  /** Snapshot of deliveredSeqs at turn start: the messages that woke the seat. */
  readonly triggerSeqs: readonly number[];
  textChunks: string[];
  steps: TurnStep[];
  turnId: TurnId | null;
  /** Monotonic per-turn sequence for deterministic stable `itemId` (`${kernelTurnId}:${itemSeq}`). */
  itemSeq: number;
  /** Monotonic per-item event revision counter (`started`=1, `delta`=2.., `completed`=N) for replay deduplication. */
  itemRevs: Map<string, number>;
  /** Currently open prose item (`thought` or `text`) awaiting `completed`, if any. */
  openProseItemId: string | null;
  /** Mapping from adapter `toolCallId` to kernel-assigned stable `itemId` within this turn. */
  toolItemIds: Map<string, string>;
  /** Tool `itemId`s that have emitted `started` and have not yet emitted `completed`. */
  openToolItemIds: Set<string>;
  /** Native `messageId`s whose prose was already streamed via `text_delta` in this turn (survives `flushSegment`). */
  streamedMessageIds: Set<string>;
  /** Whether any `text_delta` with `messageId === null` was streamed in this turn (survives `flushSegment`). */
  streamedNullMessageText: boolean;
  /** Sealed once `closeOpenItems` runs (e.g. `turn_end` / `session_closed` / cancel); blocks late item mutations during async finalization. */
  itemsClosed: boolean;
  /** Seqs whose native steer was rejected in this turn: promised to the NEXT turn, never re-steered into this one. */
  deferredSeqs: Set<number>;
  /** Last engine `error` event message seen during this turn (for failure classification at turn_end). */
  lastError: string | null;
  startedAt: number;
  updatedAt: number;
  /** 启动阶段：preparing（会话/检查点准备中）→ sending（已调用 adapter.send、未确认）→ sent（send 已返回）。 */
  launchState: 'preparing' | 'sending' | 'sent';
  /** 启动阶段被取消（如用户关闭提问暂停任务）；send 返回后须补发中断。 */
  cancelled?: boolean;
  /** Pre-interruption `unknown_outcome` seqs present when a new delivery woke a host-interrupted seat. */
  interruptedUnknownSeqs?: number[];
  checkpoint?: StoredCheckpointMarker;
}

export interface OrchestratorContext {
  readonly store: Store;
  readonly adapters: Record<BackendKind, KernelAdapter>;
  readonly worktrees: WorktreeManager;
  readonly maxReviewRounds: number;
  now(): number;
  emit<E extends EventName>(event: E, payload: KernelEvents[E]): void;
  drainQueue(): void;
  isClosed(): boolean;
  resolveTargetSeat(taskId: TaskId, handleOrId: string): Seat;
}
