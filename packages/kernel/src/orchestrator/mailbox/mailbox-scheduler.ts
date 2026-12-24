import type { SteerRequests } from './steer-requests';
import type { BackgroundChecks } from '../checks/background-checks';
import {
  type BackendKind,
  type BoardSeq,
  type ComposerDraft,
  type ComposerRoute,
  type ComposerSendResult,
  type ConcurrencySettings,
  type DraftAttachment,
  type DraftMention,
  type EngineSessionId,
  type FollowUpMode,
  type MentionRejection,
  type QueuedMessage,
  type QueuedMessageId,
  type QueueReason,
  type QueueSendNowResult,
  type Seat,
  type SeatId,
  type SessionHandle,
  type Task,
  type TaskId,
  type UserMessagePayload,
} from '@swarmide/shared';
import type { KernelAdapter } from '../../adapters/types';
import { KernelError } from '../../errors';
import { newId } from '../../util/ids';
import { boardPost as boardPostOp, boardRead as boardReadOp, handoff as handoffOp } from '../board-tools';
import {
  DEFAULT_MAX_GLOBAL_CONCURRENT,
  DEFAULT_MAX_PER_BACKEND_CONCURRENT,
  persistConcurrencySettings,
  readStoredConcurrencySettings,
  resolveConcurrencyLimit,
} from './concurrency-settings';
import { type ActiveTurnState, emitSeat, requireTask, type OrchestratorContext } from '../context';
import {
  checkHostInterruptWake,
  consumeHostInterruptOnWake,
  dropStaleSeatResumes,
  releaseQueuedFromHostInterruptBarrier,
} from '../sessions/host-interrupt-barriers';
import { resolveRoute } from './router';
import { checkStall } from './stall-check';
import { steerIntoActiveTurn, type SteerDeliveryDeps } from './steer-delivery';
import { appendUserMessage, applyUserInput, recipientOf } from './user-input';
import type { TurnStream } from '../turns/turn-stream';

export { DEFAULT_MAX_GLOBAL_CONCURRENT, DEFAULT_MAX_PER_BACKEND_CONCURRENT, resolveConcurrencyLimit };

interface MailboxSessionPort {
  steerTarget(turn: ActiveTurnState): { adapter: KernelAdapter; handle: SessionHandle } | null;
  isTurnActive(id: EngineSessionId): boolean;
  compactingSince(id: EngineSessionId): number | null;
  hasActiveContextAction(seatId: SeatId): boolean;
  hasBackgroundTasks(id: EngineSessionId): boolean;
  interruptHandle(sessionId: EngineSessionId): Promise<boolean>;
  executeTurn(seat: Seat, turnState: ActiveTurnState): Promise<void>;
  hasCancelledLaunch(seatId: SeatId): boolean;
}

export interface MailboxSchedulerOptions {
  maxGlobalConcurrent?: number;
  maxPerBackendConcurrent?: number;
}
export interface MailboxSchedulerDeps {
  readonly turns: TurnStream;
  readonly sessions: MailboxSessionPort;
  readonly retiring: ReadonlySet<SeatId>;
  readonly rewinding: ReadonlySet<TaskId>;
  readonly steer: SteerRequests;
  readonly checks: BackgroundChecks;
  readonly pendingAutoResumeSeq?: (seatId: SeatId) => number | undefined;
}

type FollowUpPlan = { kind: 'board' } | { kind: 'steer'; turn: ActiveTurnState } | { kind: 'queue'; reason: QueueReason };

