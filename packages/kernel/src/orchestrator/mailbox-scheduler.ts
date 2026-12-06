import {
  CONCURRENCY_LIMIT_MAX, CONCURRENCY_LIMIT_MIN, DECISION_GATE_KINDS,
  DEFAULT_MAX_GLOBAL_CONCURRENT, DEFAULT_MAX_PER_BACKEND_CONCURRENT,
  type BackendKind, type BoardEvent, type BoardSeq, type ComposerDraft, type ComposerRoute,
  type ComposerSendResult, type ConcurrencySettings, type DraftAttachment, type DraftMention,
  type FollowUpMode, type MentionRejection, type QueuedMessage, type QueuedMessageId, type QueueReason,
  type QueueSendNowResult, type Seat, type SeatId, type Task, type TaskId,
  type TurnId, type UserMessagePayload,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { type ActiveTurnState, fromSnapshotOf, isLeadFullAccess, type OrchestratorContext } from './context';
import { formatMailboxBatch } from './prompts';
import { resolveRoute, type RouteResolution } from './router';
import type { SessionPool } from './session-pool';
import type { TurnStream } from './turn-stream';

export { DEFAULT_MAX_GLOBAL_CONCURRENT, DEFAULT_MAX_PER_BACKEND_CONCURRENT };
export const CONCURRENCY_SETTINGS_KEY = 'concurrency_settings_v1';

function isValidConcurrencyLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= CONCURRENCY_LIMIT_MIN && value <= CONCURRENCY_LIMIT_MAX;
}

function readStoredConcurrencySettings(store: OrchestratorContext['store']): Partial<ConcurrencySettings> {
  try {
    const raw = store.getMeta(CONCURRENCY_SETTINGS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Partial<ConcurrencySettings> = {};
    if (isValidConcurrencyLimit(parsed.maxGlobalConcurrent)) out.maxGlobalConcurrent = parsed.maxGlobalConcurrent;
    if (isValidConcurrencyLimit(parsed.maxPerBackendConcurrent)) out.maxPerBackendConcurrent = parsed.maxPerBackendConcurrent;
    return out;
  } catch {
    return {};
  }
}

export function resolveConcurrencyLimit(explicit: number | undefined, envName: string, fallback: number, env: Record<string, string | undefined> = process.env): number {
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0) return explicit;
  const raw = env[envName]?.trim();
  if (raw && /^[1-9]\d*$/.test(raw)) { const p = Number(raw); if (Number.isSafeInteger(p) && p > 0) return p; }
  return fallback;
}

export interface MailboxSchedulerOptions { maxGlobalConcurrent?: number; maxPerBackendConcurrent?: number; pingpongLimit?: number; }
export interface MailboxSchedulerDeps {
  readonly turns: TurnStream;
  readonly sessions: Pick<SessionPool, 'steerTarget' | 'isTurnActive' | 'hasActiveContextAction' | 'hasBackgroundTasks' | 'interruptHandle' | 'executeTurn' | 'hasCancelledLaunch'>;
  isRetiring(seatId: SeatId): boolean;
  isRewinding?(taskId: TaskId): boolean;
  hasReviewChecks(taskId: TaskId): boolean;
}

type FollowUpPlan = { kind: 'board' } | { kind: 'steer'; turn: ActiveTurnState } | { kind: 'queue'; reason: QueueReason };
type SteerOutcome = 'sent' | 'rejected' | 'cancelled';

export const deriveTitle = (text: string): string | null => {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0)?.replace(/\s+/g, ' ').trim();
  return !first ? null : first.length > 28 ? `${first.slice(0, 28)}…` : first;
};
const recipientOf = (res: RouteResolution): SeatId => (res.route!.mode === 'lead' ? res.leadSeatId : res.route!.seatId);

export class MailboxScheduler {
  maxGlobal: number;
  maxPerBackend: number;
  private readonly pingpongLimit: number;
  private readonly inFlightSteer = new Map<SeatId, { done: Promise<void>; cancel: () => void }>();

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
    const nextGlobal = patch.maxGlobalConcurrent ?? this.maxGlobal;
    const nextPerBackend = patch.maxPerBackendConcurrent ?? this.maxPerBackend;
    if (!isValidConcurrencyLimit(nextGlobal) || !isValidConcurrencyLimit(nextPerBackend)) {
      throw new KernelError('bad_request', `并发上限必须为 ${CONCURRENCY_LIMIT_MIN}–${CONCURRENCY_LIMIT_MAX} 的整数`);
    }
    const next: ConcurrencySettings = { maxGlobalConcurrent: nextGlobal, maxPerBackendConcurrent: nextPerBackend };
    this.ctx.store.setMeta(CONCURRENCY_SETTINGS_KEY, JSON.stringify(next));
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

