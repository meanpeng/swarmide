import fs from 'node:fs';
import type { BoardRecord, BoardSeq, EngineSession, EngineSessionId, PermissionProfile, Seat, SeatId, TaskId } from '@swarmide/shared';
import type { ContextResetRow } from '../db/board-queue-repo';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { gitExec } from '../worktree/git';
import type { OrchestratorContext } from './ports';
import { isProjectCheckName } from './checks/project-scripts';

export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const TERMINAL_TOOL_STATUS = new Set(['completed', 'failed', 'denied', 'cancelled']);

/** Seat runtimes a user recovery action (`seat/retry`, switching model) brings back to work. */
export const RECOVERABLE_RUNTIMES = new Set<Seat['runtime']>(['failed', 'quota_blocked', 'interrupted']);

export function isSessionInvalidatedByResets(
  session: Pick<EngineSession, 'id' | 'createdAt'>,
  seatResets: readonly Pick<ContextResetRow, 'previousSessionId' | 'createdAt'>[],
): boolean {
  return seatResets.some((r) => r.previousSessionId === session.id || r.createdAt >= session.createdAt);
}

export function filterSessionsAfterResets<T extends Pick<EngineSession, 'id' | 'createdAt'>>(
  sessions: readonly T[],
  seatResets: readonly Pick<ContextResetRow, 'previousSessionId' | 'createdAt'>[],
): T[] {
  if (!seatResets.length) return [...sessions];
  return sessions.filter((s) => !isSessionInvalidatedByResets(s, seatResets));
}

export function emitTask(ctx: OrchestratorContext, taskId: TaskId): void {
  const task = ctx.store.tasks.getTask(taskId);
  if (task) ctx.emit('task/updated', { task });
}

export function emitSeat(ctx: OrchestratorContext, taskId: TaskId, seatId: SeatId): void {
  const seat = ctx.store.tasks.getSeat(taskId, seatId);
  if (seat) ctx.emit('seat/updated', { seat });
}

export function emitSession(ctx: OrchestratorContext, sessionId: EngineSessionId): void {
  const session = ctx.store.runtime.getSession(sessionId);
  if (session) ctx.emit('session/updated', { session });
}