export class MailboxScheduler {
  maxGlobal: number;
  maxPerBackend: number;
  private draining = false;
  private drainPending = false;
  private drainMicrotaskQueued = false;
  private startupHold = false;
  private readonly pendingUnknownNotice = new Map<SeatId, number[]>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: MailboxSchedulerDeps,
    opts: MailboxSchedulerOptions = {},
  ) {
    const stored = readStoredConcurrencySettings(ctx.store);
    this.maxGlobal = resolveConcurrencyLimit(
      opts.maxGlobalConcurrent ?? stored.maxGlobalConcurrent,
      'SWARMIDE_MAX_GLOBAL_CONCURRENT',
      DEFAULT_MAX_GLOBAL_CONCURRENT,
    );
    this.maxPerBackend = resolveConcurrencyLimit(
      opts.maxPerBackendConcurrent ?? stored.maxPerBackendConcurrent,
      'SWARMIDE_MAX_PER_BACKEND_CONCURRENT',
      DEFAULT_MAX_PER_BACKEND_CONCURRENT,
    );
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

  previewRoute(draft: ComposerDraft): { route: ComposerRoute | null; rejections: MentionRejection[] } {
    const res = resolveRoute(this.ctx.store, draft);
    return { route: res.route, rejections: res.rejections };
  }

  sendMessage(params: ComposerDraft & { clientMessageId: string }): ComposerSendResult {
    const { store } = this.ctx;
    if (!params.clientMessageId || typeof params.clientMessageId !== 'string')
      throw new KernelError('bad_request', 'clientMessageId is required');
    const mode = params.followUpMode;
    if (mode !== undefined && mode !== 'steer' && mode !== 'queue')
      throw new KernelError('bad_request', `invalid followUpMode: ${String(mode)}`);

    const existing = store.board.eventByClientId(params.taskId, params.clientMessageId);
    if (existing) {
      const dm = (existing.event.payload as UserMessagePayload | null)?.deliveryMode;
      return {
        ok: true,
        seq: existing.event.seq,
        route: existing.route ?? { mode: 'lead', mentions: [] },
        delivery: dm === 'steer' ? 'steer' : 'board',
      };
    }
    const queuedAlready = store.board.queuedByClientId(params.taskId, params.clientMessageId);
    if (queuedAlready) return { ok: true, seq: null, route: queuedAlready.route, delivery: 'queued', queued: queuedAlready };

    if (store.tasks.getTask(params.taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档，请先恢复再发送');
    const pre = resolveRoute(store, params);
    if (pre.rejections.length > 0 || !pre.route) return { ok: false, rejections: pre.rejections };
    const recipient = recipientOf(pre);
    this.requireChatRecipient(params.taskId, recipient);
    const plan = this.planFollowUp(params.taskId, recipient, mode);

    if (plan.kind === 'queue') {
      const now = this.ctx.now();
      const item: QueuedMessage = {
        id: newId('q') as QueuedMessageId,
        taskId: params.taskId,
        seatId: recipient,
        route: pre.route,
        clientMessageId: params.clientMessageId,
        text: params.text,
        mentions: pre.mentions,
        focusSeatId: params.focusSeatId ?? null,
        attachments: Array.isArray(params.attachments) ? params.attachments : [],
        reason: plan.reason,
        rejections: [],
        sendNowAt: null,
        createdAt: now,
        updatedAt: now,
      };
      const resumed = store.tx(() => {
        store.board.insertQueued(item);
        return applyUserInput(this.ctx, params.taskId, now, null);
      });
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
    const res = appendUserMessage(this.ctx, params, {}, undefined, steerTurn);
    if (!res.ok) return res;
    this.drainQueue();
    return { ok: true, seq: res.event.seq, route: res.route, delivery: plan.kind === 'steer' ? 'steer' : 'board' };
  }

  private planFollowUp(taskId: TaskId, seatId: SeatId, requested: FollowUpMode | undefined): FollowUpPlan {
    const turn = this.deps.turns.get(seatId);
    if (!turn || turn.taskId !== taskId) {
      return this.ctx.store.board.listQueued(taskId).some((q) => q.seatId === seatId && q.rejections.length === 0)
        ? { kind: 'queue', reason: 'behind_queue' }
        : { kind: 'board' };
    }
    if (requested === 'queue') return { kind: 'queue', reason: 'requested' };
    return this.deps.sessions.steerTarget(turn)
      ? { kind: 'steer', turn }
      : {
          kind: 'queue',
          reason: this.ctx.adapters[turn.backend].capabilities.steer === 'native' ? 'turn_not_steerable' : 'steer_unsupported',
        };
  }

  private requireChatRecipient(taskId: TaskId, recipient: SeatId): void {
    const task = requireTask(this.ctx.store, taskId);
    if (task.status === 'completed' && recipient !== task.leadSeatId) {
      throw new KernelError('conflict', '任务已合入，请把后续消息发给主控');
    }
  }

  updateQueued(params: {
    taskId: TaskId;
    queueId: QueuedMessageId;
    text: string;
    mentions: DraftMention[];
    attachments?: DraftAttachment[];
  }): { ok: true; item: QueuedMessage } | { ok: false; rejections: MentionRejection[] } {
    const { store } = this.ctx;
    const item = store.board.getQueued(params.taskId, params.queueId);
    if (!item) throw new KernelError('not_found', `queued message ${params.queueId} not found (already delivered or removed)`);
    const res = resolveRoute(store, {
      taskId: params.taskId,
      text: params.text,
      mentions: Array.isArray(params.mentions) ? params.mentions : [],
      focusSeatId: item.focusSeatId,
    });
    if (res.rejections.length > 0 || !res.route) return { ok: false, rejections: res.rejections };
    const recipient = recipientOf(res);
    this.requireChatRecipient(params.taskId, recipient);
    const updated: QueuedMessage = {
      ...item,
      seatId: recipient,
      route: res.route,
      text: params.text,
      mentions: res.mentions,
      attachments: Array.isArray(params.attachments) ? params.attachments : item.attachments,
      rejections: [],
      updatedAt: this.ctx.now(),
    };
    store.board.updateQueued(updated);
    this.emitQueue(params.taskId);
    this.drainNow();
    return { ok: true, item: store.board.getQueued(params.taskId, params.queueId) ?? updated };
  }

  removeQueued(taskId: TaskId, queueId: QueuedMessageId): { ok: true; removed: boolean } {
    requireTask(this.ctx.store, taskId);
    const removed = this.ctx.store.board.deleteQueued(taskId, queueId);
    if (removed) {
      this.emitQueue(taskId);
      this.drainQueue();
    }
    return { ok: true, removed };
  }

  async sendQueuedNow(taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt'): Promise<QueueSendNowResult> {
    const { store } = this.ctx;
    if (strategy !== undefined && strategy !== 'steer' && strategy !== 'interrupt')
      throw new KernelError('bad_request', `invalid strategy: ${String(strategy)}`);
    const item = store.board.getQueued(taskId, queueId);
    if (!item) throw new KernelError('not_found', `queued message ${queueId} not found (already delivered or removed)`);
    this.requireChatRecipient(taskId, item.seatId);
    const rawTurn = this.deps.turns.get(item.seatId);
    const turn = rawTurn && rawTurn.taskId === taskId ? rawTurn : null;
    const steerable = turn && this.deps.sessions.steerTarget(turn);
    if (turn && strategy === 'steer' && !steerable) throw new KernelError('conflict', '目标成员当前回合暂时无法插话，请等待排队投递');

    const promoted: QueuedMessage = { ...item, sendNowAt: item.sendNowAt ?? this.ctx.now(), updatedAt: this.ctx.now() };
    store.tx(() => {
      store.board.updateQueued(promoted);
      releaseQueuedFromHostInterruptBarrier(store, item.seatId, item.id);
    });
    this.emitQueue(taskId);

    if (!turn) {
      this.drainNow();
      return this.sendNowOutcome(taskId, promoted);
    }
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
    return {
      ok: true,
      outcome: (ev.event.payload as UserMessagePayload | null)?.deliveryMode === 'steer' ? 'steered' : 'dispatched',
      seq: ev.event.seq,
    };
  }

  private deliverQueued(
    item: QueuedMessage,
    extra: Pick<UserMessagePayload, 'deliveryMode' | 'queuedAt'>,
    steerTurn?: ActiveTurnState,
  ): boolean {
    const { store } = this.ctx;
    const draft = {
      taskId: item.taskId,
      text: item.text,
      mentions: item.mentions,
      focusSeatId: item.focusSeatId,
      attachments: item.attachments.length ? item.attachments : undefined,
      clientMessageId: item.clientMessageId,
    };
    const pre = resolveRoute(store, draft);
    if (pre.rejections.length > 0 || !pre.route) {
      this.markQueuedRejected(item, pre.rejections);
      return false;
    }
    if (steerTurn) this.deps.turns.flushSegment(item.taskId, recipientOf(pre));
    const res = appendUserMessage(this.ctx, draft, extra, () => store.board.deleteQueued(item.taskId, item.id), steerTurn);
    if (!res.ok) {
      this.markQueuedRejected(item, res.rejections);
      return false;
    }
    this.emitQueue(item.taskId);
    return true;
  }

  private markQueuedRejected(item: QueuedMessage, rejections: MentionRejection[]): void {
    if (JSON.stringify(item.rejections) === JSON.stringify(rejections)) return;
    this.ctx.store.board.updateQueued({ ...item, rejections, updatedAt: this.ctx.now() });
    this.emitQueue(item.taskId);
  }

  private emitQueue(taskId: TaskId): void {
    this.ctx.emit('queue/updated', { taskId, queue: this.ctx.store.board.listQueued(taskId) });
  }

  private collectQueueHeads(): Map<string, QueuedMessage[]> {
    const { store } = this.ctx,
      heads = new Map<string, QueuedMessage[]>();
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
    return (
      seqs.length > 0 &&
      this.ctx.store.board
        .eventsBySeqs(taskId, seqs)
        .some((e) => e.kind === 'user_message' && (e.payload as UserMessagePayload | null)?.deliveryMode === 'queued')
    );
  }

  private runnableSeqs(task: Task, seqs: BoardSeq[]): BoardSeq[] {
    return task.status === 'completed' ? this.ctx.store.board.userMessageSeqs(task.id, seqs) : seqs;
  }

  private boardToolsDeps() {
    return {
      ctx: this.ctx,
      flushSegment: (tid: TaskId, sid: SeatId) => this.deps.turns.flushSegment(tid, sid),
      drainQueue: () => this.drainQueue(),
    };
  }

  boardPost(taskId: TaskId, fromSeat: Seat, args: Parameters<typeof boardPostOp>[3]) {
    return boardPostOp(this.boardToolsDeps(), taskId, fromSeat, args);
  }

  boardRead(taskId: TaskId, callerSeat: Seat, args: Parameters<typeof boardReadOp>[3]) {
    return boardReadOp(this.ctx, taskId, callerSeat, args);
  }

  handoff(taskId: TaskId, fromSeat: Seat, args: Parameters<typeof handoffOp>[3]): { seq: BoardSeq; to: string } {
    return handoffOp(this.boardToolsDeps(), taskId, fromSeat, args);
  }

  checkStall(taskId: TaskId): void {
    checkStall(this.ctx, this.deps, taskId, () => this.drainQueue());
  }

  private steerDeps(): SteerDeliveryDeps {
    return {
      ...this.deps,
      runnableSeqs: (task, seqs) => this.runnableSeqs(task, seqs),
      scheduleDrain: () => this.scheduleDrain(),
    };
  }

  setStartupHold(hold: boolean): void {
    this.startupHold = hold;
    if (!hold && this.drainPending && !this.ctx.isClosed()) this.scheduleDrain();
  }

  scheduleDrain(): void {
    if (this.ctx.isClosed()) return;
    this.drainPending = true;
    if (this.startupHold || this.draining || this.drainMicrotaskQueued) return;
    this.drainMicrotaskQueued = true;
    queueMicrotask(() => {
      this.drainMicrotaskQueued = false;
      if (!this.startupHold && this.drainPending && !this.ctx.isClosed()) this.drainNow();
    });
  }

  drainQueue(): void {
    this.scheduleDrain();
  }

  private drainNow(): void {
    if (this.ctx.isClosed()) return;
    if (this.startupHold) {
      this.drainPending = true;
      return;
    }
    if (this.draining) {
      this.drainPending = true;
      return;
    }
    this.draining = true;
    this.drainPending = false;
    try {
      this.runDrainPass();
    } finally {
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
    const memberByBackend = new Map<BackendKind, number>(),
      leadByBackend = new Map<BackendKind, number>();
    let memberTotal = 0;
    for (const t of this.deps.turns.allActive()) {
      if (t.role === 'lead') bump(leadByBackend, t.backend);
      else {
        memberTotal++;
        bump(memberByBackend, t.backend);
      }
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
      .sort(
        (a, b) =>
          (a.seat.role === 'lead' ? 0 : 1) - (b.seat.role === 'lead' ? 0 : 1) ||
          (a.seat.runtime === 'queued' ? 0 : 1) - (b.seat.runtime === 'queued' ? 0 : 1) ||
          a.arrivedAt - b.arrivedAt ||
          Number(a.pending[0]?.seq ?? Infinity) - Number(b.pending[0]?.seq ?? Infinity),
      );

    const taskCache = new Map<TaskId, Task | null>();
    const getTask = (tid: TaskId): Task | null =>
      taskCache.has(tid) ? taskCache.get(tid)! : (taskCache.set(tid, store.tasks.getTask(tid)), taskCache.get(tid)!);

    for (const { seat, pending, queue } of runnable) {
      const task = getTask(seat.taskId);
      if (
        !task ||
        this.deps.rewinding.has(task.id) ||
        seat.runtime === 'quota_blocked' ||
        seat.runtime === 'failed' ||
        this.deps.retiring.has(seat.id) ||
        this.deps.sessions.hasCancelledLaunch(seat.id)
      )
        continue;
      const canContinueChat = task.status === 'completed' && seat.id === task.leadSeatId;
      if (task.status !== 'active' && !canContinueChat) continue;

      const hostWake = checkHostInterruptWake(store, seat, pending, queue, this.deps.pendingAutoResumeSeq?.(seat.id));
      if (hostWake === 'hold') continue;
      const staleResumeCutoff = hostWake === 'pass' ? null : hostWake.staleResumeCutoff;
      const wakeFromHostInterrupt = () => {
        if (hostWake === 'pass') return;
        const unknownSeqs = consumeHostInterruptOnWake(store, seat);
        if (unknownSeqs.length) this.pendingUnknownNotice.set(seat.id, unknownSeqs);
      };

      const compacting = seat.currentSessionId !== null && this.deps.sessions.compactingSince(seat.currentSessionId) !== null;
      if (this.deps.sessions.hasActiveContextAction(seat.id) || (compacting && !this.deps.turns.has(seat.id))) {
        if (!this.deps.turns.has(seat.id) && seat.runtime !== 'awaiting_approval') {
          wakeFromHostInterrupt();
          this.markQueued(seat, compacting ? '等待上下文压缩完成' : '等待会话切换完成');
        }
        continue;
      }

      const activeTurn = this.deps.turns.get(seat.id);
      if (activeTurn) {
        steerIntoActiveTurn(this.ctx, this.steerDeps(), task, seat, pending, activeTurn);
        continue;
      }

      if (seat.runtime === 'awaiting_approval' || (seat.currentSessionId && this.deps.sessions.isTurnActive(seat.currentSessionId)))
        continue;
      const isLead = seat.role === 'lead';
      const holdReason = store.tasks.seatExt(seat.taskId, seat.id).frozenReason
        ? '等待工作树写入解锁'
        : isLead
          ? (leadByBackend.get(seat.model.backend) ?? 0) >= this.maxPerBackend
            ? '等待同引擎的主控槽位'
            : null
          : (memberByBackend.get(seat.model.backend) ?? 0) >= this.maxPerBackend
            ? '等待同引擎的成员槽位'
            : memberTotal >= this.maxGlobal
              ? '等待全局成员槽位'
              : null;
      if (holdReason) {
        wakeFromHostInterrupt();
        this.markQueued(seat, holdReason);
        continue;
      }

      let seqs = dropStaleSeatResumes(
        store,
        seat,
        this.runnableSeqs(
          task,
          pending.map((d) => d.seq),
        ),
        staleResumeCutoff,
        this.ctx.now(),
      );
      if (queue.length && !this.hasPendingQueuedDelivery(seat.taskId, seat.id)) {
        for (const item of queue) if (this.deliverQueued(item, { deliveryMode: 'queued', queuedAt: item.createdAt })) break;
        seqs = this.runnableSeqs(
          task,
          store.board.deliveriesFor(seat.taskId, seat.id, ['pending']).map((d) => d.seq),
        );
      }
      if (!seqs.length) continue;

      wakeFromHostInterrupt();
      if (isLead) bump(leadByBackend, seat.model.backend);
      else {
        memberTotal++;
        bump(memberByBackend, seat.model.backend);
      }
      const turnState = this.deps.turns.begin(seat, seqs);
      const unknownNotice = this.pendingUnknownNotice.get(seat.id);
      if (unknownNotice) {
        this.pendingUnknownNotice.delete(seat.id);
        turnState.interruptedUnknownSeqs = unknownNotice;
      }
      store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'delivered', this.ctx.now());
      store.tasks.updateSeat(seat.taskId, seat.id, { runtime: 'running', statusReason: null });
      emitSeat(this.ctx, seat.taskId, seat.id);
      void this.deps.sessions.executeTurn(seat, turnState);
    }

    const candidates = new Set(runnable.map((x) => x.seat.id)),
      reconciled = new Set<TaskId>();
    for (const { seat } of candidateRows) {
      if (seat.runtime !== 'queued' || candidates.has(seat.id) || this.deps.turns.has(seat.id)) continue;
      if (store.tasks.getSeat(seat.taskId, seat.id)?.runtime !== 'queued') continue;
      store.tasks.updateSeat(seat.taskId, seat.id, { runtime: 'idle', statusReason: null });
      emitSeat(this.ctx, seat.taskId, seat.id);
      reconciled.add(seat.taskId);
    }
    if (reconciled.size)
      queueMicrotask(() => {
        if (!this.ctx.isClosed()) for (const t of reconciled) this.checkStall(t);
      });
  }

  private markQueued(seat: Seat, statusReason: string): void {
    if (seat.runtime === 'queued' && seat.statusReason === statusReason) return;
    this.ctx.store.tasks.updateSeat(seat.taskId, seat.id, { runtime: 'queued', statusReason });
    emitSeat(this.ctx, seat.taskId, seat.id);
  }
}
