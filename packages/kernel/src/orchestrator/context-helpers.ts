import fs from 'node:fs';
import type {
  Assignment,
  AssignmentId,
  BoardRecord,
  BoardSeq,
  EngineSession,
  EngineSessionId,
  PermissionProfile,
  Seat,
  SeatId,
  TaskId,
} from '@swarmide/shared';
import type { ContextResetRow } from '../db/board-queue-repo';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { leadIntegrationWorktree } from '../util/lead-worktree';
import { gitExec } from '../worktree/git';
import type { OrchestratorContext } from './ports';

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

export function supersededGatePayload(
  payload: Record<string, unknown> & { type: string },
  note: string,
  now: number,
  includeStaffingDecidedAt = false,
): Record<string, unknown> {
  if (payload.type === 'staffing_proposal')
    return { ...payload, status: 'rejected', resolution: note, ...(includeStaffingDecidedAt ? { decidedAt: now } : {}) };
  if (payload.type === 'ask_user') return { ...payload, status: 'resolved', resolution: note, decidedAt: now, autoResolveAt: null };
  return { ...payload, status: 'resolved', decision: 'superseded', resolution: note, decidedAt: now };
}

export function notifyLeadSystem(
  ctx: OrchestratorContext,
  taskId: TaskId,
  leadSeatId: SeatId | null,
  body: string,
  opts: { refs?: BoardSeq[]; payload?: Record<string, unknown> | null; createdAt?: number; drain?: boolean } = {},
): BoardRecord {
  // Safe inside a caller's transaction: the push and the drain wait for the outermost commit.
  return ctx.store.tx(() => {
    const ev = ctx.store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body,
      refs: opts.refs ?? [],
      payload: opts.payload ?? null,
      createdAt: opts.createdAt ?? ctx.now(),
    });
    if (leadSeatId) ctx.store.board.insertDelivery(taskId, ev.seq, leadSeatId, 'lead');
    const event = ctx.store.board.getEvent(taskId, ev.seq)!;
    ctx.store.afterCommit(() => {
      ctx.emit('board/appended', { event });
      if (opts.drain) ctx.drainQueue();
    });
    return event;
  });
}

/** The permission a seat actually runs with. A member is `read_only` or `auto_edit`, whatever an older row says. */
export function effectiveSeatPermission(seat: Pick<Seat, 'role' | 'permission' | 'access'>): PermissionProfile {
  if (seat.permission === 'read_only' || seat.access === 'read') return 'read_only';
  return seat.role === 'member' ? 'auto_edit' : seat.permission;
}

/** Only the lead's own `full_access` skips confirmation; members never inherit it. */
export function isUnattendedLead(seat: Seat): boolean {
  return seat.role === 'lead' && seat.permission === 'full_access';
}

export function assertLead(role: string): void {
  if (role !== 'lead') throw new KernelError('bad_request', 'forbidden: lead role required');
}

/**
 * Resolves a seat by id or handle. Mail headers read `来自 handle · model`, so agents also write the whole label or
 * just the model id: both resolve when they name exactly one active seat. A miss lists who can be addressed.
 */
export function resolveActiveSeat(store: Store, taskId: TaskId, handleOrId: string): Seat {
  const clean = handleOrId.replace(/^@/, '').trim();
  const byId = store.tasks.getSeat(taskId, clean as SeatId);
  if (byId && byId.lifecycle === 'active') return byId;
  const handle = clean.split(' · ')[0]!.trim();
  const byHandle = store.tasks.seatByHandle(taskId, handle);
  if (byHandle && byHandle.lifecycle === 'active') return byHandle;
  const all = store.tasks.listSeats(taskId),
    active = all.filter((s) => s.lifecycle === 'active');
  const byModel = active.filter((s) => s.model.modelId === clean);
  if (!byHandle && byModel.length === 1) return byModel[0]!;
  const names = active.map((s) => `@${s.handle}`).join('、') || '（无）';
  const known = byHandle ?? all.filter((s) => s.handle === handle).at(-1);
  const why = known
    ? `@${known.handle} ${known.lifecycle === 'provisioning' ? '正在初始化，就绪后才能联系' : known.lifecycle === 'failed_provisioning' ? '初始化失败' : '已离岗'}`
    : byModel.length > 1
      ? `'${clean}' 是模型名，有多位成员在用`
      : `本任务没有名为 '${handle}' 的成员`;
  throw new KernelError(
    'mention_rejected',
    `target seat '${handleOrId}' is not active in task ${taskId}：${why}。请用成员名称，当前在岗：${names}`,
  );
}

