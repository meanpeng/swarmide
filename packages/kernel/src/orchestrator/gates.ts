import {
  BACKEND_LABEL,
  DECISION_GATE_KINDS,
  askUserTitle,
  defaultAskUserAnswers,
  formatAskUserAnswer,
  formatLocalDateTime,
  type AnswerAskUserParams,
  type AnswerAskUserResult,
  type AskUserAnswerPayload,
  type AskUserResolvedBy,
  type BackendKind,
  type CancelAskUserResult,
  type PauseAskUserTimeoutResult,
  type BoardRecord,
  type BoardSeq,
  type DecisionGateKind,
  type DecisionOwner,
  type ModelRef,
  type QuotaBlockedGatePayload,
  type Seat,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import type { McpArgs } from '../mcp/schemas';
import {
  ALL_BACKENDS,
  emitTask,
  fromSnapshotOf,
  notifyLeadSystem,
  requireTask,
  supersededGatePayload,
  type OrchestratorContext,
  type SeatWorktreeSummary,
} from './context';
import { askUserReceiptBody, canonicalAskUserAnswers, formatTimeout, type StoredAskUserGate } from './ask-user-answers';
import type { TurnStream } from './turns/turn-stream';

export interface PendingDecisionGate {
  seq: BoardSeq;
  kind: DecisionGateKind;
  title: string;
  createdAt: BoardRecord['createdAt'];
  event: BoardRecord;
}

export class DecisionGates {
  private readonly quotaRetries = new Map<SeatId, ReturnType<typeof setTimeout>>();
  /** 主控向用户提问的自动采纳倒计时，key = `${taskId}:${gateSeq}`。 */
  private readonly askTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly turns: TurnStream,
    private readonly retrySeat: (taskId: TaskId, seatId: SeatId) => Promise<unknown>,
    private readonly interruptTaskSessions: (taskId: TaskId) => Promise<void> = async () => {},
  ) {}

  shutdown(): void {
    for (const timer of this.quotaRetries.values()) clearTimeout(timer);
    this.quotaRetries.clear();
    for (const timer of this.askTimers.values()) clearTimeout(timer);
    this.askTimers.clear();
  }

  pending(taskId: TaskId, owner?: 'lead' | 'user'): PendingDecisionGate[] {
    return this.ctx.store.gates
      .pendingGates(taskId, DECISION_GATE_KINDS)
      .filter((event) => owner === undefined || ((event.payload as DecisionOwner).decisionOwner ?? 'user') === owner)
      .map((e) => ({
        seq: e.seq,
        kind: (e.payload as { type: DecisionGateKind }).type,
        title: e.body,
        createdAt: e.createdAt,
        event: e,
      }));
  }

  /** Kernel start / task resume: re-arm quota retries that were waiting for a reset. */
  restoreQuotaRetries(taskId: TaskId): void {
    const seen = new Set<SeatId>();
    for (const event of this.ctx.store.gates.scheduledQuotaWaits(taskId)) {
      const payload = event.payload as QuotaBlockedGatePayload;
      if (seen.has(payload.seatId)) continue;
      seen.add(payload.seatId);
      this.scheduleQuotaRetry(taskId, event.seq, payload);
    }
  }

  private scheduleQuotaRetry(taskId: TaskId, seq: BoardSeq, payload: QuotaBlockedGatePayload): void {
    const { store } = this.ctx;
    const { seatId, resetsAt } = payload;
    const seat = store.tasks.getSeat(taskId, seatId);
    if (
      resetsAt === null ||
      seat?.runtime !== 'quota_blocked' ||
      seat.model.backend !== payload.backend ||
      seat.model.modelId !== payload.modelId
    )
      return;
    const previous = this.quotaRetries.get(seatId);
    if (previous) clearTimeout(previous);
    const delay = Math.min(Math.max(0, resetsAt - this.ctx.now()), 2_147_483_647);
    const timer = setTimeout(() => {
      this.quotaRetries.delete(seatId);
      if (this.ctx.isClosed()) return;
      const current = store.tasks.getSeat(taskId, seatId);
      const task = store.tasks.getTask(taskId);
      if (
        !task ||
        (task.status !== 'active' && task.status !== 'paused') ||
        current?.lifecycle !== 'active' ||
        current.runtime !== 'quota_blocked' ||
        current.model.backend !== payload.backend ||
        current.model.modelId !== payload.modelId
      )
        return;
      const live = store.gates.getGateEvent(taskId, seq)?.payload as QuotaBlockedGatePayload | undefined;
      if (
        !live ||
        live.resetsAt !== resetsAt ||
        live.retryAttemptedAt !== undefined ||
        (live.status !== 'pending' && live.decision !== 'wait')
      )
        return;
      if (this.ctx.now() < resetsAt) {
        this.scheduleQuotaRetry(taskId, seq, live);
        return;
      }
      store.gates.updatePayload(taskId, seq, live.status, { ...live, retryAttemptedAt: this.ctx.now() });
      this.emitGateUpdated(taskId, seq);
      void this.retrySeat(taskId, seatId).catch((error: unknown) => {
        if (this.ctx.isClosed()) return;
        notifyLeadSystem(
          this.ctx,
          taskId,
          task.leadSeatId,
          `@${payload.seatHandle} 等待额度后重试失败：${error instanceof Error ? error.message : String(error)}。请主控决定下一步。`,
          {
            refs: [seq],
            drain: true,
            payload: { type: 'quota_retry_failed', gateSeq: seq, seatId, error: error instanceof Error ? error.message : String(error) },
          },
        );
      });
    }, delay);
    timer.unref();
    this.quotaRetries.set(seatId, timer);
  }

  emitGateUpdated(taskId: TaskId, seq: BoardSeq): void {
    const ev = this.ctx.store.gates.getGateEvent(taskId, seq);
    if (ev) this.ctx.emit('board/updated', { event: ev });
  }

  reconcileStale(taskId: TaskId, reconcileEscalations?: (taskId: TaskId) => BoardSeq[]): BoardSeq[] {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task || task.status === 'archived') return [];
    const updated = reconcileEscalations ? [...reconcileEscalations(taskId)] : [];
    const now = this.ctx.now(),
      touched: BoardSeq[] = [];
    store.tx(() => {
      for (const ev of store.gates.pendingGates(taskId, ['quota_blocked', 'ask_user', 'staffing_proposal'])) {
        const gp = ev.payload as Record<string, unknown> & { type: string };
        let note: string | null = null;
        if (gp.type === 'quota_blocked') {
          const seat = store.tasks.getSeat(taskId, gp.seatId as SeatId);
          if (!seat || seat.lifecycle !== 'active' || seat.runtime !== 'quota_blocked' || task.status === 'completed')
            note = '该成员已恢复或已不在岗，额度受阻已自动收口。';
        } else if (gp.type === 'ask_user') {
          const asker = typeof gp.askerSeatId === 'string' ? store.tasks.getSeat(taskId, gp.askerSeatId as SeatId) : null;
          if (task.status === 'completed') note = '任务已完成，该提问已自动收口。';
          else if (asker?.lifecycle === 'dismissed') note = `@${asker.handle} 已离岗，该提问已自动收口。`;
        } else if (gp.type === 'staffing_proposal' && task.status === 'completed') note = '任务已完成，该招聘提议已自动收口。';
        if (note === null) continue;
        store.gates.updatePayload(taskId, ev.seq, 'pending', supersededGatePayload(gp, note, now));
        if (gp.type === 'ask_user') this.clearAskTimer(taskId, ev.seq);
        touched.push(ev.seq);
      }
    });
    for (const seq of touched) this.emitGateUpdated(taskId, seq);
    return [...updated, ...touched];
  }

  quotaResetsAt(backend: BackendKind): number | null {
    const windows = this.ctx.store.runtime
      .latestQuotas()
      .filter((q) => q.backend === backend)
      .flatMap((q) => q.windows);
    const times = (list: typeof windows) => list.map((w) => w.resetsAt).filter((t): t is number => typeof t === 'number');
    const exhausted = times(windows.filter((w) => w.status === 'exhausted'));
    if (exhausted.length) return Math.max(...exhausted);
    const any = times(windows);
    return any.length ? Math.min(...any) : null;
  }

  private noQuotaReplacement(blocked: BackendKind): boolean {
    const quotas = this.ctx.store.runtime.latestQuotas();
    const now = this.ctx.now();
    return ALL_BACKENDS.every(
      (backend) =>
        backend === blocked ||
        quotas.some(
          (snapshot) =>
            snapshot.backend === backend &&
            snapshot.group === null &&
            snapshot.windows.some((window) => window.status === 'exhausted' && (window.resetsAt === null || window.resetsAt > now)),
        ),
    );
  }

  raiseQuotaBlockedInTx(
    taskId: TaskId,
    seat: Seat,
    resetsAt: number | null,
    at: number,
    wt: SeatWorktreeSummary | null = null,
  ): BoardRecord | null {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task || store.gates.pendingGates(taskId, ['quota_blocked']).some((e) => (e.payload as { seatId?: string }).seatId === seat.id))
      return null;
    if (resetsAt !== null && resetsAt <= this.ctx.now()) resetsAt = null;
    const when = resetsAt !== null ? `预计 ${formatLocalDateTime(resetsAt, at)} 恢复` : '恢复时间未知';
    const wtNote = wt ? `当前${wt.summary}。` : '';
    const noReplacement = this.noQuotaReplacement(seat.model.backend);
    const toLead = seat.id !== task.leadSeatId && !noReplacement;
    const next = noReplacement ? '当前各后端额度均已耗尽，请用户决定下一步。' : '可以换成其他有额度的模型，或等额度恢复。';
    const reason = `@${seat.handle} 的 ${BACKEND_LABEL[seat.model.backend]} 额度已用完（${when}）。${wtNote}${next}`;
    const payload: QuotaBlockedGatePayload = {
      type: 'quota_blocked',
      status: 'pending',
      ...(toLead ? { decisionOwner: 'lead' } : {}),
      seatId: seat.id,
      seatHandle: seat.handle,
      backend: seat.model.backend,
      modelId: seat.model.modelId,
      resetsAt,
      reason,
    };
    const e = store.gates.appendGate({ taskId, from: { kind: 'kernel' }, body: reason, payload, createdAt: at });
    if (seat.id !== task.leadSeatId) store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
    return store.gates.getGateEvent(taskId, e.seq)!;
  }

  raiseQuotaBlocked(
    taskId: TaskId,
    seat: Seat,
    resetsAt: number | null,
    at: number,
    wt: SeatWorktreeSummary | null = null,
  ): BoardRecord | null {
    const ev = this.ctx.store.tx(() => this.raiseQuotaBlockedInTx(taskId, seat, resetsAt, at, wt));
    if (ev) {
      this.ctx.emit('board/appended', { event: ev });
      this.restoreQuotaRetries(taskId);
    }
    return ev;
  }

  resolveQuotaGatesOfSeat(taskId: TaskId, seatId: SeatId, decision: 'switched' | 'superseded', model?: ModelRef): BoardSeq[] {
    const { store } = this.ctx,
      now = this.ctx.now(),
      seqs: BoardSeq[] = [];
    const timer = this.quotaRetries.get(seatId);
    if (timer) clearTimeout(timer);
    this.quotaRetries.delete(seatId);
    store.tx(() => {
      // A pending gate with a reset time is in both lists; decide each gate once.
      for (const ev of [...store.gates.pendingGates(taskId, ['quota_blocked']), ...store.gates.scheduledQuotaWaits(taskId)]) {
        const gp = ev.payload as QuotaBlockedGatePayload;
        if (gp.seatId !== seatId || seqs.includes(ev.seq)) continue;
        const resolution =
          decision === 'switched' && model ? `已为 @${gp.seatHandle} 换用 ${model.modelId}。` : '该成员已恢复，额度受阻已收口。';
        store.gates.updatePayload(taskId, ev.seq, gp.status, { ...gp, status: 'resolved', decision, resolution, decidedAt: now });
        seqs.push(ev.seq);
      }
    });
    for (const seq of seqs) this.emitGateUpdated(taskId, seq);
    return seqs;
  }

  private requireGate<T extends object>(taskId: TaskId, gateSeq: BoardSeq, type: string, label: string): { gate: BoardRecord; gp: T } {
    const gate = this.ctx.store.gates.getGateEvent(taskId, gateSeq);
    const gp = gate?.payload as (T & { type?: string }) | null;
    if (!gate || gate.kind !== 'gate' || gp?.type !== type) throw new KernelError('not_found', `${label} #${gateSeq} not found`);
    return { gate, gp };
  }

  decideQuotaBlocked(
    params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' },
    actor: 'user' | 'lead' = 'user',
  ): { gateSeq: BoardSeq; decision: 'wait'; receiptSeq: BoardSeq } {
    const { store } = this.ctx,
      { taskId, gateSeq, decision } = params;
    if (decision !== 'wait') throw new KernelError('bad_request', `invalid decision: ${String(decision)}`);
    const task = requireTask(store, taskId);
    const { gp } = this.requireGate<QuotaBlockedGatePayload>(taskId, gateSeq, 'quota_blocked', 'quota gate');
    if (gp.status !== 'pending') {
      if (gp.decision === 'wait' && typeof gp.receiptSeq === 'number') return { gateSeq, decision, receiptSeq: gp.receiptSeq };
      throw new KernelError('conflict', `额度受阻卡 #${gateSeq} 已处理（${gp.resolution ?? gp.decision ?? '已关闭'}），不可更改`);
    }
    const now = this.ctx.now();
    if (actor === 'lead' && (gp.resetsAt === null || gp.resetsAt <= now)) {
      throw new KernelError('conflict', '当前没有可用的未来额度恢复时间，可选择换模型或调整分工');
    }
    const when = gp.resetsAt !== null ? `预计 ${formatLocalDateTime(gp.resetsAt, now)} 恢复` : '恢复时间未知';
    const resolution = `${actor === 'lead' ? '主控' : '用户'}选择等待 @${gp.seatHandle} 的额度恢复（${when}）。${gp.resetsAt !== null ? '到时自动重试一次。' : '额度恢复后可手动重试。'}`;
    let receipt!: BoardRecord;
    store.tx(() => {
      receipt = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: resolution,
        refs: [gateSeq],
        payload: { type: 'quota_blocked_decision', gateSeq, seatId: gp.seatId, decision },
        createdAt: now,
      });
      if (actor !== 'lead' && gp.seatId !== task.leadSeatId) store.board.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
      store.gates.updatePayload(taskId, gateSeq, 'pending', {
        ...gp,
        status: 'resolved',
        decision,
        resolution,
        receiptSeq: receipt.seq,
        decidedAt: now,
      });
      store.tasks.touchTask(taskId, now);
    });
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
    if (gp.resetsAt !== null)
      this.scheduleQuotaRetry(taskId, gateSeq, store.gates.getGateEvent(taskId, gateSeq)!.payload as QuotaBlockedGatePayload);
    this.ctx.drainQueue();
    return { gateSeq, decision, receiptSeq: receipt.seq };
  }

  // ---- ask_user：结构化多题提问、超时自动采纳推荐项、倒计时暂停与关闭 ----

  private askKey(taskId: TaskId, seq: BoardSeq): string {
    return `${taskId}:${seq}`;
  }

  private clearAskTimer(taskId: TaskId, seq: BoardSeq): void {
    const key = this.askKey(taskId, seq);
    const timer = this.askTimers.get(key);
    if (timer) clearTimeout(timer);
    this.askTimers.delete(key);
  }

  /** `args` comes from the ask_user runtime schema: questions are cleaned and the timeout is clamped. */
  askUser(taskId: TaskId, fromSeat: Seat, { questions, timeoutSeconds }: McpArgs<'ask_user'>) {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId)!;
    const title = askUserTitle(questions);
    // 成员提问交主控裁决；主控自己的提问面向用户，并带超时自动采纳。
    const fromLead = fromSeat.id === task.leadSeatId;
    const toLead = !fromLead;
    const timed = fromLead;
    const now = this.ctx.now();
    this.turns.flushSegment(taskId, fromSeat.id);
    const payload: StoredAskUserGate = {
      type: 'ask_user',
      status: 'pending',
      ...(toLead ? { decisionOwner: 'lead' } : {}),
      questions,
      ...(timed ? { autoResolveAt: now + timeoutSeconds * 1000, timeoutSeconds } : {}),
      askerSeatId: fromSeat.id,
      askerHandle: fromSeat.handle,
    };
    const ev = store.tx(() => {
      const event = store.gates.appendGate({
        taskId,
        from: { kind: 'seat', seatId: fromSeat.id },
        fromSnapshot: fromSnapshotOf(fromSeat),
        body: title,
        payload,
        createdAt: now,
      });
      if (toLead) store.board.insertDelivery(taskId, event.seq, task.leadSeatId, 'lead');
      return store.gates.getGateEvent(taskId, event.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    if (timed) this.scheduleAskTimeout(taskId, ev.seq);
    if (toLead) this.ctx.drainQueue();
    else this.ctx.emit('kernel/notice', { level: 'info', message: `@${fromSeat.handle} 向你提问：${title.slice(0, 80)}`, taskId });
    if (timed) {
      return {
        seq: ev.seq,
        status: 'pending' as const,
        autoResolveAt: payload.autoResolveAt,
        timeoutSeconds,
        message: `已向用户展示选项卡片。用户 ${formatTimeout(timeoutSeconds)}未回复将自动采纳推荐项，结果会以回执发给你；等待回执期间不要重复提问。`,
      };
    }
    return { seq: ev.seq, status: 'pending' as const, ...(toLead ? { decisionOwner: 'lead' as const } : {}) };
  }

  /** 为仍待回答、未暂停且带 autoResolveAt 的主控提问挂定时器（内核重启后也靠它重建）。 */
  scheduleAskTimeout(taskId: TaskId, seq: BoardSeq): void {
    this.clearAskTimer(taskId, seq);
    const gate = this.ctx.store.gates.getGateEvent(taskId, seq);
    const gp = gate?.payload as StoredAskUserGate | null | undefined;
    if (
      !gate ||
      gate.kind !== 'gate' ||
      gp?.type !== 'ask_user' ||
      gp.status !== 'pending' ||
      gp.timeoutPaused ||
      gp.decisionOwner === 'lead' ||
      typeof gp.autoResolveAt !== 'number'
    )
      return;
    const delay = Math.min(Math.max(0, gp.autoResolveAt - this.ctx.now()), 2_147_483_647);
    const timer = setTimeout(() => {
      this.askTimers.delete(this.askKey(taskId, seq));
      if (this.ctx.isClosed()) return;
      this.fireAskTimeout(taskId, seq);
    }, delay);
    timer.unref();
    this.askTimers.set(this.askKey(taskId, seq), timer);
  }

  /** 内核启动/任务恢复：重建未过期的倒计时，已过期的立即（下一 tick）执行。 */
  restoreAskTimeouts(taskId: TaskId): void {
    for (const ev of this.ctx.store.gates.pendingGates(taskId, ['ask_user'])) {
      if (typeof (ev.payload as { autoResolveAt?: number | null }).autoResolveAt === 'number') this.scheduleAskTimeout(taskId, ev.seq);
    }
  }

  private fireAskTimeout(taskId: TaskId, seq: BoardSeq): void {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    const gate = store.gates.getGateEvent(taskId, seq);
    const gp = gate?.payload as StoredAskUserGate | null | undefined;
    if (
      !task ||
      (task.status !== 'active' && task.status !== 'paused') ||
      !gate ||
      gp?.type !== 'ask_user' ||
      gp.status !== 'pending' ||
      gp.timeoutPaused ||
      typeof gp.autoResolveAt !== 'number'
    )
      return;
    if (this.ctx.now() < gp.autoResolveAt) {
      this.scheduleAskTimeout(taskId, seq);
      return;
    }
    try {
      this.answerAskUser({ taskId, gateSeq: seq, answers: defaultAskUserAnswers(gp.questions) }, 'timeout');
    } catch (error) {
      // 与用户手动提交互斥：先到先得，落败方的 conflict 属预期。
      if (!(error instanceof KernelError && error.code === 'conflict')) throw error;
    }
  }

  pauseAskUserTimeout(params: { taskId: TaskId; gateSeq: BoardSeq }): PauseAskUserTimeoutResult {
    const { store } = this.ctx,
      { taskId, gateSeq } = params;
    const { gp } = this.requireGate<StoredAskUserGate>(taskId, gateSeq, 'ask_user', 'ask_user gate');
    if (gp.status === 'resolved') return { gateSeq, status: 'resolved', timeoutPaused: gp.timeoutPaused === true };
    this.clearAskTimer(taskId, gateSeq);
    if (gp.timeoutPaused === true && gp.autoResolveAt == null) return { gateSeq, status: 'pending', timeoutPaused: true };
    store.tx(() => {
      store.gates.updatePayload(taskId, gateSeq, 'pending', { ...gp, timeoutPaused: true, autoResolveAt: null });
    });
    this.emitGateUpdated(taskId, gateSeq);
    return { gateSeq, status: 'pending', timeoutPaused: true };
  }

  /** 用户关闭提问：不唤醒主控，直接中断在岗会话并把任务置为暂停。 */
  async cancelAskUser(params: { taskId: TaskId; gateSeq: BoardSeq }): Promise<CancelAskUserResult> {
    const { store } = this.ctx,
      { taskId, gateSeq } = params;
    const task = requireTask(store, taskId);
    const { gp } = this.requireGate<StoredAskUserGate>(taskId, gateSeq, 'ask_user', 'ask_user gate');
    if (gp.status === 'resolved') {
      if (gp.resolvedBy === 'cancelled' && typeof gp.receiptSeq === 'number')
        return { gateSeq, receiptSeq: gp.receiptSeq, taskStatus: task.status };
      throw new KernelError('conflict', `提问 #${gateSeq} 已回答，无法关闭`);
    }
    this.clearAskTimer(taskId, gateSeq);
    const now = this.ctx.now();
    let receipt!: BoardRecord,
      paused = false;
    store.tx(() => {
      receipt = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: '用户关闭提问并暂停任务',
        refs: [gateSeq],
        payload: { type: 'ask_user_cancelled', gateSeq, askerSeatId: gp.askerSeatId },
        createdAt: now,
      });
      store.gates.updatePayload(taskId, gateSeq, 'pending', {
        ...gp,
        status: 'resolved',
        resolvedBy: 'cancelled',
        resolution: '用户关闭了提问，任务已暂停',
        autoResolveAt: null,
        decidedAt: now,
        receiptSeq: receipt.seq,
      });
      if (task.status === 'active') {
        store.tasks.updateTask(taskId, { status: 'paused' }, now);
        paused = true;
      } else store.tasks.touchTask(taskId, now);
      store.tasks.updateTaskExt(taskId, { pauseReason: 'user_closed_ask_user' });
    });
    if (paused) emitTask(this.ctx, taskId);
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
    await this.interruptTaskSessions(taskId);
    return { gateSeq, receiptSeq: receipt.seq, taskStatus: store.tasks.getTask(taskId)!.status };
  }

  answerAskUser(params: AnswerAskUserParams, actor: 'user' | 'lead' | 'timeout' = 'user'): AnswerAskUserResult {
    const { store } = this.ctx,
      { taskId, gateSeq } = params;
    const task = requireTask(store, taskId);
    const { gp } = this.requireGate<StoredAskUserGate>(taskId, gateSeq, 'ask_user', 'ask_user gate');

    const { questions } = gp;
    if (!Array.isArray(params.answers)) throw new KernelError('bad_request', 'answers is required');
    const answers = canonicalAskUserAnswers(questions, params.answers);
    if (gp.status === 'resolved') {
      if (gp.resolvedBy === 'cancelled') throw new KernelError('conflict', `提问 #${gateSeq} 已被用户关闭，任务已暂停`);
      const same = JSON.stringify(gp.answers) === JSON.stringify(answers);
      if (actor !== 'timeout' && same && gp.receiptSeq !== undefined)
        return { gateSeq, receiptSeq: gp.receiptSeq, answers, resolvedBy: gp.resolvedBy };
      const prior = gp.answers ? gp.answers.map((a) => formatAskUserAnswer(a)).join('；') : (gp.resolution ?? '');
      throw new KernelError('conflict', `提问 #${gateSeq} 已回答（${prior}），不可更改`);
    }

    const { askerSeatId: askerId } = gp;
    const asker = store.tasks.getSeat(taskId, askerId);
    const askerHandle = asker?.handle ?? gp.askerHandle;
    const resolvedBy: AskUserResolvedBy = actor;
    const now = this.ctx.now();
    const receiptBody = askUserReceiptBody({ actor, timeoutSeconds: gp.timeoutSeconds, questions, answers, askerHandle, gateSeq });
    let receipt!: BoardRecord,
      resumed = false;
    store.tx(() => {
      const payload: AskUserAnswerPayload = { type: 'ask_user_answer', gateSeq, askerSeatId: askerId, answers, resolvedBy };
      receipt = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: receiptBody,
        refs: [gateSeq],
        payload,
        createdAt: now,
      });
      const active = asker?.lifecycle === 'active';
      if (active) store.board.insertDelivery(taskId, receipt.seq, asker.id, asker.id === task.leadSeatId ? 'lead' : 'direct');
      if (actor !== 'lead' && (!active || asker.id !== task.leadSeatId))
        store.board.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
      store.gates.updatePayload(taskId, gateSeq, 'pending', {
        ...gp,
        status: 'resolved',
        answers,
        resolvedBy,
        autoResolveAt: null,
        decidedAt: now,
        receiptSeq: receipt.seq,
      });
      if (actor === 'user' || task.status !== 'paused') store.tasks.updateTaskExt(taskId, { pauseReason: null });
      if (actor === 'user' && task.status === 'paused') {
        store.tasks.updateTask(taskId, { status: 'active' }, now);
        resumed = true;
      } else store.tasks.touchTask(taskId, now);
    });
    this.clearAskTimer(taskId, gateSeq);
    if (resumed) emitTask(this.ctx, taskId);
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
    this.ctx.drainQueue();
    return { gateSeq, receiptSeq: receipt.seq, answers, resolvedBy };
  }
}
