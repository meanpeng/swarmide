import {
  DECISION_GATE_KINDS,
  type BackendKind, type BoardRecord, type BoardSeq, type ComposerDraft, type ComposerRoute,
  type ComposerSendResult, type ConcurrencySettings, type DraftAttachment, type DraftMention,
  type EngineSessionId, type FollowUpMode, type MentionRejection, type QueuedMessage, type QueuedMessageId, type QueueReason,
  type QueueSendNowResult, type Seat, type SeatId, type SessionHandle, type Task, type TaskId,
  type UserMessagePayload,
} from '@swarmide/shared';
import type { KernelAdapter } from '../adapters/types';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import {
  boardPost as boardPostOp,
  boardRead as boardReadOp,
  handoff as handoffOp,
  recordSeatToSeatMessage as recordSeatToSeatMessageOp,
  resumeCollaboration as resumeCollaborationOp,
} from './board-tools';
import {
  CONCURRENCY_SETTINGS_KEY,
  DEFAULT_MAX_GLOBAL_CONCURRENT,
  DEFAULT_MAX_PER_BACKEND_CONCURRENT,
  persistConcurrencySettings,
  readStoredConcurrencySettings,
  resolveConcurrencyLimit,
} from './concurrency-settings';
import { type ActiveTurnState, deriveTitle, emitSeat, isLeadFullAccess, requireTask, type OrchestratorContext } from './context';
import { formatMailboxBatch } from './prompts';
import { resolveRoute, type RouteResolution } from './router';
import type { TurnStream } from './turn-stream';

export { CONCURRENCY_SETTINGS_KEY, DEFAULT_MAX_GLOBAL_CONCURRENT, DEFAULT_MAX_PER_BACKEND_CONCURRENT, deriveTitle, resolveConcurrencyLimit };

export interface MailboxSessionPort {
  steerTarget(turn: ActiveTurnState): { adapter: KernelAdapter; handle: SessionHandle } | null;
  isTurnActive(id: EngineSessionId): boolean;
  hasActiveContextAction(seatId: SeatId): boolean;
  hasBackgroundTasks(id: EngineSessionId): boolean;
  interruptHandle(sessionId: EngineSessionId): Promise<boolean>;
  executeTurn(seat: Seat, turnState: ActiveTurnState): Promise<void>;
  hasCancelledLaunch(seatId: SeatId): boolean;
}

export interface MailboxSchedulerOptions { maxGlobalConcurrent?: number; maxPerBackendConcurrent?: number; pingpongLimit?: number; }
export interface MailboxSchedulerDeps {
  readonly turns: TurnStream;
  readonly sessions: MailboxSessionPort;
  isRetiring(seatId: SeatId): boolean;
  isRewinding?(taskId: TaskId): boolean;
  hasReviewChecks(taskId: TaskId): boolean;
}

type FollowUpPlan = { kind: 'board' } | { kind: 'steer'; turn: ActiveTurnState } | { kind: 'queue'; reason: QueueReason };
type SteerOutcome = 'sent' | 'rejected' | 'cancelled';

const recipientOf = (res: RouteResolution): SeatId => (res.route!.mode === 'lead' ? res.leadSeatId : res.route!.seatId);

export class MailboxScheduler {
  maxGlobal: number;
  maxPerBackend: number;
  private readonly pingpongLimit: number;
  private readonly inFlightSteer = new Map<SeatId, { done: Promise<void>; cancel: () => void }>();
  private draining = false;
  private drainPending = false;
  private drainMicrotaskQueued = false;

  constructor(private readonly ctx: OrchestratorContext, private readonly deps: MailboxSchedulerDeps, opts: MailboxSchedulerOptions = {}) {
    const stored = readStoredConcurrencySettings(ctx.store);
    this.maxGlobal = resolveConcurrencyLimit(opts.maxGlobalConcurrent ?? stored.maxGlobalConcurrent, 'SWARMIDE_MAX_GLOBAL_CONCURRENT', DEFAULT_MAX_GLOBAL_CONCURRENT);
    this.maxPerBackend = resolveConcurrencyLimit(opts.maxPerBackendConcurrent ?? stored.maxPerBackendConcurrent, 'SWARMIDE_MAX_PER_BACKEND_CONCURRENT', DEFAULT_MAX_PER_BACKEND_CONCURRENT);
    this.pingpongLimit = opts.pingpongLimit ?? 12;
  }

