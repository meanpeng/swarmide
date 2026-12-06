/**
 * Shared stateless kernel context & common helpers passed to orchestrator domain services.
 * Mutable runtime state is strictly private to each owning service (TurnStream, SessionPool,
 * RosterService, MailboxScheduler, AssignmentFlow) — never exposed as shared maps here.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type {
  BackendKind, BoardSeq, EngineSessionId, EventName, ModelRef, PermissionProfile, RpcEvents, Seat, SeatId, TaskId, TurnId, TurnStep,
} from '@swarmide/shared';
import type { KernelAdapter } from '../adapters/types';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { WorktreeManager } from '../worktree/manager';
import type { StoredCheckpointMarker } from './checkpoints';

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
  /** Snapshot of deliveredSeqs at turn start: the messages that woke the seat. */
  readonly triggerSeqs: readonly number[];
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
  /** 启动阶段：preparing（会话/检查点准备中）→ sending（已调用 adapter.send、未确认）→ sent（send 已返回）。 */
  launchState: 'preparing' | 'sending' | 'sent';
  /** 启动阶段被取消（如用户关闭提问暂停任务）；send 返回后须补发中断。 */
  cancelled?: boolean;
  checkpoint?: StoredCheckpointMarker;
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
  const cursor = Math.max(store.getSeat(taskId, seatId)?.lastReadSeq ?? 0,
    store.lastCheckpointRollback(taskId, seatId, (store.headSeq(taskId) ?? 0) + 1)?.seq ?? 0);
  return store.stuckDeliveries(taskId, seatId).filter((s) => s > cursor);
}

/** The single recovery path: stuck mail back to `pending` (so it runs exactly once more) and a fresh crash budget. */
export function requeueStuckMail(store: Store, taskId: TaskId, seatId: SeatId, now: number): BoardSeq[] {
  const requeued = stuckMailOfSeat(store, taskId, seatId);
  store.updateSeatExt(taskId, seatId, { crashCount: 0 });
  if (requeued.length > 0) store.setDeliveryState(taskId, seatId, requeued, 'pending', now);
  return requeued;
}

/** 轻量读取写岗工作树的未提交改动摘要，供 quota_blocked 提示与 switch_model 跨模接力使用（失败静默返回 null）。 */
export function summarizeSeatWorktree(store: Store, taskId: TaskId, seatId: SeatId): { dirty: boolean; files: string[]; summary: string } | null {
  const wt = store.worktree(taskId, seatId);
  if (!wt?.path || !fs.existsSync(wt.path)) return null;
  try {
    const out = execFileSync('git', ['-C', wt.path, 'status', '--porcelain'], { encoding: 'utf8', timeout: 1_500, stdio: ['ignore', 'pipe', 'ignore'] });
    const files = out.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.length >= 4).map((line) => line.slice(3).trim()).filter(Boolean);
    if (files.length === 0) return { dirty: false, files: [], summary: '工作树干净（无未提交改动）' };
    const shown = files.slice(0, 5);
    const preview = files.length > 5 ? `${shown.join('、')} 等 ${files.length} 个文件` : shown.join('、');
    return { dirty: true, files, summary: `工作树有 ${files.length} 个未提交改动（${preview}）` };
  } catch {
    return null;
  }
}
