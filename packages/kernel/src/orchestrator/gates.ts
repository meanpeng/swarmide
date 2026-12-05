import {
  BACKEND_LABEL, DECISION_GATE_KINDS, formatLocalDateTime,
  type AnswerAskUserResult, type AskUserAnswerPayload, type AskUserGatePayload, type BackendKind,
  type BoardEvent, type BoardSeq, type DecisionGateKind, type DecisionOwner, type KernelAskUserGatePayload, type ModelRef,
  type PendingDecisionGate, type QuotaBlockedGatePayload, type Seat, type SeatId, type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { fromSnapshotOf, isLeadFullAccess, type OrchestratorContext } from './context';
import type { TurnStream } from './turn-stream';

export class DecisionGates {
  private readonly quotaRetries = new Map<SeatId, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly turns: TurnStream,
    private readonly retrySeat: (taskId: TaskId, seatId: SeatId) => Promise<unknown>,
  ) {}

  shutdown(): void {
    for (const timer of this.quotaRetries.values()) clearTimeout(timer);
    this.quotaRetries.clear();
  }

  pending(taskId: TaskId, owner?: 'lead' | 'user'): PendingDecisionGate[] {
    return this.ctx.store.pendingGates(taskId, DECISION_GATE_KINDS).filter((event) =>
      owner === undefined || ((event.payload as DecisionOwner).decisionOwner ?? 'user') === owner,
    ).map((e) => ({
      seq: e.seq, kind: (e.payload as { type: DecisionGateKind }).type, title: e.body, createdAt: e.createdAt, event: e,
    }));
  }

  syncDecisionOwnership(taskId: TaskId, announceChange = false): void {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task) return;
    const fullAccess = isLeadFullAccess(store, taskId);
    const moved: BoardSeq[] = [];
    let notice: BoardEvent | null = null;
    store.tx(() => {
      for (const { event, kind } of this.pending(taskId)) {
        const payload = event.payload as DecisionOwner & { seatId?: SeatId };
        const owner = fullAccess && !(kind === 'quota_blocked' && payload.seatId === task.leadSeatId) ? 'lead' : undefined;
        if (payload.decisionOwner === owner) continue;
        store.updateEventPayload(taskId, event.seq, { ...payload, decisionOwner: owner });
        moved.push(event.seq);
      }
      const paused = task.status === 'paused' && store.taskExt(taskId).pauseReason === 'pingpong_circuit_breaker';
      const notifyRunningLead = announceChange && !!store.getSeat(taskId, task.leadSeatId)?.currentSessionId;
      if (fullAccess && (moved.length || paused || notifyRunningLead)) {
        notice = store.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: [
            notifyRunningLead ? '主控完全放行已开启。招聘、成员澄清和审查升级由主控决定，请继续推进到交付。' : '',
            moved.length ? '已将待处理事项交给主控。调用 pending_decisions 读取详情，再用 resolve_decision 处理。' : '',
            paused ? '成员调度因协作循环暂停。调整分工后调用 resume_collaboration 继续。' : '',
          ].filter(Boolean).join('\n'),
          refs: moved, createdAt: this.ctx.now(),
        });
        store.insertDelivery(taskId, notice.seq, task.leadSeatId, 'lead');
      }
    });
    for (const seq of moved) this.emitGateUpdated(taskId, seq);
    if (notice) this.ctx.emit('board/appended', { event: notice });
    if (fullAccess) this.restoreQuotaRetries(taskId);
    this.ctx.drainQueue();
  }

  private restoreQuotaRetries(taskId: TaskId): void {
    const seen = new Set<SeatId>();
    for (const event of this.ctx.store.scheduledQuotaWaits(taskId)) {
      const payload = event.payload as QuotaBlockedGatePayload;
      if (seen.has(payload.seatId)) continue;
      seen.add(payload.seatId);
      this.scheduleQuotaRetry(taskId, event.seq, payload);
    }
  }

  private scheduleQuotaRetry(taskId: TaskId, seq: BoardSeq, payload: QuotaBlockedGatePayload): void {
    const { store } = this.ctx;
    const { seatId, resetsAt } = payload;
    const seat = store.getSeat(taskId, seatId);
    if (resetsAt === null || seat?.runtime !== 'quota_blocked' || seat.model.backend !== payload.backend || seat.model.modelId !== payload.modelId) return;
    const previous = this.quotaRetries.get(seatId);
    if (previous) clearTimeout(previous);
    const delay = Math.min(Math.max(0, resetsAt - this.ctx.now()), 2_147_483_647);
    const timer = setTimeout(() => {
      this.quotaRetries.delete(seatId);
      if (this.ctx.isClosed() || !isLeadFullAccess(store, taskId)) return;
      const current = store.getSeat(taskId, seatId);
      const task = store.getTask(taskId);
      if (!task || (task.status !== 'active' && task.status !== 'paused') || current?.lifecycle !== 'active' ||
        current.runtime !== 'quota_blocked' || current.model.backend !== payload.backend || current.model.modelId !== payload.modelId) return;
      if (this.ctx.now() < resetsAt) { this.scheduleQuotaRetry(taskId, seq, payload); return; }
      store.updateEventPayload(taskId, seq, { ...payload, retryAttemptedAt: this.ctx.now() });
      this.emitGateUpdated(taskId, seq);
      void this.retrySeat(taskId, seatId).catch((error: unknown) => {
        if (this.ctx.isClosed()) return;
        const event = store.tx(() => {
          const ev = store.appendEvent({
            taskId, kind: 'system', from: { kind: 'kernel' }, refs: [seq],
            body: `@${payload.seatHandle} 等待额度后重试失败：${error instanceof Error ? error.message : String(error)}。请主控决定下一步。`,
            createdAt: this.ctx.now(),
          });
          store.insertDelivery(taskId, ev.seq, task.leadSeatId, 'lead');
          return store.getEvent(taskId, ev.seq)!;
        });
        this.ctx.emit('board/appended', { event });
        this.ctx.drainQueue();
      });
    }, delay);
    timer.unref();
    this.quotaRetries.set(seatId, timer);
  }

  emitGateUpdated(taskId: TaskId, seq: BoardSeq): void {
    const ev = this.ctx.store.getEvent(taskId, seq);
    if (ev) this.ctx.emit('board/updated', { event: ev });
  }

  reconcileStale(taskId: TaskId, reconcileEscalations?: (taskId: TaskId) => BoardSeq[]): BoardSeq[] {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task || task.status === 'archived') return [];
    const updated = reconcileEscalations ? [...reconcileEscalations(taskId)] : [];
    const now = this.ctx.now(), touched: BoardSeq[] = [];
    store.tx(() => {
      for (const ev of store.pendingGates(taskId, ['quota_blocked', 'ask_user', 'staffing_proposal'])) {
        const gp = ev.payload as Record<string, unknown> & { type: string };
        let note: string | null = null;
        if (gp.type === 'quota_blocked') {
          const seat = store.getSeat(taskId, gp.seatId as SeatId);
          if (!seat || seat.lifecycle !== 'active' || seat.runtime !== 'quota_blocked' || task.status === 'completed') note = '该岗位已恢复或已不在岗，额度受阻已自动收口。';
        } else if (gp.type === 'ask_user') {
          const asker = typeof gp.askerSeatId === 'string' ? store.getSeat(taskId, gp.askerSeatId as SeatId) : null;
          if (task.status === 'completed') note = '任务已完成，该提问已自动收口。';
          else if (asker?.lifecycle === 'dismissed') note = `@${asker.handle} 已离岗，该提问已自动收口。`;
        } else if (gp.type === 'staffing_proposal' && task.status === 'completed') note = '任务已完成，该招聘提议已自动收口。';
        if (note === null) continue;
        store.updateEventPayload(taskId, ev.seq, gp.type === 'staffing_proposal'
          ? { ...gp, status: 'rejected', resolution: note }
          : gp.type === 'ask_user'
            ? { ...gp, status: 'resolved', answer: note, selectedOption: null, decidedAt: now, superseded: true }
            : { ...gp, status: 'resolved', decision: 'superseded', resolution: note, decidedAt: now });
        touched.push(ev.seq);
      }
    });
    for (const seq of touched) this.emitGateUpdated(taskId, seq);
    return [...updated, ...touched];
  }

  quotaResetsAt(backend: BackendKind): number | null {
    const windows = this.ctx.store.latestQuotas().filter((q) => q.backend === backend).flatMap((q) => q.windows);
    const times = (list: typeof windows) => list.map((w) => w.resetsAt).filter((t): t is number => typeof t === 'number');
    const exhausted = times(windows.filter((w) => w.status === 'exhausted'));
    if (exhausted.length) return Math.max(...exhausted);
    const any = times(windows);
    return any.length ? Math.min(...any) : null;
  }

  raiseQuotaBlocked(taskId: TaskId, seat: Seat, resetsAt: number | null, at: number): BoardEvent | null {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task || store.pendingGates(taskId, ['quota_blocked']).some((e) => (e.payload as { seatId?: string }).seatId === seat.id)) return null;
    const when = resetsAt !== null ? `预计 ${formatLocalDateTime(resetsAt, at)} 恢复` : '恢复时间未知';
    const reason = `@${seat.handle} 的 ${BACKEND_LABEL[seat.model.backend]} 额度已用完（${when}）。可以换成其他有额度的模型，或等额度恢复。`;
    const toLead = seat.id !== task.leadSeatId && isLeadFullAccess(store, taskId);
    const payload: QuotaBlockedGatePayload = { type: 'quota_blocked', status: 'pending', ...(toLead ? { decisionOwner: 'lead' } : {}), seatId: seat.id, seatHandle: seat.handle, backend: seat.model.backend, modelId: seat.model.modelId, resetsAt, reason };
    const ev = store.tx(() => {
      const e = store.appendEvent({ taskId, kind: 'gate', from: { kind: 'kernel' }, body: reason, payload, createdAt: at });
      if (seat.id !== task.leadSeatId) store.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
      return store.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    return ev;
  }

  resolveQuotaGatesOfSeat(taskId: TaskId, seatId: SeatId, decision: 'switched' | 'superseded', model?: ModelRef): BoardSeq[] {
    const { store } = this.ctx, now = this.ctx.now(), seqs: BoardSeq[] = [];
    const timer = this.quotaRetries.get(seatId);
    if (timer) clearTimeout(timer);
    this.quotaRetries.delete(seatId);
    store.tx(() => {
      for (const ev of [...store.pendingGates(taskId, ['quota_blocked']), ...store.scheduledQuotaWaits(taskId)]) {
        const gp = ev.payload as QuotaBlockedGatePayload;
        if (gp.seatId !== seatId) continue;
        const resolution = decision === 'switched' && model ? `已为 @${gp.seatHandle} 换用 ${model.modelId}。` : '该岗位已恢复，额度受阻已收口。';
        store.updateEventPayload(taskId, ev.seq, { ...gp, status: 'resolved', decision, resolution, decidedAt: now });
        seqs.push(ev.seq);
      }
    });
    for (const seq of seqs) this.emitGateUpdated(taskId, seq);
    return seqs;
  }

  decideQuotaBlocked(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' }, actor: 'user' | 'lead' = 'user'): { gateSeq: BoardSeq; decision: 'wait'; receiptSeq: BoardSeq } {
    const { store } = this.ctx, { taskId, gateSeq, decision } = params;
    if (decision !== 'wait') throw new KernelError('bad_request', `invalid decision: ${String(decision)}`);
    const task = store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    const gate = store.getEvent(taskId, gateSeq);
    const gp = gate?.payload as QuotaBlockedGatePayload | null;
    if (!gate || gate.kind !== 'gate' || gp?.type !== 'quota_blocked') throw new KernelError('not_found', `quota gate #${gateSeq} not found`);
    if (gp.status !== 'pending') {
      if (gp.decision === 'wait' && typeof gp.receiptSeq === 'number') return { gateSeq, decision, receiptSeq: gp.receiptSeq };
      throw new KernelError('conflict', `额度受阻卡 #${gateSeq} 已处理（${gp.resolution ?? gp.decision ?? '已关闭'}），不可更改`);
    }
    const now = this.ctx.now();
    if (actor === 'lead' && (gp.resetsAt === null || gp.resetsAt <= now)) {
      throw new KernelError('conflict', '当前没有可用的未来额度恢复时间，可选择换模型或调整分工');
    }
    const when = gp.resetsAt !== null ? `预计 ${formatLocalDateTime(gp.resetsAt, now)} 恢复` : '恢复时间未知';
    const resolution = actor === 'lead'
      ? `主控选择等待 @${gp.seatHandle} 的额度恢复（${when}）。到时自动重试一次。`
      : `用户选择等待 @${gp.seatHandle} 的额度恢复（${when}）。恢复前请勿改派该岗位的工作；恢复后在岗位上点「重试」即可继续。`;
    let receipt!: BoardEvent;
    store.tx(() => {
      receipt = store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: resolution, refs: [gateSeq], payload: { type: 'quota_blocked_decision', gateSeq, seatId: gp.seatId, decision }, createdAt: now });
      if (gp.seatId !== task.leadSeatId) store.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
      store.updateEventPayload(taskId, gateSeq, { ...gp, status: 'resolved', decision, resolution, receiptSeq: receipt.seq, decidedAt: now });
      store.touchTask(taskId, now);
    });
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.getEvent(taskId, receipt.seq)! });
    if (actor === 'lead') this.scheduleQuotaRetry(taskId, gateSeq, store.getEvent(taskId, gateSeq)!.payload as QuotaBlockedGatePayload);
    this.ctx.drainQueue();
    return { gateSeq, decision, receiptSeq: receipt.seq };
  }

  askUser(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const task = store.getTask(taskId)!;
    const question = String(args.question ?? '').trim();
    if (!question) throw new KernelError('bad_request', 'question is required');
    const options = Array.isArray(args.options) ? [...new Set(args.options.map((o) => String(o).trim()).filter(Boolean))] : [];
    const toLead = isLeadFullAccess(store, taskId);
    if (toLead && fromSeat.id === task.leadSeatId) {
      return { status: 'decide_as_lead', message: '主控完全放行已开启。请根据任务目标和约束自行决策，必要时在交付中说明采用的假设。' };
    }
    this.turns.flushSegment(taskId, fromSeat.id);
    const payload: KernelAskUserGatePayload = { type: 'ask_user', status: 'pending', ...(toLead ? { decisionOwner: 'lead' } : {}), question, options, askerSeatId: fromSeat.id, askerHandle: fromSeat.handle };
    const ev = store.tx(() => {
      const event = store.appendEvent({ taskId, kind: 'gate', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat), body: question, payload, createdAt: this.ctx.now() });
      if (toLead) store.insertDelivery(taskId, event.seq, task.leadSeatId, 'lead');
      return store.getEvent(taskId, event.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    if (toLead) this.ctx.drainQueue();
    else this.ctx.emit('kernel/notice', { level: 'info', message: `@${fromSeat.handle} 向你提问：${question.slice(0, 80)}`, taskId });
    return { seq: ev.seq, status: 'pending' as const, ...(toLead ? { decisionOwner: 'lead' as const } : {}) };
  }

  answerAskUser(params: { taskId: TaskId; gateSeq: BoardSeq; answer: string; selectedOption?: string | null }, actor: 'user' | 'lead' = 'user'): AnswerAskUserResult {
    const { store } = this.ctx, { taskId, gateSeq } = params;
    const task = store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    const gate = store.getEvent(taskId, gateSeq);
    const gp = gate?.payload as (Partial<AskUserGatePayload> & Record<string, unknown>) | null;
    if (!gate || gate.kind !== 'gate' || gp?.type !== 'ask_user') throw new KernelError('not_found', `ask_user gate #${gateSeq} not found`);

    const options = Array.isArray(gp.options) ? gp.options.map(String) : [];
    const selectedOption = typeof params.selectedOption === 'string' && params.selectedOption.trim() ? params.selectedOption.trim() : null;
    if (selectedOption !== null && !options.includes(selectedOption)) throw new KernelError('bad_request', `选项「${selectedOption}」不在提问的候选项中`);
    const answer = (typeof params.answer === 'string' ? params.answer.trim() : '') || selectedOption || '';
    if (!answer) throw new KernelError('bad_request', 'answer is required');
    if (gp.status === 'resolved') {
      if (gp.answer === answer && (gp.selectedOption ?? null) === selectedOption && typeof gp.receiptSeq === 'number') return { gateSeq, receiptSeq: gp.receiptSeq, answer, selectedOption };
      throw new KernelError('conflict', `提问 #${gateSeq} 已回答（${String(gp.answer ?? '')}），不可更改`);
    }

    const askerId = (typeof gp.askerSeatId === 'string' ? gp.askerSeatId : gate.from.kind === 'seat' ? gate.from.seatId : task.leadSeatId) as SeatId;
    const asker = store.getSeat(taskId, askerId);
    const askerHandle = asker?.handle ?? (typeof gp.askerHandle === 'string' ? gp.askerHandle : '提问岗位');
    const now = this.ctx.now();
    let receipt!: BoardEvent, resumed = false;
    store.tx(() => {
      const payload: AskUserAnswerPayload = { type: 'ask_user_answer', gateSeq, answer, selectedOption, askerSeatId: askerId };
      receipt = store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: `${actor === 'lead' ? '主控' : '用户'}回答了 @${askerHandle} 的提问（#${gateSeq}「${String(gp.question ?? gate.body).slice(0, 60)}」）：${answer}`, refs: [gateSeq], payload, createdAt: now });
      const active = asker?.lifecycle === 'active';
      if (active) store.insertDelivery(taskId, receipt.seq, asker.id, asker.id === task.leadSeatId ? 'lead' : 'direct');
      if (!active || asker.id !== task.leadSeatId) store.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
      store.updateEventPayload(taskId, gateSeq, { ...gp, status: 'resolved', answer, selectedOption, decidedAt: now, receiptSeq: receipt.seq });
      if (actor === 'user' || task.status !== 'paused') store.updateTaskExt(taskId, { pingpongCount: 0, stallStage: 0, pauseReason: null });
      if (actor === 'user' && task.status === 'paused') { store.updateTask(taskId, { status: 'active' }, now); resumed = true; }
      else store.touchTask(taskId, now);
    });
    if (resumed) this.ctx.emit('task/updated', { task: store.getTask(taskId)! });
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.getEvent(taskId, receipt.seq)! });
    this.ctx.drainQueue();
    return { gateSeq, receiptSeq: receipt.seq, answer, selectedOption };
  }
}
