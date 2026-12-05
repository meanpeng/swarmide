/**
 * Shared stateless kernel context & common helpers passed to orchestrator domain services.
 * Mutable runtime state is strictly private to each owning service (TurnStream, SessionPool,
 * RosterService, MailboxScheduler, AssignmentFlow) — never exposed as shared maps here.
 */
import type {
  BackendKind, BoardSeq, EngineSessionId, EventName, PermissionProfile, RpcEvents, Seat, SeatId, TaskId, TurnCheckpointMarker, TurnId, TurnStep,
} from '@swarmide/shared';
import type { KernelAdapter } from '../adapters/types';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { WorktreeManager } from '../worktree/manager';

export interface ActiveTurnState {
  /** Immutable kernel-assigned turn identifier (allocated at TurnStream.begin, never changes on backend turnId backfill). */
  readonly kernelTurnId: string;
  taskId: TaskId;
  seatId: SeatId;
  role: Seat['role'];
  sessionId: EngineSessionId;
  backend: BackendKind;
  deliveredSeqs: number[];
  textChunks: string[];
  steps: TurnStep[];
  turnId: TurnId | null;
  /** Mid-turn segment agent_messages flushed from this turn (for UI de-duplication). */
  segmentSeqs: BoardSeq[];
  /** Seqs whose native steer was rejected in this turn: promised to the NEXT turn, never re-steered into this one. */
  deferredSeqs: Set<number>;
  /** Last engine `error` event message seen during this turn (for failure classification at turn_end). */
  lastError: string | null;
  startedAt: number;
  updatedAt: number;
  checkpoint?: TurnCheckpointMarker;
}

export interface OrchestratorContext {
  readonly store: Store;
  readonly adapters: Record<BackendKind, KernelAdapter>;
  readonly worktrees: WorktreeManager;
  readonly maxReviewRounds: number;
  now(): number;
  emit<E extends EventName>(event: E, payload: RpcEvents[E]): void;
  drainQueue(): void;
  isClosed(): boolean;
  isSeatInOpenBrainstorm(taskId: TaskId, seatId: SeatId): boolean;
  resolveTargetSeat(taskId: TaskId, handleOrId: string): Seat;
}

export const TERMINAL_TOOL_STATUS = new Set(['completed', 'failed', 'denied', 'cancelled']);

/** Seat runtimes a user recovery action (`seat/retry`, switching model) brings back to work. */
export const RECOVERABLE_RUNTIMES = new Set<Seat['runtime']>(['failed', 'quota_blocked', 'interrupted']);

export function isLeadFullAccess(store: Store, taskId: TaskId): boolean {
  const task = store.getTask(taskId);
  return !!task && store.getSeat(taskId, task.leadSeatId)?.permission === 'full_access';
}

export function effectiveSeatPermission(seat: Seat, leadFullAccess: boolean, forceReadOnly: boolean): PermissionProfile {
  if (forceReadOnly || seat.permission === 'read_only' || (leadFullAccess && seat.access === 'read')) return 'read_only';
  return leadFullAccess ? 'full_access' : seat.permission;
}

export function fromSnapshotOf(seat: Seat): { handle: string; modelId: string; backend: BackendKind } {
  return { handle: seat.handle, modelId: seat.model.modelId, backend: seat.model.backend };
}

export function assertLead(role: string): void {
  if (role !== 'lead') throw new KernelError('bad_request', 'forbidden: lead role required');
}

export function resolveActiveSeat(store: Store, taskId: TaskId, handleOrId: string): Seat {
  const clean = handleOrId.replace(/^@/, '').trim();
  const byId = store.getSeat(taskId, clean as SeatId);
  if (byId && byId.lifecycle === 'active') return byId;
  const byHandle = store.seatByHandle(taskId, clean);
  if (byHandle && byHandle.lifecycle === 'active') return byHandle;
  throw new KernelError('mention_rejected', `target seat '${handleOrId}' is not active in task ${taskId}`);
}

/** Mail of a seat stuck after a failed / interrupted turn (after its read cursor). */
export function stuckMailOfSeat(store: Store, taskId: TaskId, seatId: SeatId): BoardSeq[] {
  const cursor = store.getSeat(taskId, seatId)?.lastReadSeq ?? 0;
  return store.stuckDeliveries(taskId, seatId).filter((s) => s > cursor);
}

/** The single recovery path: stuck mail back to `pending` (so it runs exactly once more) and a fresh crash budget. */
export function requeueStuckMail(store: Store, taskId: TaskId, seatId: SeatId, now: number): BoardSeq[] {
  const requeued = stuckMailOfSeat(store, taskId, seatId);
  store.updateSeatExt(taskId, seatId, { crashCount: 0 });
  if (requeued.length > 0) store.setDeliveryState(taskId, seatId, requeued, 'pending', now);
  return requeued;
}