export function readJsonMeta<T>(store: Store, key: string, fallback: T): T {
  try {
    const raw = store.getMeta(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonMeta<T>(store: Store, key: string, value: T): T {
  store.setMeta(key, JSON.stringify(value));
  return value;
}

export function supersededGatePayload(payload: Record<string, unknown> & { type: string }, note: string, now: number, includeStaffingDecidedAt = false): Record<string, unknown> {
  if (payload.type === 'staffing_proposal') return { ...payload, status: 'rejected', resolution: note, ...(includeStaffingDecidedAt ? { decidedAt: now } : {}) };
  if (payload.type === 'roster_change') return { ...payload, status: 'superseded', resolution: note, decidedAt: now };
  if (payload.type === 'ask_user') return { ...payload, status: 'resolved', answer: note, selectedOption: null, decidedAt: now, superseded: true, autoResolveAt: null };
  return { ...payload, status: 'resolved', decision: 'superseded', resolution: note, decidedAt: now };
}

export function notifyLeadSystem(
  ctx: OrchestratorContext,
  taskId: TaskId,
  leadSeatId: SeatId | null,
  body: string,
  opts: { refs?: BoardSeq[]; payload?: Record<string, unknown> | null; createdAt?: number; drain?: boolean } = {},
): BoardRecord {
  const event = ctx.store.tx(() => {
    const ev = ctx.store.board.appendEvent({
      taskId, kind: 'system', from: { kind: 'kernel' }, body,
      refs: opts.refs ?? [], payload: opts.payload ?? null, createdAt: opts.createdAt ?? ctx.now(),
    });
    if (leadSeatId) ctx.store.board.insertDelivery(taskId, ev.seq, leadSeatId, 'lead');
    return ctx.store.board.getEvent(taskId, ev.seq)!;
  });
  ctx.emit('board/appended', { event });
  if (opts.drain) ctx.drainQueue();
  return event;
}

export function parseIntegrationCheckNames(raw: unknown, errMessage = '请填写 1 至 8 个已有的 npm 检查脚本名，例如 test 或 typecheck。'): string[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8 || !raw.every((n) => typeof n === 'string' && isProjectCheckName(n))) {
    throw new KernelError('bad_request', errMessage);
  }
  return [...new Set(raw as string[])];
}

export function effectiveSeatPermission(seat: Seat, leadFullAccess: boolean): PermissionProfile {
  if (seat.permission === 'read_only' || seat.access === 'read') return 'read_only';
  return leadFullAccess ? 'full_access' : seat.permission;
}

export function assertLead(role: string): void {
  if (role !== 'lead') throw new KernelError('bad_request', 'forbidden: lead role required');
}

export function resolveActiveSeat(store: Store, taskId: TaskId, handleOrId: string): Seat {
  const clean = handleOrId.replace(/^@/, '').trim();
  const byId = store.tasks.getSeat(taskId, clean as SeatId);
  if (byId && byId.lifecycle === 'active') return byId;
  const byHandle = store.tasks.seatByHandle(taskId, clean);
  if (byHandle && byHandle.lifecycle === 'active') return byHandle;
  throw new KernelError('mention_rejected', `target seat '${handleOrId}' is not active in task ${taskId}`);
}

/** Mail of a seat stuck after a failed / interrupted turn (after its read cursor). */
export function stuckMailOfSeat(store: Store, taskId: TaskId, seatId: SeatId): BoardSeq[] {
  const cursor = Math.max(store.tasks.getSeat(taskId, seatId)?.lastReadSeq ?? 0,
    store.board.lastCheckpointRollback(taskId, seatId, (store.board.headSeq(taskId) ?? 0) + 1)?.seq ?? 0);
  return store.board.stuckDeliveries(taskId, seatId).filter((s) => s > cursor);
}

/** The single recovery path: stuck mail back to `pending` (so it runs exactly once more) and a fresh crash budget. */
export function requeueStuckMail(store: Store, taskId: TaskId, seatId: SeatId, now: number): BoardSeq[] {
  const requeued = stuckMailOfSeat(store, taskId, seatId);
  store.tasks.updateSeatExt(taskId, seatId, { crashCount: 0 });
  if (requeued.length > 0) store.board.setDeliveryState(taskId, seatId, requeued, 'pending', now);
  return requeued;
}

export const deriveTitle = (text: string): string | null => {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0)?.replace(/\s+/g, ' ').trim();
  return !first ? null : first.length > 28 ? `${first.slice(0, 28)}…` : first;
};

export interface SeatWorktreeSummary { dirty: boolean; files: string[]; summary: string }

export function hasSeatWorktreeDir(store: Store, taskId: TaskId, seatId: SeatId): boolean {
  const wt = store.runtime.worktree(taskId, seatId);
  return Boolean(wt?.path && fs.existsSync(wt.path));
}

/** 轻量异步读取写岗工作树的未提交改动摘要，供 quota_blocked 提示与 switch_model 跨模接力使用（失败静默返回 null）。 */
export async function summarizeSeatWorktree(store: Store, taskId: TaskId, seatId: SeatId): Promise<SeatWorktreeSummary | null> {
  const wt = store.runtime.worktree(taskId, seatId);
  if (!wt?.path || !fs.existsSync(wt.path)) return null;
  try {
    const res = await gitExec(wt.path, ['status', '--porcelain'], 1_500);
    if (res.code !== 0) return null;
    const files = res.stdout.split('\n').map((line) => line.replace(/\r$/, '')).filter((line) => line.length >= 4).map((line) => line.slice(3).trim()).filter(Boolean);
    if (files.length === 0) return { dirty: false, files: [], summary: '工作树干净（无未提交改动）' };
    const shown = files.slice(0, 5);
    const preview = files.length > 5 ? `${shown.join('、')} 等 ${files.length} 个文件` : shown.join('、');
    return { dirty: true, files, summary: `工作树有 ${files.length} 个未提交改动（${preview}）` };
  } catch {
    return null;
  }
}