    const existing = store.eventByClientId(params.taskId, params.clientMessageId);
    if (existing) {
      const dm = (existing.event.payload as UserMessagePayload | null)?.deliveryMode;
      return { ok: true, seq: existing.event.seq, route: existing.route ?? { mode: 'lead', mentions: [] }, delivery: dm === 'steer' ? 'steer' : 'board' };
    }
    const queuedAlready = store.queuedByClientId(params.taskId, params.clientMessageId);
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
      const resumed = store.tx(() => { store.insertQueued(item); return this.applyUserInput(params.taskId, now, null); });
      if (resumed) this.ctx.emit('task/updated', { task: resumed });
      this.emitQueue(params.taskId);
      this.drainQueue();
      const still = store.getQueued(params.taskId, item.id);
      if (still) return { ok: true, seq: null, route: pre.route, delivery: 'queued', queued: still };
      const landed = store.eventByClientId(params.taskId, params.clientMessageId)!;
      return { ok: true, seq: landed.event.seq, route: landed.route ?? pre.route, delivery: 'board' };
    }

    let steerTurnId: TurnId | null | undefined;
    if (plan.kind === 'steer') { this.deps.turns.flushSegment(params.taskId, recipient); steerTurnId = plan.turn.turnId; }
    const res = this.appendUserMessage(params, plan.kind === 'steer' ? { deliveryMode: 'steer', steerTurnId: steerTurnId ?? null } : {});
    if (!res.ok) return res;
    this.drainQueue();
    return { ok: true, seq: res.event.seq, route: res.route, delivery: plan.kind === 'steer' ? 'steer' : 'board' };
  }

  private planFollowUp(taskId: TaskId, seatId: SeatId, requested: FollowUpMode | undefined): FollowUpPlan {
    const turn = this.deps.turns.get(seatId);
    if (!turn || turn.taskId !== taskId) {
      return this.ctx.store.listQueued(taskId).some((q) => q.seatId === seatId && q.rejections.length === 0)
        ? { kind: 'queue', reason: 'behind_queue' } : { kind: 'board' };
    }
    if (requested === 'queue') return { kind: 'queue', reason: 'requested' };
    return this.deps.sessions.steerTarget(turn)
      ? { kind: 'steer', turn }
      : { kind: 'queue', reason: this.ctx.adapters[turn.backend].capabilities.steer === 'native' ? 'turn_not_steerable' : 'steer_unsupported' };
  }

  private appendUserMessage(
    draft: ComposerDraft & { clientMessageId: string },
    extra: Pick<UserMessagePayload, 'deliveryMode' | 'steerTurnId' | 'queuedAt'>,
    inTx?: () => void,
  ): { ok: true; event: BoardEvent; route: ComposerRoute } | { ok: false; rejections: MentionRejection[] } {
    const { store } = this.ctx;
    let created: BoardEvent | null = null, route: ComposerRoute | null = null, rejections: MentionRejection[] = [], resumed: Task | null = null;
    store.tx(() => {
      const res = resolveRoute(store, draft);
      if (res.rejections.length > 0 || !res.route) { rejections = res.rejections; return; }
      route = res.route;
      const now = this.ctx.now();
      const attachments = Array.isArray(draft.attachments) && draft.attachments.length ? draft.attachments : undefined;
      const body = draft.text.trim() ? draft.text : attachments ? attachments.map((a) => `[${a.kind === 'image' ? '图片' : '文件'}: ${a.name}]`).join(' ') : draft.text;
      const payload: UserMessagePayload | undefined = attachments || extra.deliveryMode !== undefined
        ? { route: res.route, mentions: draft.mentions, ...(attachments ? { attachments } : {}), ...extra } : undefined;
      const ev = store.appendEvent({ taskId: draft.taskId, kind: 'user_message', from: { kind: 'user' }, body, payload, route: res.route, clientMessageId: draft.clientMessageId, createdAt: now });
      store.insertDelivery(draft.taskId, ev.seq, recipientOf(res), res.route.mode);
      for (const m of res.mentions) store.insertMention(draft.taskId, ev.seq, m.seatId, m.start, m.end);
      resumed = this.applyUserInput(draft.taskId, now, ev.seq === 1 ? deriveTitle(body) : null);
      inTx?.();
      created = store.getEvent(draft.taskId, ev.seq)!;
    });
    if (rejections.length > 0 || !created || !route) return { ok: false, rejections };
    if (resumed) this.ctx.emit('task/updated', { task: resumed });
    this.ctx.emit('board/appended', { event: created });
    return { ok: true, event: created, route };
  }

  private applyUserInput(taskId: TaskId, now: number, firstTitle: string | null): Task | null {
    const { store } = this.ctx;
    const task = store.getTask(taskId)!;
    store.updateTaskExt(taskId, { pingpongCount: 0, stallStage: 0, pauseReason: null });
    const patch: Partial<Pick<Task, 'status' | 'title'>> = {};
    if (task.status === 'paused') patch.status = 'active';
    if (firstTitle && task.title === '新任务') patch.title = firstTitle;
    if (Object.keys(patch).length) { store.updateTask(taskId, patch, now); return store.getTask(taskId)!; }
    store.touchTask(taskId, now);
    return null;
  }

  listQueue(taskId: TaskId): QueuedMessage[] {
    if (!this.ctx.store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    return this.ctx.store.listQueued(taskId);
  }

  updateQueued(params: { taskId: TaskId; queueId: QueuedMessageId; text: string; mentions: DraftMention[]; attachments?: DraftAttachment[] }): { ok: true; item: QueuedMessage } | { ok: false; rejections: MentionRejection[] } {
    const { store } = this.ctx;
    const item = store.getQueued(params.taskId, params.queueId);
    if (!item) throw new KernelError('not_found', `queued message ${params.queueId} not found (already delivered or removed)`);
    const res = resolveRoute(store, { taskId: params.taskId, text: params.text, mentions: Array.isArray(params.mentions) ? params.mentions : [], focusSeatId: item.focusSeatId });
    if (res.rejections.length > 0 || !res.route) return { ok: false, rejections: res.rejections };
    const updated: QueuedMessage = { ...item, seatId: recipientOf(res), route: res.route, text: params.text, mentions: res.mentions, attachments: Array.isArray(params.attachments) ? params.attachments : item.attachments, rejections: [], updatedAt: this.ctx.now() };
    store.updateQueued(updated);
    this.emitQueue(params.taskId);
    this.drainQueue();
    return { ok: true, item: store.getQueued(params.taskId, params.queueId) ?? updated };
  }

  removeQueued(taskId: TaskId, queueId: QueuedMessageId): { ok: true; removed: boolean } {
    if (!this.ctx.store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    const removed = this.ctx.store.deleteQueued(taskId, queueId);
    if (removed) { this.emitQueue(taskId); this.drainQueue(); }
    return { ok: true, removed };
  }

  async sendQueuedNow(taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt'): Promise<QueueSendNowResult> {
    const { store } = this.ctx;
    if (strategy !== undefined && strategy !== 'steer' && strategy !== 'interrupt') throw new KernelError('bad_request', `invalid strategy: ${String(strategy)}`);
    const item = store.getQueued(taskId, queueId);
    if (!item) throw new KernelError('not_found', `queued message ${queueId} not found (already delivered or removed)`);
    const rawTurn = this.deps.turns.get(item.seatId);
    const turn = rawTurn && rawTurn.taskId === taskId ? rawTurn : null;
    const steerable = turn && this.deps.sessions.steerTarget(turn);
    if (turn && strategy === 'steer' && !steerable) throw new KernelError('conflict', '目标岗位当前回合暂时无法插话，请等待排队投递');

    const promoted: QueuedMessage = { ...item, sendNowAt: item.sendNowAt ?? this.ctx.now(), updatedAt: this.ctx.now() };
    store.updateQueued(promoted);
    this.emitQueue(taskId);

    if (!turn) { this.drainQueue(); return this.sendNowOutcome(taskId, promoted); }
    if (strategy !== 'interrupt') {
      if (!steerable) return this.sendNowOutcome(taskId, promoted);
      if (this.deliverQueued(promoted, { deliveryMode: 'steer', steerTurnId: turn.turnId, queuedAt: item.createdAt }, true)) this.drainQueue();
      return this.sendNowOutcome(taskId, promoted);
    }
    if (!turn.sessionId || !(await this.deps.sessions.interruptHandle(turn.sessionId))) return this.sendNowOutcome(taskId, promoted);
    const after = store.getQueued(taskId, queueId);
    return after ? { ok: true, outcome: 'interrupting', seq: null, item: after } : this.sendNowOutcome(taskId, promoted);
  }

  private sendNowOutcome(taskId: TaskId, item: QueuedMessage): QueueSendNowResult {
    const still = this.ctx.store.getQueued(taskId, item.id);
    if (still) return { ok: true, outcome: 'pending', seq: null, item: still };
    const ev = this.ctx.store.eventByClientId(taskId, item.clientMessageId);
    if (!ev) return { ok: true, outcome: 'pending', seq: null, item };
    return { ok: true, outcome: (ev.event.payload as UserMessagePayload | null)?.deliveryMode === 'steer' ? 'steered' : 'dispatched', seq: ev.event.seq };
  }

  private deliverQueued(item: QueuedMessage, extra: Pick<UserMessagePayload, 'deliveryMode' | 'steerTurnId' | 'queuedAt'>, flushFirst = false): boolean {
    const { store } = this.ctx;
    const draft = { taskId: item.taskId, text: item.text, mentions: item.mentions, focusSeatId: item.focusSeatId, attachments: item.attachments.length ? item.attachments : undefined, clientMessageId: item.clientMessageId };
    const pre = resolveRoute(store, draft);
    if (pre.rejections.length > 0 || !pre.route) { this.markQueuedRejected(item, pre.rejections); return false; }
    if (flushFirst) this.deps.turns.flushSegment(item.taskId, recipientOf(pre));
    const res = this.appendUserMessage(draft, extra, () => store.deleteQueued(item.taskId, item.id));
    if (!res.ok) { this.markQueuedRejected(item, res.rejections); return false; }
    this.emitQueue(item.taskId);
    return true;
  }

  private markQueuedRejected(item: QueuedMessage, rejections: MentionRejection[]): void {
    if (JSON.stringify(item.rejections) === JSON.stringify(rejections)) return;
    this.ctx.store.updateQueued({ ...item, rejections, updatedAt: this.ctx.now() });
    this.emitQueue(item.taskId);
  }

  private emitQueue(taskId: TaskId): void { this.ctx.emit('queue/updated', { taskId, queue: this.ctx.store.listQueued(taskId) }); }

  private collectQueueHeads(): Map<string, QueuedMessage[]> {
    const { store } = this.ctx, heads = new Map<string, QueuedMessage[]>();
    for (const item of store.listQueued()) {
      const seat = store.getSeat(item.taskId, item.seatId);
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
    const seqs = this.ctx.store.deliveriesFor(taskId, seatId, ['pending']).map((d) => d.seq);
    return seqs.length > 0 && this.ctx.store.eventsBySeqs(taskId, seqs).some((e) => e.kind === 'user_message' && (e.payload as UserMessagePayload | null)?.deliveryMode === 'queued');
  }

  boardPost(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq; deliveredTo: string[] } {
    const { store } = this.ctx;
    const text = typeof args.text === 'string' ? args.text : '';
    if (!text.trim()) throw new KernelError('bad_request', 'text is required');
    const refs = Array.isArray(args.refs) ? (args.refs.filter((n): n is number => Number.isInteger(n)) as BoardSeq[]) : [];
    const toRaw = Array.isArray(args.to) ? args.to.map(String) : [];
    const targets = args.silent === true ? [] : [...new Map(toRaw.map((t) => this.ctx.resolveTargetSeat(taskId, t)).map((s) => [s.id, s])).values()];
    this.deps.turns.flushSegment(taskId, fromSeat.id);
    const fullEv = store.tx(() => {
      const ev = store.appendEvent({ taskId, kind: 'agent_message', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat), body: text, refs, createdAt: this.ctx.now() });
      for (const t of targets) store.insertDelivery(taskId, ev.seq, t.id, 'direct');
      if (targets.length) store.updateTaskExt(taskId, { stallStage: 0 });
      return store.getEvent(taskId, ev.seq)!;
    });
    this.ctx.emit('board/appended', { event: fullEv });
    if (targets.length) { this.recordSeatToSeatMessage(taskId); this.drainQueue(); }
    return { seq: fullEv.seq, deliveredTo: targets.map((t) => t.handle) };
  }

  boardRead(taskId: TaskId, callerSeat: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const limit = typeof args.limit === 'number' ? Math.min(Math.max(args.limit, 1), 200) : 50;
    let events = Array.isArray(args.seqs)
      ? store.eventsBySeqs(taskId, args.seqs.filter((n): n is number => Number.isInteger(n)))
      : typeof args.since === 'number' ? store.eventsAfter(taskId, args.since, limit) : store.page(taskId, undefined, limit);

    const openBs = store.openBrainstorm(taskId);
    if (openBs && callerSeat.role !== 'lead') {
      events = events.map((e) => (e.payload as { type?: string } | null)?.type === 'brainstorm'
        ? { ...e, payload: { type: 'brainstorm', status: 'collecting', topic: openBs.topic, proposals: [] } } : e);
    }
    events = events.flatMap((e) => {
      if (e.kind !== 'system' || !e.payload || typeof e.payload !== 'object') return [e];
      const p = e.payload as Record<string, unknown>;
      if (p.type === 'experience_recorded') {
        if (callerSeat.role !== 'lead' && p.scope === 'seat' && p.seatHandle !== callerSeat.handle) return [];
        if ('before' in p) { const { before: _, ...rest } = p; return [{ ...e, payload: rest }]; }
        return [e];
      }
      if (p.type === 'experience_recalled') {
        if (callerSeat.role === 'lead') return [e];
        const isTargetSeat = typeof p.seatId === 'string' && p.seatId === callerSeat.id;
        const rawEntries = Array.isArray(p.entries) ? p.entries : [];
        const visible = rawEntries.filter((item) => {
          if (!item || typeof item !== 'object') return false;
          const rec = item as { scope?: unknown };
          return rec.scope === 'shared' || isTargetSeat;
        });
        if (visible.length === 0) return [];
        if (visible.length === rawEntries.length) return [e];
        const seatHandle = typeof p.seatHandle === 'string' ? p.seatHandle : '';
        const titles = visible.map((item) => `「${String((item as { title?: unknown }).title ?? '')}」`).join('、');
        return [{
          ...e,
          body: `已为 @${seatHandle} 主动召回 ${visible.length} 条工作区经验：${titles}`,
          payload: { ...p, entries: visible },
        }];
      }
      return [e];
    });
    return {
      events: args.includeSteps === true
        ? events.map((e) => this.redactCrossSeatExperienceSteps(e, callerSeat))
        : events.map((e) => e.kind !== 'agent_message' ? e : { seq: e.seq, kind: e.kind, from: e.from, to: e.to, body: e.body, refs: e.refs, createdAt: e.createdAt }),
    };
  }

  private redactCrossSeatExperienceSteps(event: BoardEvent, callerSeat: Seat): BoardEvent {
    if (callerSeat.role === 'lead' || event.kind !== 'agent_message' || (event.from.kind === 'seat' && event.from.seatId === callerSeat.id)) return event;
    const payload = event.payload as Record<string, unknown> | null;
    if (!payload || !Array.isArray(payload.steps)) return event;
    let changed = false;
    const steps = payload.steps.map((raw) => {
      const s = raw as Record<string, unknown> | null;
      if (!s || s.kind !== 'tool' || typeof s.name !== 'string') return raw;
      const lower = s.name.toLowerCase();
      if (lower.includes('experience_')) {
        changed = true;
        return { ...s, title: s.name, input: undefined, output: '[经验详情受岗位作用域保护，已隐藏]' };
      }
      if ((lower.includes('accept_and_merge') || lower.includes('board_read')) && s.output !== undefined) {
        const redacted = redactExperienceHintOutput(s.output);
        if (redacted !== s.output) {
          changed = true;
          return { ...s, output: redacted };
        }
      }
      return raw;
    });
    return changed ? { ...event, payload: { ...payload, steps } } : event;
  }

  handoff(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq; to: string } {
    const { store } = this.ctx;
    const to = this.ctx.resolveTargetSeat(taskId, String(args.to ?? ''));
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
    if (!summary) throw new KernelError('bad_request', 'summary is required');
    const refs = Array.isArray(args.refs) ? (args.refs.filter((n): n is number => Number.isInteger(n)) as BoardSeq[]) : [];
    this.deps.turns.flushSegment(taskId, fromSeat.id);
    const ev = store.tx(() => {
      const e = store.appendEvent({ taskId, kind: 'handoff', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat), body: summary, refs, createdAt: this.ctx.now() });
      store.insertDelivery(taskId, e.seq, to.id, 'handoff');
      store.updateTaskExt(taskId, { stallStage: 0 });
      return store.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    this.recordSeatToSeatMessage(taskId);
    this.drainQueue();
    return { seq: ev.seq, to: to.handle };
  }

  recordSeatToSeatMessage(taskId: TaskId): void {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task || task.status !== 'active') return;
    const next = store.taskExt(taskId).pingpongCount + 1;
    store.updateTaskExt(taskId, { pingpongCount: next });
    if (next < this.pingpongLimit) return;
    const now = this.ctx.now();
    const toLead = isLeadFullAccess(store, taskId);
    const ev = store.tx(() => {
      store.updateTask(taskId, { status: 'paused' }, now);
      store.updateTaskExt(taskId, { pauseReason: 'pingpong_circuit_breaker' });
      const event = store.appendEvent({
        taskId, kind: 'gate', from: { kind: 'kernel' },
        body: `[防乒乓熔断] 连续 ${next} 条职位间消息既无用户输入也无新代码提交。${toLead ? '成员调度已暂停，请主控检查原因并调整分工，然后调用 resume_collaboration 继续。' : '任务已暂停，请主控或用户介入。'}`,
        payload: { type: 'pingpong_paused', count: next, limit: this.pingpongLimit }, createdAt: now,
      });
      if (toLead) store.insertDelivery(taskId, event.seq, task.leadSeatId, 'lead');
      return store.getEvent(taskId, event.seq)!;
    });
    this.ctx.emit('task/updated', { task: store.getTask(taskId)! });
    this.ctx.emit('board/appended', { event: ev });
    if (!toLead) this.ctx.emit('kernel/notice', { level: 'warn', message: `任务已触发防乒乓熔断（连续 ${next} 轮无新产物），已自动暂停。`, taskId });
  }

  resumeCollaboration(taskId: TaskId): { status: 'active' } {
    const { store } = this.ctx;
    if (store.getTask(taskId)?.status !== 'paused' || store.taskExt(taskId).pauseReason !== 'pingpong_circuit_breaker') {
      throw new KernelError('conflict', '任务当前没有因防乒乓熔断暂停');
    }
    store.tx(() => {
      store.updateTask(taskId, { status: 'active' }, this.ctx.now());
      store.updateTaskExt(taskId, { pingpongCount: 0, stallStage: 0, pauseReason: null });
    });
    this.ctx.emit('task/updated', { task: store.getTask(taskId)! });
    this.drainQueue();
    return { status: 'active' };
  }

  checkStall(taskId: TaskId): void {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task || task.status !== 'active' || this.deps.hasReviewChecks(taskId)) return;
    const seats = store.listSeats(taskId).filter((s) => s.lifecycle === 'active');
    if (seats.some((s) => s.runtime === 'quota_blocked' || s.runtime === 'running' || s.runtime === 'queued' || s.runtime === 'awaiting_approval' || (s.currentSessionId && this.deps.sessions.hasBackgroundTasks(s.currentSessionId)))) return;
    if (store.pendingDeliveryCount(taskId) > 0 || store.pendingApprovals(taskId).length > 0 || store.pendingGates(taskId, DECISION_GATE_KINDS).length > 0) return;

    const open = store.assignmentsOf(taskId).filter((a) => a.state === 'briefed' || a.state === 'working' || a.state === 'in_review' || a.state === 'changes_requested');
    const bs = store.openBrainstorm(taskId);
    if (!open.length && !bs) return;

    const pendingWork = JSON.stringify([bs?.id, open.map((a) => [a.id, a.state, a.reviewRound, a.updatedAt])]);
    const alreadyReported = (store.lastSystemEvent(taskId, 'stall')?.payload as { pendingWork?: string } | null)?.pendingWork === pendingWork;
    const stage = store.taskExt(taskId).stallStage;
    if (alreadyReported && stage === 0) return;
    if (!alreadyReported) {
      const ev = store.tx(() => {
        store.updateTaskExt(taskId, { stallStage: 1 });
        const e = store.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: `[停滞] 当前没有岗位在执行或等待审批，仍有 ${open.length} 项交付未完成${bs ? '、头脑风暴未结束' : ''}。请主控核实待办和下一步。`,
          payload: { type: 'stall', stage: 1, pendingWork }, createdAt: this.ctx.now(),
        });
        store.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
        return store.getEvent(taskId, e.seq)!;
      });
      this.ctx.emit('board/appended', { event: ev });
      this.drainQueue();
    } else if (stage === 1) {
      store.updateTaskExt(taskId, { stallStage: 2 });
      const message = isLeadFullAccess(store, taskId)
        ? `任务「${task.title}」仍处于停滞状态，主控在收到提示后未推进。`
        : `任务「${task.title}」仍处于停滞状态（主控回合结束后无新动作），需要你介入处理。`;
      this.ctx.emit('kernel/notice', { level: 'warn', message, taskId });
    }
  }

  drainQueue(): void {
    if (this.ctx.isClosed()) return;
    const { store } = this.ctx;
    const queueHeads = this.collectQueueHeads();
    const memberByBackend = new Map<BackendKind, number>(), leadByBackend = new Map<BackendKind, number>();
    let memberTotal = 0;
    for (const t of this.deps.turns.allActive()) {
      if (t.role === 'lead') leadByBackend.set(t.backend, (leadByBackend.get(t.backend) ?? 0) + 1);
      else { memberTotal++; memberByBackend.set(t.backend, (memberByBackend.get(t.backend) ?? 0) + 1); }
    }

    const activeSeats = store.allActiveSeats();
    const runnable = activeSeats
      .map((seat) => {
        const pending = store.deliveriesFor(seat.taskId, seat.id, ['pending']);
        const queue = this.deps.turns.has(seat.id) ? [] : (queueHeads.get(`${seat.taskId}/${seat.id}`) ?? []);
        const firstP = pending[0] ? store.getEvent(seat.taskId, pending[0].seq)?.createdAt ?? Infinity : Infinity;
        return { seat, pending, queue, arrivedAt: Math.min(firstP, queue[0]?.createdAt ?? Infinity) };
      })
      .filter((x) => x.pending.length > 0 || x.queue.length > 0)
      .sort((a, b) => (a.seat.role === 'lead' ? 0 : 1) - (b.seat.role === 'lead' ? 0 : 1)
        || (a.seat.runtime === 'queued' ? 0 : 1) - (b.seat.runtime === 'queued' ? 0 : 1)
        || a.arrivedAt - b.arrivedAt
        || Number(a.pending[0]?.seq ?? Infinity) - Number(b.pending[0]?.seq ?? Infinity));

    for (const { seat, pending, queue } of runnable) {
      const task = store.getTask(seat.taskId);
      if (!task || this.deps.isRewinding?.(task.id) || seat.runtime === 'quota_blocked' || seat.runtime === 'failed' || this.deps.isRetiring(seat.id) || this.deps.sessions.hasCancelledLaunch(seat.id)) continue;
      const canResolvePause = task.status === 'paused' && seat.id === task.leadSeatId && pending.length > 0 &&
        isLeadFullAccess(store, task.id) && store.taskExt(task.id).pauseReason === 'pingpong_circuit_breaker';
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
          store.setDeliveryState(seat.taskId, seat.id, seqs, 'delivered', this.ctx.now());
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
              store.setDeliveryState(seat.taskId, seat.id, seqs, 'unknown_outcome', this.ctx.now());
            } else if (outcome === 'rejected') {
              store.setDeliveryState(seat.taskId, seat.id, seqs, 'pending', this.ctx.now());
              if (current) for (const q of seqs) activeTurn.deferredSeqs.add(q);
              this.markSteerFallback(seat.taskId, seat.id, seqs);
            } else if (current) {
              activeTurn.deliveredSeqs.push(...seqs);
            } else {
              store.setDeliveryState(seat.taskId, seat.id, seqs, 'consumed', this.ctx.now());
            }
          }).finally(() => {
            if (this.inFlightSteer.get(seat.id)?.done === done) this.inFlightSteer.delete(seat.id);
            if (!this.ctx.isClosed() && store.deliveriesFor(seat.taskId, seat.id, ['pending']).some((d) => !activeTurn.deferredSeqs.has(d.seq))) queueMicrotask(() => this.drainQueue());
          });
          this.inFlightSteer.set(seat.id, { done, cancel });
        }
        continue;
      }

      if (seat.runtime === 'awaiting_approval' || (seat.currentSessionId && this.deps.sessions.isTurnActive(seat.currentSessionId))) continue;
      if (store.seatExt(seat.taskId, seat.id).frozenReason) { this.markQueued(seat, '等待工作树写入解锁'); continue; }
      const isLead = seat.role === 'lead';
      if (isLead && (leadByBackend.get(seat.model.backend) ?? 0) >= this.maxPerBackend) { this.markQueued(seat, '等待同引擎的主控槽位'); continue; }
      if (!isLead && (memberByBackend.get(seat.model.backend) ?? 0) >= this.maxPerBackend) { this.markQueued(seat, '等待同引擎的成员槽位'); continue; }
      if (!isLead && memberTotal >= this.maxGlobal) { this.markQueued(seat, '等待全局成员槽位'); continue; }

      let seqs = pending.map((d) => d.seq);
      if (queue.length && !this.hasPendingQueuedDelivery(seat.taskId, seat.id)) {
        for (const item of queue) if (this.deliverQueued(item, { deliveryMode: 'queued', queuedAt: item.createdAt })) break;
        seqs = store.deliveriesFor(seat.taskId, seat.id, ['pending']).map((d) => d.seq);
      }
      if (!seqs.length) continue;

      if (isLead) leadByBackend.set(seat.model.backend, (leadByBackend.get(seat.model.backend) ?? 0) + 1);
      else { memberTotal++; memberByBackend.set(seat.model.backend, (memberByBackend.get(seat.model.backend) ?? 0) + 1); }
      const turnState = this.deps.turns.begin(seat, seqs);
      store.setDeliveryState(seat.taskId, seat.id, seqs, 'delivered', this.ctx.now());
      store.updateSeat(seat.taskId, seat.id, { runtime: 'running', statusReason: null });
      this.ctx.emit('seat/updated', { seat: store.getSeat(seat.taskId, seat.id)! });
      void this.deps.sessions.executeTurn(seat, turnState);
    }

    const candidates = new Set(runnable.map((x) => x.seat.id)), reconciled = new Set<TaskId>();
    for (const seat of activeSeats) {
      if (seat.runtime !== 'queued' || candidates.has(seat.id) || this.deps.turns.has(seat.id)) continue;
      if (store.getSeat(seat.taskId, seat.id)?.runtime !== 'queued') continue;
      store.updateSeat(seat.taskId, seat.id, { runtime: 'idle', statusReason: null });
      this.ctx.emit('seat/updated', { seat: store.getSeat(seat.taskId, seat.id)! });
      reconciled.add(seat.taskId);
    }
    if (reconciled.size) queueMicrotask(() => { if (!this.ctx.isClosed()) for (const t of reconciled) this.checkStall(t); });
  }

  private markQueued(seat: Seat, statusReason: string): void {
    if (seat.runtime === 'queued' && seat.statusReason === statusReason) return;
    this.ctx.store.updateSeat(seat.taskId, seat.id, { runtime: 'queued', statusReason });
    this.ctx.emit('seat/updated', { seat: this.ctx.store.getSeat(seat.taskId, seat.id)! });
  }

  private markSteerFallback(taskId: TaskId, seatId: SeatId, seqs: number[]): void {
    const { store } = this.ctx;
    let marked = 0;
    for (const ev of store.eventsBySeqs(taskId, seqs)) {
      const p = ev.payload as UserMessagePayload | null;
      if (ev.kind !== 'user_message' || p?.deliveryMode !== 'steer' || p.steerFallback) continue;
      store.updateEventPayload(taskId, ev.seq, { ...p, steerFallback: true });
      marked++;
    }
    if (marked) this.ctx.emit('kernel/notice', { level: 'info', message: `@${store.getSeat(taskId, seatId)?.handle ?? seatId} 未能即时接收插话，已改为在其下一回合开始时投递。`, taskId });
  }
}