  getConcurrencySettings(): ConcurrencySettings {
    return { maxGlobalConcurrent: this.maxGlobal, maxPerBackendConcurrent: this.maxPerBackend };
  }

  setConcurrencySettings(patch: Partial<ConcurrencySettings>): ConcurrencySettings {
    const next = persistConcurrencySettings(this.ctx.store, this.getConcurrencySettings(), patch);
    this.maxGlobal = next.maxGlobalConcurrent;
    this.maxPerBackend = next.maxPerBackendConcurrent;
    if (!this.ctx.isClosed()) this.drainQueue();
    return next;
  }

  clearSteerLock(seatId: SeatId): void { this.inFlightSteer.delete(seatId); }
  pendingSteer(seatId: SeatId): Promise<void> | undefined { return this.inFlightSteer.get(seatId)?.done; }
  cancelSteer(seatId: SeatId): void { this.inFlightSteer.get(seatId)?.cancel(); }

  previewRoute(draft: ComposerDraft): { route: ComposerRoute | null; rejections: MentionRejection[] } {
    const res = resolveRoute(this.ctx.store, draft);
    return { route: res.route, rejections: res.rejections };
  }

  sendMessage(params: ComposerDraft & { clientMessageId: string }): ComposerSendResult {
    const { store } = this.ctx;
    if (!params.clientMessageId || typeof params.clientMessageId !== 'string') throw new KernelError('bad_request', 'clientMessageId is required');
    const mode = params.followUpMode;
    if (mode !== undefined && mode !== 'steer' && mode !== 'queue') throw new KernelError('bad_request', `invalid followUpMode: ${String(mode)}`);

    const existing = store.board.eventByClientId(params.taskId, params.clientMessageId);
    if (existing) {
      const dm = (existing.event.payload as UserMessagePayload | null)?.deliveryMode;
      return { ok: true, seq: existing.event.seq, route: existing.route ?? { mode: 'lead', mentions: [] }, delivery: dm === 'steer' ? 'steer' : 'board' };
    }
    const queuedAlready = store.board.queuedByClientId(params.taskId, params.clientMessageId);
    if (queuedAlready) return { ok: true, seq: null, route: queuedAlready.route, delivery: 'queued', queued: queuedAlready };

    const pre = resolveRoute(store, params);
    if (pre.rejections.length > 0 || !pre.route) return { ok: false, rejections: pre.rejections };
    const recipient = recipientOf(pre);
    const plan = this.planFollowUp(params.taskId, recipient, mode);

    if (plan.kind === 'queue') {
      const now = this.ctx.now();
      const item: QueuedMessage = {
        id: newId('q') as QueuedMessageId, taskId: params.taskId, seatId: recipient, route: pre.route,
        clientMessageId: params.clientMessageId, text: params.text, mentions: pre.mentions, focusSeatId: params.focusSeatId ?? null,
        attachments: Array.isArray(params.attachments) ? params.attachments : [], reason: plan.reason, rejections: [],
        sendNowAt: null, createdAt: now, updatedAt: now,
      };
      const resumed = store.tx(() => { store.board.insertQueued(item); return this.applyUserInput(params.taskId, now, null); });
      if (resumed) this.ctx.emit('task/updated', { task: resumed });
      this.emitQueue(params.taskId);
      this.drainNow();
      const still = store.board.getQueued(params.taskId, item.id);
      if (still) return { ok: true, seq: null, route: pre.route, delivery: 'queued', queued: still };
      const landed = store.board.eventByClientId(params.taskId, params.clientMessageId)!;
      return { ok: true, seq: landed.event.seq, route: landed.route ?? pre.route, delivery: 'board' };
    }

    const steerTurn = plan.kind === 'steer' ? plan.turn : undefined;
    if (steerTurn) this.deps.turns.flushSegment(params.taskId, recipient);
    const res = this.appendUserMessage(params, {}, undefined, steerTurn);
    if (!res.ok) return res;
    this.drainQueue();
    return { ok: true, seq: res.event.seq, route: res.route, delivery: plan.kind === 'steer' ? 'steer' : 'board' };
  }