/** Appended to "not your assignment" errors: the ids the caller can actually use. */
export function openAssignmentsHint(own: readonly Pick<Assignment, 'id' | 'state' | 'title'>[]): string {
  const open = own.filter((a) => a.state !== 'accepted' && a.state !== 'cancelled');
  return open.length
    ? `；你名下未结束的派工单：${open.map((a) => `${a.id}（${a.state} · ${a.title}）`).join('、')}`
    : '；你名下没有未结束的派工单';
}

/**
 * Whether `seatId` still owes a verdict on this review request: its assignment is still `in_review` on the same round and
 * delivery, the seat is still one of its checkers, and it has not reported yet.
 */
function reviewRequestOpenFor(store: Store, event: BoardRecord, seatId: SeatId): boolean {
  const p = event.payload as { assignmentId?: AssignmentId; round?: number; deliverySha?: string } | null;
  const a = p?.assignmentId ? store.workflow.getAssignment(event.taskId, p.assignmentId) : null;
  return (
    !!a &&
    a.state === 'in_review' &&
    a.reviewRound === p?.round &&
    a.deliverySha === p.deliverySha &&
    a.checkerSeatIds.includes(seatId) &&
    !store.workflow.verdicts(event.taskId, a.id, a.reviewRound).some((v) => v.checkerSeatId === seatId && v.reviewedSha === a.deliverySha)
  );
}

/**
 * Mail of a seat stuck after a failed / interrupted turn (after its read cursor). A `failed` row may also be a kernel
 * decision rather than a delivery error (a review stopped early or disputed withdraws its request), and a request whose
 * round has moved on is stale however it failed: review requests count only while the seat still owes that verdict.
 */
export function stuckMailOfSeat(store: Store, taskId: TaskId, seatId: SeatId): BoardSeq[] {
  const cursor = Math.max(
    store.tasks.getSeat(taskId, seatId)?.lastReadSeq ?? 0,
    store.board.lastCheckpointRollback(taskId, seatId, (store.board.headSeq(taskId) ?? 0) + 1)?.seq ?? 0,
  );
  const stuck = store.board.stuckDeliveries(taskId, seatId).filter((s) => s > cursor);
  const stale = new Set(
    store.board
      .eventsBySeqs(taskId, stuck)
      .filter((e) => e.kind === 'review_request' && !reviewRequestOpenFor(store, e, seatId))
      .map((e) => e.seq),
  );
  return stuck.filter((s) => !stale.has(s));
}

/** The single recovery path: stuck mail back to `pending` (so it runs exactly once more) and a fresh crash budget. */
export function requeueStuckMail(store: Store, taskId: TaskId, seatId: SeatId, now: number): BoardSeq[] {
  const requeued = stuckMailOfSeat(store, taskId, seatId);
  store.tasks.updateSeatExt(taskId, seatId, { crashCount: 0 });
  if (requeued.length > 0) store.board.setDeliveryState(taskId, seatId, requeued, 'pending', now);
  return requeued;
}

export const deriveTitle = (text: string): string | null => {
  const first = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0)
    ?.replace(/\s+/g, ' ')
    .trim();
  return !first ? null : first.length > 28 ? `${first.slice(0, 28)}…` : first;
};

export interface SeatWorktreeSummary {
  dirty: boolean;
  files: string[];
  summary: string;
}

function seatWorktreeOf(store: Store, taskId: TaskId, seatId: SeatId) {
  const wt = store.runtime.worktree(taskId, seatId);
  if (wt) return wt;
  return store.tasks.getTask(taskId)?.leadSeatId === seatId ? leadIntegrationWorktree(store, taskId) : null;
}

export function hasSeatWorktreeDir(store: Store, taskId: TaskId, seatId: SeatId): boolean {
  const wt = seatWorktreeOf(store, taskId, seatId);
  return Boolean(wt?.path && fs.existsSync(wt.path));
}

/** 轻量异步读取写岗工作树的未提交改动摘要，供 quota_blocked 提示与 switch_model 跨模接力使用（失败静默返回 null）。 */
export async function summarizeSeatWorktree(store: Store, taskId: TaskId, seatId: SeatId): Promise<SeatWorktreeSummary | null> {
  const wt = seatWorktreeOf(store, taskId, seatId);
  if (!wt?.path || !fs.existsSync(wt.path)) return null;
  try {
    const res = await gitExec(wt.path, ['status', '--porcelain'], 1_500);
    if (res.code !== 0) return null;
    const files = res.stdout
      .split('\n')
      .map((line) => line.replace(/\r$/, ''))
      .filter((line) => line.length >= 4)
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
    if (files.length === 0) return { dirty: false, files: [], summary: '工作树干净（无未提交改动）' };
    const shown = files.slice(0, 5);
    const preview = files.length > 5 ? `${shown.join('、')} 等 ${files.length} 个文件` : shown.join('、');
    return { dirty: true, files, summary: `工作树有 ${files.length} 个未提交改动（${preview}）` };
  } catch {
    return null;
  }
}
