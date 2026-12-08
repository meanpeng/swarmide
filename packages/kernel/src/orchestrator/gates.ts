import {
  ASK_USER_DEFAULT_TIMEOUT_SECONDS, ASK_USER_MAX_QUESTIONS, ASK_USER_MAX_TIMEOUT_SECONDS, ASK_USER_MIN_TIMEOUT_SECONDS,
  BACKEND_LABEL, DECISION_GATE_KINDS, askUserTitle, defaultAskUserAnswers, formatAskUserAnswer, formatLocalDateTime, mapRecommendedIndex, normalizeAskUserQuestions,
  type AnswerAskUserParams, type AnswerAskUserResult, type AskUserAnswerPayload, type AskUserGatePayload, type AskUserQuestion, type AskUserQuestionAnswer,
  type AskUserResolvedBy, type BackendKind, type CancelAskUserResult, type PauseAskUserTimeoutResult,
  type BoardRecord, type BoardSeq, type DecisionGateKind, type DecisionOwner, type ModelRef,
  type QuotaBlockedGatePayload, type Seat, type SeatId, type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { emitTask, fromSnapshotOf, isLeadFullAccess, notifyLeadSystem, requireTask, supersededGatePayload, type OrchestratorContext, type SeatWorktreeSummary } from './context';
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
    return this.ctx.store.gates.pendingGates(taskId, DECISION_GATE_KINDS).filter((event) =>
      owner === undefined || ((event.payload as DecisionOwner).decisionOwner ?? 'user') === owner,
    ).map((e) => ({
      seq: e.seq, kind: (e.payload as { type: DecisionGateKind }).type, title: e.body, createdAt: e.createdAt, event: e,
    }));
  }

  syncDecisionOwnership(taskId: TaskId, announceChange = false): void {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task) return;
    const fullAccess = isLeadFullAccess(store, taskId);
    const moved: BoardSeq[] = [];
    const timeoutCleared: BoardSeq[] = [];
    let notice: BoardRecord | null = null;
    store.tx(() => {
      for (const { event, kind } of this.pending(taskId)) {
        // 成员变更审批卡始终保持发起时见到的审批人（用户），不随权限模式切换悄悄转交主控自批。
        if (kind === 'roster_change') continue;
        const payload = { ...(event.payload as DecisionOwner & { seatId?: SeatId; askerSeatId?: SeatId; autoResolveAt?: number | null }) };
        // 主控自己的提问（quota 受阻或 ask_user）始终面向用户，不交给主控裁决。
        const leadOwn = (kind === 'quota_blocked' && payload.seatId === task.leadSeatId) || (kind === 'ask_user' && payload.askerSeatId === task.leadSeatId);
        if (kind === 'ask_user' && !fullAccess && typeof payload.autoResolveAt === 'number') {
          this.clearAskTimer(taskId, event.seq);
          payload.autoResolveAt = null;
          store.gates.updatePayload(taskId, event.seq, payload);
          timeoutCleared.push(event.seq);
        }
        const owner = fullAccess && !leadOwn ? 'lead' : undefined;
        if (payload.decisionOwner === owner) continue;
        store.gates.updatePayload(taskId, event.seq, { ...payload, decisionOwner: owner });
        moved.push(event.seq);
      }
      const paused = task.status === 'paused' && store.tasks.taskExt(taskId).pauseReason === 'pingpong_circuit_breaker';
      const notifyRunningLead = announceChange && !!store.tasks.getSeat(taskId, task.leadSeatId)?.currentSessionId;
      if (fullAccess && (moved.length || paused || notifyRunningLead)) {
        notice = store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: [
            notifyRunningLead ? '主控完全放行已开启。招聘、成员澄清和审查升级由主控决定，请继续推进到交付。' : '',
            moved.length ? '已将待处理事项交给主控。调用 pending_decisions 读取详情，再用 resolve_decision 处理。' : '',
            paused ? '成员调度因协作循环暂停。调整分工后调用 resume_collaboration 继续。' : '',
          ].filter(Boolean).join('\n'),
          payload: { type: 'lead_full_access_handover', movedGateSeqs: moved, collaborationPaused: paused, leadRunning: notifyRunningLead },
          refs: moved, createdAt: this.ctx.now(),
        });
        store.board.insertDelivery(taskId, notice.seq, task.leadSeatId, 'lead');
      }
    });
    for (const seq of new Set([...moved, ...timeoutCleared])) this.emitGateUpdated(taskId, seq);
    if (notice) this.ctx.emit('board/appended', { event: notice });
    if (fullAccess) this.restoreQuotaRetries(taskId);
    this.ctx.drainQueue();
  }

  private restoreQuotaRetries(taskId: TaskId): void {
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
    if (resetsAt === null || seat?.runtime !== 'quota_blocked' || seat.model.backend !== payload.backend || seat.model.modelId !== payload.modelId) return;
    const previous = this.quotaRetries.get(seatId);
    if (previous) clearTimeout(previous);
    const delay = Math.min(Math.max(0, resetsAt - this.ctx.now()), 2_147_483_647);
    const timer = setTimeout(() => {
      this.quotaRetries.delete(seatId);
      if (this.ctx.isClosed() || !isLeadFullAccess(store, taskId)) return;
      const current = store.tasks.getSeat(taskId, seatId);
      const task = store.tasks.getTask(taskId);
      if (!task || (task.status !== 'active' && task.status !== 'paused') || current?.lifecycle !== 'active' ||
        current.runtime !== 'quota_blocked' || current.model.backend !== payload.backend || current.model.modelId !== payload.modelId) return;
      if (this.ctx.now() < resetsAt) { this.scheduleQuotaRetry(taskId, seq, payload); return; }
      store.gates.updatePayload(taskId, seq, { ...payload, retryAttemptedAt: this.ctx.now() });
      this.emitGateUpdated(taskId, seq);
      void this.retrySeat(taskId, seatId).catch((error: unknown) => {
        if (this.ctx.isClosed()) return;
        notifyLeadSystem(this.ctx, taskId, task.leadSeatId,
          `@${payload.seatHandle} 等待额度后重试失败：${error instanceof Error ? error.message : String(error)}。请主控决定下一步。`,
          { refs: [seq], drain: true, payload: { type: 'quota_retry_failed', gateSeq: seq, seatId, error: error instanceof Error ? error.message : String(error) } });
      });
    }, delay);
    timer.unref();
    this.quotaRetries.set(seatId, timer);
  }

  emitGateUpdated(taskId: TaskId, seq: BoardSeq): void {
    const ev = this.ctx.store.gates.getGateEvent(taskId, seq);
    if (ev) this.ctx.emit('board/updated', { event: ev });
  }

  reconcileStale(taskId: TaskId, reconcileEscalations?: (taskId: TaskId) => BoardSeq[], reconcileApplying = false): BoardSeq[] {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task || task.status === 'archived') return [];
    const updated = reconcileEscalations ? [...reconcileEscalations(taskId)] : [];
    const now = this.ctx.now(), touched: BoardSeq[] = [];
    store.tx(() => {
      for (const ev of store.gates.pendingGates(taskId, ['quota_blocked', 'ask_user', 'staffing_proposal', 'roster_change'])) {
        const gp = ev.payload as Record<string, unknown> & { type: string };
        let note: string | null = null;
        if (gp.type === 'quota_blocked') {
          const seat = store.tasks.getSeat(taskId, gp.seatId as SeatId);
          if (!seat || seat.lifecycle !== 'active' || seat.runtime !== 'quota_blocked' || task.status === 'completed') note = '该成员已恢复或已不在岗，额度受阻已自动收口。';
        } else if (gp.type === 'ask_user') {
          const asker = typeof gp.askerSeatId === 'string' ? store.tasks.getSeat(taskId, gp.askerSeatId as SeatId) : null;
          if (task.status === 'completed') note = '任务已完成，该提问已自动收口。';
          else if (asker?.lifecycle === 'dismissed') note = `@${asker.handle} 已离岗，该提问已自动收口。`;
        } else if (gp.type === 'staffing_proposal' && task.status === 'completed') note = '任务已完成，该招聘提议已自动收口。';
        else if (gp.type === 'roster_change') {
          const ids = Array.isArray(gp.seatIds) ? (gp.seatIds as SeatId[]) : [];
          if (task.status === 'completed') note = '任务已完成，该成员变更提议已自动收口。';
          else if (ids.some((id) => { const s = store.tasks.getSeat(taskId, id); return !s || s.lifecycle === 'dismissed'; })) {
            note = '涉及的成员已离岗，该成员变更提议已自动收口。';
          }
        }
        if (note === null) continue;
        store.gates.updatePayload(taskId, ev.seq, supersededGatePayload(gp, note, now));
        if (gp.type === 'ask_user') this.clearAskTimer(taskId, ev.seq);
        touched.push(ev.seq);
      }
      // Only for historical pre-atomic-commit gates left in `applying` before startup recovery.
      if (reconcileApplying) {
        for (const ev of store.gates.byStatus(taskId, 'roster_change', 'applying')) {
          const gp = ev.payload as Record<string, unknown> & { type: string; auditSeq?: number };
          const next = typeof gp.auditSeq === 'number'
            ? { ...gp, status: 'approved', decidedAt: gp.decidedAt ?? now }
            : supersededGatePayload(gp, '应用成员变更时进程中断，请核对现状后重新提议。', now);
          store.gates.updatePayload(taskId, ev.seq, next);
          touched.push(ev.seq);
        }
      }
    });
    for (const seq of touched) this.emitGateUpdated(taskId, seq);
    return [...updated, ...touched];
  }

  quotaResetsAt(backend: BackendKind): number | null {
    const windows = this.ctx.store.runtime.latestQuotas().filter((q) => q.backend === backend).flatMap((q) => q.windows);
    const times = (list: typeof windows) => list.map((w) => w.resetsAt).filter((t): t is number => typeof t === 'number');
    const exhausted = times(windows.filter((w) => w.status === 'exhausted'));
    if (exhausted.length) return Math.max(...exhausted);
    const any = times(windows);
    return any.length ? Math.min(...any) : null;
  }

  raiseQuotaBlockedInTx(taskId: TaskId, seat: Seat, resetsAt: number | null, at: number, wt: SeatWorktreeSummary | null = null): BoardRecord | null {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task || store.gates.pendingGates(taskId, ['quota_blocked']).some((e) => (e.payload as { seatId?: string }).seatId === seat.id)) return null;
    const when = resetsAt !== null ? `预计 ${formatLocalDateTime(resetsAt, at)} 恢复` : '恢复时间未知';
    const wtNote = wt ? `当前${wt.summary}。` : '';
    const reason = `@${seat.handle} 的 ${BACKEND_LABEL[seat.model.backend]} 额度已用完（${when}）。${wtNote}可以换成其他有额度的模型，或等额度恢复。`;
    const toLead = seat.id !== task.leadSeatId && isLeadFullAccess(store, taskId);
    const payload: QuotaBlockedGatePayload = { type: 'quota_blocked', status: 'pending', ...(toLead ? { decisionOwner: 'lead' } : {}), seatId: seat.id, seatHandle: seat.handle, backend: seat.model.backend, modelId: seat.model.modelId, resetsAt, reason };
    const e = store.gates.appendGate({ taskId, from: { kind: 'kernel' }, body: reason, payload, createdAt: at });
    if (seat.id !== task.leadSeatId) store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
    return store.gates.getGateEvent(taskId, e.seq)!;
  }

  raiseQuotaBlocked(taskId: TaskId, seat: Seat, resetsAt: number | null, at: number, wt: SeatWorktreeSummary | null = null): BoardRecord | null {
    const ev = this.ctx.store.tx(() => this.raiseQuotaBlockedInTx(taskId, seat, resetsAt, at, wt));
    if (ev) this.ctx.emit('board/appended', { event: ev });
    return ev;
  }

  resolveQuotaGatesOfSeat(taskId: TaskId, seatId: SeatId, decision: 'switched' | 'superseded', model?: ModelRef): BoardSeq[] {
    const { store } = this.ctx, now = this.ctx.now(), seqs: BoardSeq[] = [];
    const timer = this.quotaRetries.get(seatId);
    if (timer) clearTimeout(timer);
    this.quotaRetries.delete(seatId);
    store.tx(() => {
      for (const ev of [...store.gates.pendingGates(taskId, ['quota_blocked']), ...store.gates.scheduledQuotaWaits(taskId)]) {
        const gp = ev.payload as QuotaBlockedGatePayload;
        if (gp.seatId !== seatId) continue;
        const resolution = decision === 'switched' && model ? `已为 @${gp.seatHandle} 换用 ${model.modelId}。` : '该成员已恢复，额度受阻已收口。';
        store.gates.updatePayload(taskId, ev.seq, { ...gp, status: 'resolved', decision, resolution, decidedAt: now });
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

  decideQuotaBlocked(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' }, actor: 'user' | 'lead' = 'user'): { gateSeq: BoardSeq; decision: 'wait'; receiptSeq: BoardSeq } {
    const { store } = this.ctx, { taskId, gateSeq, decision } = params;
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
    const resolution = actor === 'lead'
      ? `主控选择等待 @${gp.seatHandle} 的额度恢复（${when}）。到时自动重试一次。`
      : `用户选择等待 @${gp.seatHandle} 的额度恢复（${when}）。恢复前请勿改派该成员的工作；恢复后在成员上点「重试」即可继续。`;
    let receipt!: BoardRecord;
    store.tx(() => {
      receipt = store.board.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: resolution, refs: [gateSeq], payload: { type: 'quota_blocked_decision', gateSeq, seatId: gp.seatId, decision }, createdAt: now });
      if (gp.seatId !== task.leadSeatId) store.board.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
      store.gates.updatePayload(taskId, gateSeq, { ...gp, status: 'resolved', decision, resolution, receiptSeq: receipt.seq, decidedAt: now });
      store.tasks.touchTask(taskId, now);
    });
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
    if (actor === 'lead') this.scheduleQuotaRetry(taskId, gateSeq, store.gates.getGateEvent(taskId, gateSeq)!.payload as QuotaBlockedGatePayload);
    this.ctx.drainQueue();
    return { gateSeq, decision, receiptSeq: receipt.seq };
  }

  // ---- ask_user：结构化多题提问、超时自动采纳推荐项、倒计时暂停与关闭 ----

  private askKey(taskId: TaskId, seq: BoardSeq): string { return `${taskId}:${seq}`; }

  private clearAskTimer(taskId: TaskId, seq: BoardSeq): void {
    const key = this.askKey(taskId, seq);
    const timer = this.askTimers.get(key);
    if (timer) clearTimeout(timer);
    this.askTimers.delete(key);
  }

  /** 严格校验 ask_user 入参：优先 `questions`，否则把旧版 `{ question, options, multiSelect }` 归一为 1 题。 */
  private parseAskArgs(args: Record<string, unknown>): AskUserQuestion[] {
    const hasQuestions = Array.isArray(args.questions) && args.questions.length > 0;
    if (args.questions !== undefined && !Array.isArray(args.questions)) throw new KernelError('bad_request', 'questions must be an array');
    if (hasQuestions) {
      const list = args.questions as unknown[];
      if (list.length > ASK_USER_MAX_QUESTIONS) throw new KernelError('bad_request', `一次最多提 ${ASK_USER_MAX_QUESTIONS} 个问题，请合并或分批提问`);
      list.forEach((item, i) => {
        const q = item as Record<string, unknown> | null;
        if (!q || typeof q !== 'object' || typeof q.question !== 'string' || !q.question.trim()) throw new KernelError('bad_request', `questions[${i}].question is required`);
        const options = normalizeAskUserQuestions({ question: q.question, options: q.options })[0]!.options;
        const ri = q.recommendedIndex;
        if (ri !== undefined && ri !== null && mapRecommendedIndex(q.options, ri, options) === null) {
          throw new KernelError('bad_request', `questions[${i}].recommendedIndex 必须是 options 范围内的下标`);
        }
      });
    }
    const questions = normalizeAskUserQuestions(hasQuestions ? { questions: args.questions } : { question: args.question, options: args.options, multiSelect: args.multiSelect });
    if (!questions.length) throw new KernelError('bad_request', 'question is required');
    return questions;
  }

  askUser(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId)!;
    const questions = this.parseAskArgs(args);
    const title = askUserTitle(questions);
    const fullAccess = isLeadFullAccess(store, taskId);
    const fromLead = fromSeat.id === task.leadSeatId;
    // 成员在完全放行下仍交给主控裁决；主控自己的提问始终面向用户，并带超时自动采纳。
    const toLead = fullAccess && !fromLead;
    const timed = fullAccess && fromLead;
    const rawTimeout = typeof args.timeoutSeconds === 'number' && Number.isFinite(args.timeoutSeconds) ? args.timeoutSeconds : ASK_USER_DEFAULT_TIMEOUT_SECONDS;
    const timeoutSeconds = Math.min(ASK_USER_MAX_TIMEOUT_SECONDS, Math.max(ASK_USER_MIN_TIMEOUT_SECONDS, Math.round(rawTimeout)));
    const now = this.ctx.now();
    this.turns.flushSegment(taskId, fromSeat.id);
    const first = questions[0]!;
    const payload: AskUserGatePayload & { askerSeatId: SeatId; askerHandle: string } = {
      type: 'ask_user', status: 'pending', ...(toLead ? { decisionOwner: 'lead' } : {}),
      question: title, options: first.options, questions, ...(first.multiSelect ? { multiSelect: true } : {}),
      ...(timed ? { autoResolveAt: now + timeoutSeconds * 1000, timeoutSeconds } : {}),
      askerSeatId: fromSeat.id, askerHandle: fromSeat.handle,
    };
    const ev = store.tx(() => {
      const event = store.gates.appendGate({ taskId, from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat), body: title, payload, createdAt: now });
      if (toLead) store.board.insertDelivery(taskId, event.seq, task.leadSeatId, 'lead');
      return store.gates.getGateEvent(taskId, event.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    if (timed) this.scheduleAskTimeout(taskId, ev.seq);
    if (toLead) this.ctx.drainQueue();
    else this.ctx.emit('kernel/notice', { level: 'info', message: `@${fromSeat.handle} 向你提问：${title.slice(0, 80)}`, taskId });
    if (timed) {
      return {
        seq: ev.seq, status: 'pending' as const, autoResolveAt: payload.autoResolveAt, timeoutSeconds,
        message: `已向用户展示选项卡片。用户 ${formatTimeout(timeoutSeconds)}未回复将自动采纳推荐项，结果会以回执发给你；等待回执期间不要重复提问。`,
      };
    }
    return { seq: ev.seq, status: 'pending' as const, ...(toLead ? { decisionOwner: 'lead' as const } : {}) };
  }

  /** 为仍待回答、未暂停且带 autoResolveAt 的主控提问挂定时器（内核重启后也靠它重建）。 */
  scheduleAskTimeout(taskId: TaskId, seq: BoardSeq): void {
    this.clearAskTimer(taskId, seq);
    const gate = this.ctx.store.gates.getGateEvent(taskId, seq);
    const gp = gate?.payload as (Partial<AskUserGatePayload> & Record<string, unknown>) | null;
    if (!gate || gate.kind !== 'gate' || gp?.type !== 'ask_user' || gp.status !== 'pending' || gp.timeoutPaused || gp.decisionOwner === 'lead' || typeof gp.autoResolveAt !== 'number') return;
    const delay = Math.min(Math.max(0, gp.autoResolveAt - this.ctx.now()), 2_147_483_647);
    const timer = setTimeout(() => {
      this.askTimers.delete(this.askKey(taskId, seq));
      if (this.ctx.isClosed()) return;
      this.fireAskTimeout(taskId, seq);
    }, delay);
    timer.unref();
    this.askTimers.set(this.askKey(taskId, seq), timer);
  }

  /** 内核启动/任务恢复：重建未过期的倒计时，已过期的立即（下一 tick）执行；已退出完全放行的清除倒计时。 */
  restoreAskTimeouts(taskId: TaskId): void {
    const { store } = this.ctx;
    const fullAccess = isLeadFullAccess(store, taskId);
    for (const ev of store.gates.pendingGates(taskId, ['ask_user'])) {
      const gp = ev.payload as { autoResolveAt?: number | null };
      if (typeof gp.autoResolveAt !== 'number') continue;
      if (fullAccess) { this.scheduleAskTimeout(taskId, ev.seq); continue; }
      store.gates.updatePayload(taskId, ev.seq, { ...gp, autoResolveAt: null });
      this.emitGateUpdated(taskId, ev.seq);
    }
  }

  private fireAskTimeout(taskId: TaskId, seq: BoardSeq): void {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    const gate = store.gates.getGateEvent(taskId, seq);
    const gp = gate?.payload as (Partial<AskUserGatePayload> & Record<string, unknown>) | null;
    if (!task || (task.status !== 'active' && task.status !== 'paused') || !gate || gp?.type !== 'ask_user' || gp.status !== 'pending' || gp.timeoutPaused || typeof gp.autoResolveAt !== 'number') return;
    if (!isLeadFullAccess(store, taskId)) return;
    if (this.ctx.now() < gp.autoResolveAt) { this.scheduleAskTimeout(taskId, seq); return; }
    const questions = normalizeAskUserQuestions(gp as { questions?: unknown; question?: unknown; options?: unknown });
    try {
      this.answerAskUser({ taskId, gateSeq: seq, answers: defaultAskUserAnswers(questions) }, 'timeout');
    } catch (error) {
      // 与用户手动提交互斥：先到先得，落败方的 conflict 属预期。
      if (!(error instanceof KernelError && error.code === 'conflict')) throw error;
    }
  }

  pauseAskUserTimeout(params: { taskId: TaskId; gateSeq: BoardSeq }): PauseAskUserTimeoutResult {
    const { store } = this.ctx, { taskId, gateSeq } = params;
    const { gp } = this.requireGate<Partial<AskUserGatePayload> & Record<string, unknown>>(taskId, gateSeq, 'ask_user', 'ask_user gate');
    if (gp.status === 'resolved') return { gateSeq, status: 'resolved', timeoutPaused: gp.timeoutPaused === true };
    this.clearAskTimer(taskId, gateSeq);
    if (gp.timeoutPaused === true && gp.autoResolveAt == null) return { gateSeq, status: 'pending', timeoutPaused: true };
    store.tx(() => { store.gates.updatePayload(taskId, gateSeq, { ...gp, timeoutPaused: true, autoResolveAt: null }); });
    this.emitGateUpdated(taskId, gateSeq);
    return { gateSeq, status: 'pending', timeoutPaused: true };
  }

  /** 用户关闭提问：不唤醒主控，直接中断在岗会话并把任务置为暂停。 */
  async cancelAskUser(params: { taskId: TaskId; gateSeq: BoardSeq }): Promise<CancelAskUserResult> {
    const { store } = this.ctx, { taskId, gateSeq } = params;
    const task = requireTask(store, taskId);
    const { gp } = this.requireGate<Partial<AskUserGatePayload> & Record<string, unknown>>(taskId, gateSeq, 'ask_user', 'ask_user gate');
    if (gp.status === 'resolved') {
      if (gp.resolvedBy === 'cancelled' && typeof gp.receiptSeq === 'number') return { gateSeq, receiptSeq: gp.receiptSeq, taskStatus: task.status };
      throw new KernelError('conflict', `提问 #${gateSeq} 已回答，无法关闭`);
    }
    this.clearAskTimer(taskId, gateSeq);
    const now = this.ctx.now();
    let receipt!: BoardRecord, paused = false;
    store.tx(() => {
      const askerId = (typeof gp.askerSeatId === 'string' ? gp.askerSeatId : task.leadSeatId) as SeatId;
      receipt = store.board.appendEvent({
        taskId, kind: 'system', from: { kind: 'kernel' }, body: '用户关闭提问并暂停任务', refs: [gateSeq],
        payload: { type: 'ask_user_cancelled', gateSeq, askerSeatId: askerId }, createdAt: now,
      });
      store.gates.updatePayload(taskId, gateSeq, {
        ...gp, status: 'resolved', resolvedBy: 'cancelled', answer: '用户关闭了提问，任务已暂停', selectedOption: null,
        autoResolveAt: null, decidedAt: now, receiptSeq: receipt.seq,
      });
      if (task.status === 'active') { store.tasks.updateTask(taskId, { status: 'paused' }, now); paused = true; }
      else store.tasks.touchTask(taskId, now);
      store.tasks.updateTaskExt(taskId, { pauseReason: 'user_closed_ask_user' });
    });
    if (paused) emitTask(this.ctx, taskId);
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
    await this.interruptTaskSessions(taskId);
    return { gateSeq, receiptSeq: receipt.seq, taskStatus: store.tasks.getTask(taskId)!.status };
  }

  /** 校验并规范化结构化回答：每题至多一项；单选至多 1 个选项；选项必须来自候选；未列出的题视为跳过。 */
  private canonicalAnswers(questions: AskUserQuestion[], raw: AskUserQuestionAnswer[]): AskUserQuestionAnswer[] {
    const byIndex = new Map<number, AskUserQuestionAnswer>();
    for (const a of raw) {
      if (!a || typeof a !== 'object' || !Number.isInteger(a.questionIndex) || a.questionIndex < 0 || a.questionIndex >= questions.length) {
        throw new KernelError('bad_request', `answers 含无效的 questionIndex：${String((a as { questionIndex?: unknown })?.questionIndex)}`);
      }
      if (byIndex.has(a.questionIndex)) throw new KernelError('bad_request', `问题 ${a.questionIndex + 1} 重复作答`);
      byIndex.set(a.questionIndex, a);
    }
    return questions.map((q, i) => {
      const a = byIndex.get(i);
      const customText = typeof a?.customText === 'string' && a.customText.trim() ? a.customText.trim() : undefined;
      const selected = [...new Set((Array.isArray(a?.selectedOptions) ? a!.selectedOptions : []).map((o) => String(o).trim()).filter(Boolean))];
      if (!a || a.skipped === true || (!selected.length && customText === undefined)) {
        if (a && a.skipped !== true) throw new KernelError('bad_request', `问题 ${i + 1} 需要选择选项、填写内容，或标记跳过`);
        return { questionIndex: i, selectedOptions: [], skipped: true };
      }
      for (const o of selected) if (!q.options.includes(o)) throw new KernelError('bad_request', `选项「${o}」不在问题 ${i + 1} 的候选项中`);
      if (!q.multiSelect && selected.length > 1) throw new KernelError('bad_request', `问题 ${i + 1} 为单选，只能选择 1 项`);
      return { questionIndex: i, selectedOptions: selected, ...(customText !== undefined ? { customText } : {}) };
    });
  }

  answerAskUser(params: AnswerAskUserParams, actor: 'user' | 'lead' | 'timeout' = 'user'): AnswerAskUserResult {
    const { store } = this.ctx, { taskId, gateSeq } = params;
    const task = requireTask(store, taskId);
    const { gate, gp } = this.requireGate<Partial<AskUserGatePayload> & Record<string, unknown>>(taskId, gateSeq, 'ask_user', 'ask_user gate');

    const questions = normalizeAskUserQuestions(gp as { questions?: unknown; question?: unknown; options?: unknown; multiSelect?: unknown });
    if (!questions.length) throw new KernelError('not_found', `ask_user gate #${gateSeq} has no question`);
    const structured = Array.isArray(params.answers);
    let answers: AskUserQuestionAnswer[], answer: string, selectedOption: string | null;
    if (structured) {
      answers = this.canonicalAnswers(questions, params.answers!);
      selectedOption = answers[0]?.selectedOptions[0] ?? null;
      answer = questions.length === 1
        ? formatAskUserAnswer(answers[0])
        : answers.map((a, i) => `${i + 1}. ${questions[i]!.question}：${formatAskUserAnswer(a)}`).join('\n');
    } else {
      if (questions.length > 1) throw new KernelError('bad_request', '该提问包含多个问题，请通过 answers 逐题回答');
      const options = questions[0]!.options;
      selectedOption = typeof params.selectedOption === 'string' && params.selectedOption.trim() ? params.selectedOption.trim() : null;
      if (selectedOption !== null && !options.includes(selectedOption)) throw new KernelError('bad_request', `选项「${selectedOption}」不在提问的候选项中`);
      answer = (typeof params.answer === 'string' ? params.answer.trim() : '') || selectedOption || '';
      if (!answer) throw new KernelError('bad_request', 'answer is required');
      answers = [{ questionIndex: 0, selectedOptions: selectedOption ? [selectedOption] : [], ...(answer !== selectedOption ? { customText: answer } : {}) }];
    }
    if (gp.status === 'resolved') {
      if (gp.resolvedBy === 'cancelled') throw new KernelError('conflict', `提问 #${gateSeq} 已被用户关闭，任务已暂停`);
      const same = Array.isArray(gp.answers)
        ? JSON.stringify(gp.answers) === JSON.stringify(answers)
        : gp.answer === answer && (gp.selectedOption ?? null) === selectedOption;
      if (actor !== 'timeout' && same && typeof gp.receiptSeq === 'number') return { gateSeq, receiptSeq: gp.receiptSeq, answer, selectedOption, answers, ...(typeof gp.resolvedBy === 'string' ? { resolvedBy: gp.resolvedBy as AskUserResolvedBy } : {}) };
      throw new KernelError('conflict', `提问 #${gateSeq} 已回答（${String(gp.answer ?? '')}），不可更改`);
    }

    const askerId = (typeof gp.askerSeatId === 'string' ? gp.askerSeatId : gate.from.kind === 'seat' ? gate.from.seatId : task.leadSeatId) as SeatId;
    const asker = store.tasks.getSeat(taskId, askerId);
    const askerHandle = asker?.handle ?? (typeof gp.askerHandle === 'string' ? gp.askerHandle : '提问成员');
    const resolvedBy: AskUserResolvedBy = actor;
    const now = this.ctx.now();
    const title = typeof gp.question === 'string' && gp.question ? gp.question : gate.body;
    let receiptBody: string;
    if (actor === 'timeout') {
      const secs = typeof gp.timeoutSeconds === 'number' ? gp.timeoutSeconds : ASK_USER_DEFAULT_TIMEOUT_SECONDS;
      const lines = answers.map((a, i) => `${i + 1}. ${questions[i]!.question}：${a.skipped ? '（无候选项，已跳过；请按最优默认方案自行推进，并在交付中说明所做假设）' : formatAskUserAnswer(a)}`);
      receiptBody = `[用户 ${formatTimeout(secs)}未回复，已自动采纳推荐项] @${askerHandle} 的提问（#${gateSeq}）：\n${lines.join('\n')}`;
    } else {
      receiptBody = `${actor === 'lead' ? '主控' : '用户'}回答了 @${askerHandle} 的提问（#${gateSeq}${questions.length > 1 ? `，共 ${questions.length} 题` : `「${title.slice(0, 60)}」`}）：${questions.length > 1 ? '\n' : ''}${answer}`;
    }
    let receipt!: BoardRecord, resumed = false;
    store.tx(() => {
      const payload: AskUserAnswerPayload = { type: 'ask_user_answer', gateSeq, answer, selectedOption, askerSeatId: askerId, answers, resolvedBy };
      receipt = store.board.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: receiptBody, refs: [gateSeq], payload, createdAt: now });
      const active = asker?.lifecycle === 'active';
      if (active) store.board.insertDelivery(taskId, receipt.seq, asker.id, asker.id === task.leadSeatId ? 'lead' : 'direct');
      if (!active || asker.id !== task.leadSeatId) store.board.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
      store.gates.updatePayload(taskId, gateSeq, {
        ...gp, status: 'resolved', answer, selectedOption, answers, resolvedBy, autoResolveAt: null, decidedAt: now, receiptSeq: receipt.seq,
      });
      if (actor === 'user' || task.status !== 'paused') store.tasks.updateTaskExt(taskId, { pingpongCount: 0, stallStage: 0, pauseReason: null });
      if (actor === 'user' && task.status === 'paused') { store.tasks.updateTask(taskId, { status: 'active' }, now); resumed = true; }
      else store.tasks.touchTask(taskId, now);
    });
    this.clearAskTimer(taskId, gateSeq);
    if (resumed) emitTask(this.ctx, taskId);
    this.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
    this.ctx.drainQueue();
    return { gateSeq, receiptSeq: receipt.seq, answer, selectedOption, answers, resolvedBy };
  }
}

function formatTimeout(seconds: number): string {
  return seconds % 60 === 0 ? `${seconds / 60} 分钟` : `${seconds} 秒`;
}