  private planFollowUp(taskId: TaskId, seatId: SeatId, requested: FollowUpMode | undefined): FollowUpPlan {
    const turn = this.deps.turns.get(seatId);
    if (!turn || turn.taskId !== taskId) {
      return this.ctx.store.board.listQueued(taskId).some((q) => q.seatId === seatId && q.rejections.length === 0)
        ? { kind: 'queue', reason: 'behind_queue' } : { kind: 'board' };
    }
    if (requested === 'queue') return { kind: 'queue', reason: 'requested' };
    return this.deps.sessions.steerTarget(turn)
      ? { kind: 'steer', turn }
      : { kind: 'queue', reason: this.ctx.adapters[turn.backend].capabilities.steer === 'native' ? 'turn_not_steerable' : 'steer_unsupported' };
  }

  private appendUserMessage(
    draft: ComposerDraft & { clientMessageId: string },
    extra: Pick<UserMessagePayload, 'deliveryMode' | 'queuedAt'>,
    inTx?: () => void,
    steerTurn?: ActiveTurnState,
  ): { ok: true; event: BoardRecord; route: ComposerRoute } | { ok: false; rejections: MentionRejection[] } {
    const { store } = this.ctx;
    let created: BoardRecord | null = null, route: ComposerRoute | null = null, rejections: MentionRejection[] = [], resumed: Task | null = null;
    store.tx(() => {
      const res = resolveRoute(store, draft);
      if (res.rejections.length > 0 || !res.route) { rejections = res.rejections; return; }
      route = res.route;
      const now = this.ctx.now();
      const attachments = Array.isArray(draft.attachments) && draft.attachments.length ? draft.attachments : undefined;
      const body = draft.text.trim() ? draft.text : attachments ? attachments.map((a) => `[${a.kind === 'image' ? '图片' : '文件'}: ${a.name}]`).join(' ') : draft.text;
      const payload: UserMessagePayload | undefined = attachments || steerTurn || extra.deliveryMode !== undefined
        ? { route: res.route, mentions: draft.mentions, ...(attachments ? { attachments } : {}), ...extra, ...(steerTurn ? { deliveryMode: 'steer' } : {}) } : undefined;
      const ev = store.board.appendEvent({ taskId: draft.taskId, kind: 'user_message', from: { kind: 'user' }, body, payload, turnId: steerTurn?.turnId, kernelTurnId: steerTurn?.kernelTurnId, route: res.route, clientMessageId: draft.clientMessageId, createdAt: now });
      store.board.insertDelivery(draft.taskId, ev.seq, recipientOf(res), res.route.mode);
      for (const m of res.mentions) store.board.insertMention(draft.taskId, ev.seq, m.seatId, m.start, m.end);
      resumed = this.applyUserInput(draft.taskId, now, ev.seq === 1 ? deriveTitle(body) : null);
      inTx?.();
      created = store.board.getEvent(draft.taskId, ev.seq)!;
    });
    if (rejections.length > 0 || !created || !route) return { ok: false, rejections };
    if (resumed) this.ctx.emit('task/updated', { task: resumed });
    this.ctx.emit('board/appended', { event: created });
    return { ok: true, event: created, route };
  }