const EXPERIENCE_HINT_REDACTED = '[经验整理清单受岗位作用域保护，已隐藏]';

function redactExperienceHintOutput(output: unknown): unknown {
  if (typeof output === 'string') {
    try {
      const parsed = JSON.parse(output) as unknown;
      const redacted = redactExperienceHintValue(parsed);
      if (redacted !== parsed) return JSON.stringify(redacted);
      return output;
    } catch {
      return /experienceHint|closingChecklist|轻量园丁整理|统一收尾清单|\[exp_/.test(output) ? EXPERIENCE_HINT_REDACTED : output;
    }
  }
  return redactExperienceHintValue(output);
}

function redactExperienceHintValue(val: unknown): unknown {
  if (typeof val === 'string') return redactExperienceHintOutput(val);
  if (Array.isArray(val)) {
    let changed = false;
    const next = val.map((item) => {
      const r = redactExperienceHintValue(item);
      if (r !== item) changed = true;
      return r;
    });
    return changed ? next : val;
  }
  if (!val || typeof val !== 'object') return val;
  const obj = val as Record<string, unknown>;
  if (obj.kind === 'tool' && typeof obj.name === 'string' && obj.name.toLowerCase().includes('experience_')) {
    return { ...obj, title: obj.name, input: undefined, output: '[经验详情受岗位作用域保护，已隐藏]' };
  }
  let changed = false;
  const next: Record<string, unknown> = { ...obj };
  for (const [k, v] of Object.entries(obj)) {
    if ((k === 'experienceHint' || k === 'closingChecklist') && v !== undefined) {
      next[k] = EXPERIENCE_HINT_REDACTED;
      changed = true;
      continue;
    }
    const r = redactExperienceHintValue(v);
    if (r !== v) {
      next[k] = r;
      changed = true;
    }
  }
  return changed ? next : val;
}