  private applyUserInput(taskId: TaskId, now: number, firstTitle: string | null): Task | null {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId)!;
    store.tasks.updateTaskExt(taskId, { pingpongCount: 0, stallStage: 0, pauseReason: null });
    const patch: Partial<Pick<Task, 'status' | 'title'>> = {};
    if (task.status === 'paused') patch.status = 'active';
    if (firstTitle && task.title === '新任务') patch.title = firstTitle;
    if (Object.keys(patch).length) { store.tasks.updateTask(taskId, patch, now); return store.tasks.getTask(taskId)!; }
    store.tasks.touchTask(taskId, now);
    return null;
  }

  listQueue(taskId: TaskId): QueuedMessage[] {
    requireTask(this.ctx.store, taskId);
    return this.ctx.store.board.listQueued(taskId);
  }

  updateQueued(params: { taskId: TaskId; queueId: QueuedMessageId; text: string; mentions: DraftMention[]; attachments?: DraftAttachment[] }): { ok: true; item: QueuedMessage } | { ok: false; rejections: MentionRejection[] } {
    const { store } = this.ctx;
    const item = store.board.getQueued(params.taskId, params.queueId);
    if (!item) throw new KernelError('not_found', `queued message ${params.queueId} not found (already delivered or removed)`);
    const res = resolveRoute(store, { taskId: params.taskId, text: params.text, mentions: Array.isArray(params.mentions) ? params.mentions : [], focusSeatId: item.focusSeatId });
    if (res.rejections.length > 0 || !res.route) return { ok: false, rejections: res.rejections };
    const updated: QueuedMessage = { ...item, seatId: recipientOf(res), route: res.route, text: params.text, mentions: res.mentions, attachments: Array.isArray(params.attachments) ? params.attachments : item.attachments, rejections: [], updatedAt: this.ctx.now() };
    store.board.updateQueued(updated);
    this.emitQueue(params.taskId);
    this.drainNow();
    return { ok: true, item: store.board.getQueued(params.taskId, params.queueId) ?? updated };
  }

  removeQueued(taskId: TaskId, queueId: QueuedMessageId): { ok: true; removed: boolean } {
    requireTask(this.ctx.store, taskId);
    const removed = this.ctx.store.board.deleteQueued(taskId, queueId);
    if (removed) { this.emitQueue(taskId); this.drainQueue(); }
    return { ok: true, removed };
  }

  async sendQueuedNow(taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt'): Promise<QueueSendNowResult> {
    const { store } = this.ctx;
    if (strategy !== undefined && strategy !== 'steer' && strategy !== 'interrupt') throw new KernelError('bad_request', `invalid strategy: ${String(strategy)}`);
    const item = store.board.getQueued(taskId, queueId);
    if (!item) throw new KernelError('not_found', `queued message ${queueId} not found (already delivered or removed)`);
    const rawTurn = this.deps.turns.get(item.seatId);
    const turn = rawTurn && rawTurn.taskId === taskId ? rawTurn : null;
    const steerable = turn && this.deps.sessions.steerTarget(turn);
    if (turn && strategy === 'steer' && !steerable) throw new KernelError('conflict', '目标成员当前回合暂时无法插话，请等待排队投递');

    const promoted: QueuedMessage = { ...item, sendNowAt: item.sendNowAt ?? this.ctx.now(), updatedAt: this.ctx.now() };
    store.board.updateQueued(promoted);
    this.emitQueue(taskId);

    if (!turn) { this.drainNow(); return this.sendNowOutcome(taskId, promoted); }
    if (strategy !== 'interrupt') {
      if (!steerable) return this.sendNowOutcome(taskId, promoted);
      if (this.deliverQueued(promoted, { queuedAt: item.createdAt }, turn)) this.drainNow();
      return this.sendNowOutcome(taskId, promoted);
    }
    if (!turn.sessionId || !(await this.deps.sessions.interruptHandle(turn.sessionId))) return this.sendNowOutcome(taskId, promoted);
    const after = store.board.getQueued(taskId, queueId);
    return after ? { ok: true, outcome: 'interrupting', seq: null, item: after } : this.sendNowOutcome(taskId, promoted);
  }

  private sendNowOutcome(taskId: TaskId, item: QueuedMessage): QueueSendNowResult {
    const still = this.ctx.store.board.getQueued(taskId, item.id);
    if (still) return { ok: true, outcome: 'pending', seq: null, item: still };
    const ev = this.ctx.store.board.eventByClientId(taskId, item.clientMessageId);
    if (!ev) return { ok: true, outcome: 'pending', seq: null, item };
    return { ok: true, outcome: (ev.event.payload as UserMessagePayload | null)?.deliveryMode === 'steer' ? 'steered' : 'dispatched', seq: ev.event.seq };
  }

  private deliverQueued(item: QueuedMessage, extra: Pick<UserMessagePayload, 'deliveryMode' | 'queuedAt'>, steerTurn?: ActiveTurnState): boolean {
    const { store } = this.ctx;
    const draft = { taskId: item.taskId, text: item.text, mentions: item.mentions, focusSeatId: item.focusSeatId, attachments: item.attachments.length ? item.attachments : undefined, clientMessageId: item.clientMessageId };
    const pre = resolveRoute(store, draft);
    if (pre.rejections.length > 0 || !pre.route) { this.markQueuedRejected(item, pre.rejections); return false; }
    if (steerTurn) this.deps.turns.flushSegment(item.taskId, recipientOf(pre));
    const res = this.appendUserMessage(draft, extra, () => store.board.deleteQueued(item.taskId, item.id), steerTurn);
    if (!res.ok) { this.markQueuedRejected(item, res.rejections); return false; }
    this.emitQueue(item.taskId);
    return true;
  }

  private markQueuedRejected(item: QueuedMessage, rejections: MentionRejection[]): void {
    if (JSON.stringify(item.rejections) === JSON.stringify(rejections)) return;
    this.ctx.store.board.updateQueued({ ...item, rejections, updatedAt: this.ctx.now() });
    this.emitQueue(item.taskId);
  }

  private emitQueue(taskId: TaskId): void { this.ctx.emit('queue/updated', { taskId, queue: this.ctx.store.board.listQueued(taskId) }); }

  private collectQueueHeads(): Map<string, QueuedMessage[]> {
    const { store } = this.ctx, heads = new Map<string, QueuedMessage[]>();
    for (const item of store.board.listQueued()) {
      const seat = store.tasks.getSeat(item.taskId, item.seatId);
      if (seat && seat.lifecycle !== 'active') {
        const pre = resolveRoute(store, { taskId: item.taskId, text: item.text, mentions: item.mentions, focusSeatId: item.focusSeatId });
        if (pre.rejections.length) this.markQueuedRejected(item, pre.rejections);
        continue;
      }
      if (item.rejections.length) continue;
      const k = `${item.taskId}/${item.seatId}`;
      (heads.get(k) ?? (heads.set(k, []), heads.get(k)!)).push(item);
    }
    return heads;
  }

  private hasPendingQueuedDelivery(taskId: TaskId, seatId: SeatId): boolean {
    const seqs = this.ctx.store.board.deliveriesFor(taskId, seatId, ['pending']).map((d) => d.seq);
    return seqs.length > 0 && this.ctx.store.board.eventsBySeqs(taskId, seqs).some((e) => e.kind === 'user_message' && (e.payload as UserMessagePayload | null)?.deliveryMode === 'queued');
  }

  private boardToolsDeps() {
    return {
      ctx: this.ctx,
      pingpongLimit: this.pingpongLimit,
      flushSegment: (tid: TaskId, sid: SeatId) => this.deps.turns.flushSegment(tid, sid),
      drainQueue: () => this.drainQueue(),
    };
  }

  boardPost(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq; deliveredTo: string[] } {
    return boardPostOp(this.boardToolsDeps(), taskId, fromSeat, args);
  }

  boardRead(taskId: TaskId, callerSeat: Seat, args: Record<string, unknown>) {
    return boardReadOp(this.ctx, taskId, callerSeat, args);
  }

  handoff(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq; to: string } {
    return handoffOp(this.boardToolsDeps(), taskId, fromSeat, args);
  }

  recordSeatToSeatMessage(taskId: TaskId): void {
    recordSeatToSeatMessageOp(this.boardToolsDeps(), taskId);
  }

  resumeCollaboration(taskId: TaskId): { status: 'active' } {
    return resumeCollaborationOp(this.boardToolsDeps(), taskId);
  }

  checkStall(taskId: TaskId): void {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task || task.status !== 'active' || this.deps.hasReviewChecks(taskId)) return;
    const seats = store.tasks.listSeats(taskId).filter((s) => s.lifecycle === 'active');
    if (seats.some((s) => s.runtime === 'quota_blocked' || s.runtime === 'running' || s.runtime === 'queued' || s.runtime === 'awaiting_approval' || (s.currentSessionId && this.deps.sessions.hasBackgroundTasks(s.currentSessionId)))) return;
    if (store.board.pendingDeliveryCount(taskId) > 0 || store.workflow.pendingApprovals(taskId).length > 0 || store.gates.pendingGates(taskId, DECISION_GATE_KINDS).length > 0) return;

    const open = store.workflow.assignmentsOf(taskId).filter((a) => a.state === 'briefed' || a.state === 'working' || a.state === 'in_review' || a.state === 'changes_requested');
    if (!open.length) return;

    const pendingWork = JSON.stringify(open.map((a) => [a.id, a.state, a.reviewRound, a.updatedAt]));
    const alreadyReported = (store.board.lastSystemEvent(taskId, 'stall')?.payload as { pendingWork?: string } | null)?.pendingWork === pendingWork;
    const stage = store.tasks.taskExt(taskId).stallStage;
    if (alreadyReported && stage === 0) return;
    if (!alreadyReported) {
      const ev = store.tx(() => {
        store.tasks.updateTaskExt(taskId, { stallStage: 1 });
        const e = store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: `[停滞] 当前没有成员在执行或等待审批，仍有 ${open.length} 项交付未完成。请主控核实待办和下一步。`,
          payload: { type: 'stall', stage: 1, pendingWork }, createdAt: this.ctx.now(),
        });
        store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
        return store.board.getEvent(taskId, e.seq)!;
      });
      this.ctx.emit('board/appended', { event: ev });
      this.drainQueue();
    } else if (stage === 1) {
      store.tasks.updateTaskExt(taskId, { stallStage: 2 });
      const message = isLeadFullAccess(store, taskId)
        ? `任务「${task.title}」仍处于停滞状态，主控在收到提示后未推进。`
        : `任务「${task.title}」仍处于停滞状态（主控回合结束后无新动作），需要你介入处理。`;
      this.ctx.emit('kernel/notice', { level: 'warn', message, taskId });
    }
  }

  scheduleDrain(): void {
    if (this.ctx.isClosed()) return;
    this.drainPending = true;
    if (this.draining || this.drainMicrotaskQueued) return;
    this.drainMicrotaskQueued = true;
    queueMicrotask(() => {
      this.drainMicrotaskQueued = false;
      if (this.drainPending && !this.ctx.isClosed()) this.drainNow();
    });
  }

  drainQueue(): void { this.scheduleDrain(); }

  private drainNow(): void {
    if (this.ctx.isClosed()) return;
    if (this.draining) { this.drainPending = true; return; }
    this.draining = true; this.drainPending = false;
    try { this.runDrainPass(); }
    finally {
      this.draining = false;
      if (this.drainPending && !this.ctx.isClosed()) this.scheduleDrain();
    }
  }

  private runDrainPass(): void {
    const { store } = this.ctx;
    const queueHeads = this.collectQueueHeads();
    const candidateRows = store.tasks.drainCandidateSeats();
    if (candidateRows.length === 0) return;

    const bump = (m: Map<BackendKind, number>, k: BackendKind) => m.set(k, (m.get(k) ?? 0) + 1);
    const memberByBackend = new Map<BackendKind, number>(), leadByBackend = new Map<BackendKind, number>();
    let memberTotal = 0;
    for (const t of this.deps.turns.allActive()) {
      if (t.role === 'lead') bump(leadByBackend, t.backend);
      else { memberTotal++; bump(memberByBackend, t.backend); }
    }

    const pendingBySeat = store.board.pendingDeliveriesForSeats(candidateRows.map((c) => c.seat.id));
    const runnable = candidateRows
      .map(({ seat, firstPendingAt }) => {
        const pending = pendingBySeat.get(seat.id) ?? [];
        const queue = this.deps.turns.has(seat.id) ? [] : (queueHeads.get(`${seat.taskId}/${seat.id}`) ?? []);
        const firstP = pending.length > 0 && firstPendingAt !== null ? firstPendingAt : Infinity;
        return { seat, pending, queue, arrivedAt: Math.min(firstP, queue[0]?.createdAt ?? Infinity) };
      })
      .filter((x) => x.pending.length > 0 || x.queue.length > 0)
      .sort((a, b) => (a.seat.role === 'lead' ? 0 : 1) - (b.seat.role === 'lead' ? 0 : 1)
        || (a.seat.runtime === 'queued' ? 0 : 1) - (b.seat.runtime === 'queued' ? 0 : 1)
        || a.arrivedAt - b.arrivedAt
        || Number(a.pending[0]?.seq ?? Infinity) - Number(b.pending[0]?.seq ?? Infinity));

    const taskCache = new Map<TaskId, Task | null>();
    const getTask = (tid: TaskId): Task | null => (taskCache.has(tid) ? taskCache.get(tid)! : (taskCache.set(tid, store.tasks.getTask(tid)), taskCache.get(tid)!));

    for (const { seat, pending, queue } of runnable) {
      const task = getTask(seat.taskId);
      if (!task || this.deps.isRewinding?.(task.id) || seat.runtime === 'quota_blocked' || seat.runtime === 'failed' || this.deps.isRetiring(seat.id) || this.deps.sessions.hasCancelledLaunch(seat.id)) continue;
      const canResolvePause = task.status === 'paused' && seat.id === task.leadSeatId && pending.length > 0 &&
        isLeadFullAccess(store, task.id) && store.tasks.taskExt(task.id).pauseReason === 'pingpong_circuit_breaker';
      if (task.status !== 'active' && !canResolvePause) continue;
      if (this.deps.sessions.hasActiveContextAction(seat.id)) {
        if (!this.deps.turns.has(seat.id) && seat.runtime !== 'awaiting_approval') this.markQueued(seat, '等待会话切换完成');
        continue;
      }

      const activeTurn = this.deps.turns.get(seat.id);
      if (activeTurn) {
        const target = this.deps.sessions.steerTarget(activeTurn);
        const steerable = pending.filter((d) => !activeTurn.deferredSeqs.has(d.seq));
        if (steerable.length && target && !this.inFlightSteer.has(seat.id)) {
          const seqs = steerable.map((d) => d.seq);
          const batch = formatMailboxBatch(store, seat.taskId, seqs, seat.role === 'lead');
          store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'delivered', this.ctx.now());
          const sent = Promise.resolve().then(() => {
            if (this.deps.isRewinding?.(seat.taskId) || !this.deps.turns.isCurrent(seat.id, activeTurn)) throw new Error('steer target turn ended');
            return target.adapter.steer(target.handle, { text: batch.text, images: batch.images.length ? batch.images : undefined });
          }).then<SteerOutcome, SteerOutcome>(() => 'sent', () => 'rejected');
          let cancel!: () => void;
          const cancelled = new Promise<SteerOutcome>((resolve) => { cancel = () => resolve('cancelled'); });
          const done = Promise.race([sent, cancelled]).then((outcome) => {
            if (this.ctx.isClosed()) return;
            const current = this.deps.turns.isCurrent(seat.id, activeTurn);
            if (outcome === 'cancelled') {
              store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'unknown_outcome', this.ctx.now());
            } else if (outcome === 'rejected') {
              store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'pending', this.ctx.now());
              if (current) for (const q of seqs) activeTurn.deferredSeqs.add(q);
              this.markSteerFallback(seat.taskId, seat.id, seqs);
            } else if (current) {
              activeTurn.deliveredSeqs.push(...seqs);
            } else {
              store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'consumed', this.ctx.now());
            }
          }).finally(() => {
            if (this.inFlightSteer.get(seat.id)?.done === done) this.inFlightSteer.delete(seat.id);
            if (!this.ctx.isClosed() && store.board.deliveriesFor(seat.taskId, seat.id, ['pending']).some((d) => !activeTurn.deferredSeqs.has(d.seq))) this.scheduleDrain();
          });
          this.inFlightSteer.set(seat.id, { done, cancel });
        }
        continue;
      }

      if (seat.runtime === 'awaiting_approval' || (seat.currentSessionId && this.deps.sessions.isTurnActive(seat.currentSessionId))) continue;
      if (store.tasks.seatExt(seat.taskId, seat.id).frozenReason) { this.markQueued(seat, '等待工作树写入解锁'); continue; }
      const isLead = seat.role === 'lead';
      if (isLead && (leadByBackend.get(seat.model.backend) ?? 0) >= this.maxPerBackend) { this.markQueued(seat, '等待同引擎的主控槽位'); continue; }
      if (!isLead && (memberByBackend.get(seat.model.backend) ?? 0) >= this.maxPerBackend) { this.markQueued(seat, '等待同引擎的成员槽位'); continue; }
      if (!isLead && memberTotal >= this.maxGlobal) { this.markQueued(seat, '等待全局成员槽位'); continue; }

      let seqs = pending.map((d) => d.seq);
      if (queue.length && !this.hasPendingQueuedDelivery(seat.taskId, seat.id)) {
        for (const item of queue) if (this.deliverQueued(item, { deliveryMode: 'queued', queuedAt: item.createdAt })) break;
        seqs = store.board.deliveriesFor(seat.taskId, seat.id, ['pending']).map((d) => d.seq);
      }
      if (!seqs.length) continue;

      if (isLead) bump(leadByBackend, seat.model.backend);
      else { memberTotal++; bump(memberByBackend, seat.model.backend); }
      const turnState = this.deps.turns.begin(seat, seqs);
      store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'delivered', this.ctx.now());
      store.tasks.updateSeat(seat.taskId, seat.id, { runtime: 'running', statusReason: null });
      emitSeat(this.ctx, seat.taskId, seat.id);
      void this.deps.sessions.executeTurn(seat, turnState);
    }

    const candidates = new Set(runnable.map((x) => x.seat.id)), reconciled = new Set<TaskId>();
    for (const { seat } of candidateRows) {
      if (seat.runtime !== 'queued' || candidates.has(seat.id) || this.deps.turns.has(seat.id)) continue;
      if (store.tasks.getSeat(seat.taskId, seat.id)?.runtime !== 'queued') continue;
      store.tasks.updateSeat(seat.taskId, seat.id, { runtime: 'idle', statusReason: null });
      emitSeat(this.ctx, seat.taskId, seat.id);
      reconciled.add(seat.taskId);
    }
    if (reconciled.size) queueMicrotask(() => { if (!this.ctx.isClosed()) for (const t of reconciled) this.checkStall(t); });
  }

  private markQueued(seat: Seat, statusReason: string): void {
    if (seat.runtime === 'queued' && seat.statusReason === statusReason) return;
    this.ctx.store.tasks.updateSeat(seat.taskId, seat.id, { runtime: 'queued', statusReason });
    emitSeat(this.ctx, seat.taskId, seat.id);
  }

  private markSteerFallback(taskId: TaskId, seatId: SeatId, seqs: number[]): void {
    const { store } = this.ctx;
    let marked = 0;
    for (const ev of store.board.eventsBySeqs(taskId, seqs)) {
      const p = ev.payload as UserMessagePayload | null;
      if (ev.kind !== 'user_message' || p?.deliveryMode !== 'steer' || p.steerFallback) continue;
      store.board.markSteerFallback(taskId, ev.seq);
      marked++;
    }
    if (marked) this.ctx.emit('kernel/notice', { level: 'info', message: `@${store.tasks.getSeat(taskId, seatId)?.handle ?? seatId} 未能即时接收插话，已改为在其下一回合开始时投递。`, taskId });
  }
}
