import type {
  ActiveTurnSnapshot,
  BoardRecord,
  BoardSeq,
  EngineSessionId,
  EpochMs,
  NormEvent,
  Seat,
  SeatId,
  TaskId,
  TurnId,
  TurnStep,
} from '@swarmide/shared';
import { finalizeToolSteps } from '@swarmide/shared';
import { payloadBudgetViolation } from '../../util/placement';
import { newId } from '../../util/ids';
import type { StoredTurnMessage } from '../../util/turn-message';
import { toolTurnScope } from '../../util/turn-scope';
import { type ActiveTurnState, fromSnapshotOf, type OrchestratorContext, TERMINAL_TOOL_STATUS } from '../context';
import { sanitizeStepsForStorage } from './step-payload';
import { applyTurnItemEvent, closeOpenItems, closeOpenProse } from './turn-items';

const MAX_ENDED_TURNS_PER_SESSION = 32;
const SILENT_LEAD_MARKER_RE = /^\s*\[SILENT\]\s*$/;

export function isSilentLeadFinalText(text: string): boolean {
  return SILENT_LEAD_MARKER_RE.test(text);
}

/** Strips standalone `[SILENT]` marker lines from lead prose while keeping inline prose (e.g. `已完成 [SILENT]`). */
function stripSilentLeadLines(text: string): string {
  const kept = text.split(/\r?\n/).filter((line) => !SILENT_LEAD_MARKER_RE.test(line));
  return kept.join('\n').trim();
}

function stripSilentLeadSteps(steps: TurnStep[]): { steps: TurnStep[]; stripped: boolean; strippedItemIds: string[] } {
  const out: TurnStep[] = [];
  const strippedItemIds: string[] = [];
  let stripped = false;
  for (const s of steps) {
    if (s.kind !== 'text') {
      out.push(s);
      continue;
    }
    const cleaned = stripSilentLeadLines(s.text);
    if (cleaned !== s.text.trim()) stripped = true;
    if (!cleaned) {
      if (s.itemId) strippedItemIds.push(s.itemId);
      continue;
    }
    out.push(cleaned === s.text ? s : { ...s, text: cleaned });
  }
  return { steps: out, stripped, strippedItemIds };
}

const cleanSteps = (steps: TurnStep[]): TurnStep[] =>
  steps
    .map((s) => (s.kind === 'text' || s.kind === 'thought' ? { ...s, text: s.text.trim() } : s))
    .filter((s) => (s.kind === 'text' || s.kind === 'thought' ? s.text.length > 0 : true));

const textOf = (steps: TurnStep[]): string[] =>
  steps.filter((s): s is Extract<TurnStep, { kind: 'text' }> => s.kind === 'text').map((s) => s.text);

const triggerOf = (turn: ActiveTurnState): Pick<StoredTurnMessage, 'triggerSeqs'> =>
  turn.triggerSeqs.length ? { triggerSeqs: turn.triggerSeqs.map((s) => s as BoardSeq) } : {};

export class TurnStream {
  private readonly activeTurns = new Map<SeatId, ActiveTurnState>();
  /** Recently finished/cancelled native turnIds per session to reject late orphan events on reused sessions. */
  private readonly endedTurnsBySession = new Map<EngineSessionId, Set<TurnId>>();
  /** Open active-work span per running turn (seat_turn_spans); closed on every exit path below. */
  private readonly spans = new WeakMap<ActiveTurnState, string>();
  constructor(private readonly ctx: OrchestratorContext) {}

  get(seatId: SeatId) {
    return this.activeTurns.get(seatId);
  }
  has(seatId: SeatId) {
    return this.activeTurns.has(seatId);
  }
  /** Active turn's pinned model, segment and live span ID for this process (never matches orphan DB spans from a crashed process). */
  activeTurnIdentity(seatId: SeatId): { segmentId: string | null; model: ActiveTurnState['model']; spanId: string | null } | null {
    const t = this.activeTurns.get(seatId);
    if (!t) return null;
    return { segmentId: t.segmentId, model: t.model, spanId: this.spans.get(t) ?? null };
  }
  allActive() {
    return this.activeTurns.values();
  }
  isCurrent(seatId: SeatId, turn: ActiveTurnState) {
    return this.activeTurns.get(seatId) === turn;
  }

  /** Runs `fn` inside the seat's current turn scope (if it has one in this task), so events written for that seat carry the turn id. */
  runInTurnScope<T>(taskId: TaskId, seatId: SeatId, fn: () => T): T {
    const turn = this.activeTurns.get(seatId);
    if (!turn || turn.taskId !== taskId) return fn();
    return toolTurnScope.run(
      {
        taskId,
        seatId,
        currentTurnId: () => (this.isCurrent(seatId, turn) ? turn.turnId : null),
        currentKernelTurnId: () => (this.isCurrent(seatId, turn) ? turn.kernelTurnId : null),
        segmentId: turn.segmentId,
        model: turn.model,
      },
      fn,
    );
  }

  markTurnEnded(sessionId: EngineSessionId, turnId: TurnId | null): void {
    if (!sessionId || !turnId) return;
    let set = this.endedTurnsBySession.get(sessionId);
    if (!set) {
      set = new Set();
      this.endedTurnsBySession.set(sessionId, set);
    }
    set.add(turnId);
    if (set.size > MAX_ENDED_TURNS_PER_SESSION) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  }

  isEndedTurn(sessionId: EngineSessionId, turnId: TurnId): boolean {
    return this.endedTurnsBySession.get(sessionId)?.has(turnId) ?? false;
  }

  forgetSession(sessionId: EngineSessionId): void {
    this.endedTurnsBySession.delete(sessionId);
  }

  matchesTurnIdentity(turn: ActiveTurnState, ev: Pick<NormEvent, 'sessionId' | 'turnId'>): boolean {
    if (turn.sessionId !== ev.sessionId || turn.launchState === 'preparing') return false;
    if (turn.turnId !== null && ev.turnId !== null && turn.turnId !== ev.turnId) return false;
    return true;
  }

  matchesTurn(turn: ActiveTurnState, ev: Pick<NormEvent, 'sessionId' | 'turnId'>): boolean {
    if (turn.itemsClosed) return false;
    if (!this.matchesTurnIdentity(turn, ev)) return false;
    if (ev.turnId !== null && this.isEndedTurn(ev.sessionId, ev.turnId)) return false;
    return true;
  }

  matchesActiveTurn(seatId: SeatId, ev: Pick<NormEvent, 'sessionId' | 'turnId'>): boolean {
    const turn = this.activeTurns.get(seatId);
    return turn !== undefined && this.matchesTurn(turn, ev);
  }

  isStaleTurnEvent(seatId: SeatId, ev: Pick<NormEvent, 'sessionId' | 'turnId'>): boolean {
    const turn = this.activeTurns.get(seatId);
    if (turn) return !this.matchesTurn(turn, ev);
    return ev.turnId !== null && this.isEndedTurn(ev.sessionId, ev.turnId);
  }

  bindTurnId(seatId: SeatId, sessionId: EngineSessionId, turnId: TurnId | null): void {
    if (!turnId) return;
    const turn = this.activeTurns.get(seatId);
    if (!turn || turn.sessionId !== sessionId || turn.launchState === 'preparing') return;
    if (turn.turnId === null && !this.isEndedTurn(sessionId, turnId)) turn.turnId = turnId;
  }

  delete(seatId: SeatId) {
    const t = this.activeTurns.get(seatId);
    if (t) {
      closeOpenItems(this.ctx, t, this.ctx.now());
      this.markTurnEnded(t.sessionId, t.turnId);
      this.closeSpan(t);
    }
    return this.activeTurns.delete(seatId);
  }
  clear() {
    const now = this.ctx.now();
    for (const t of this.activeTurns.values()) {
      closeOpenItems(this.ctx, t, now);
      this.closeSpan(t);
    }
    this.activeTurns.clear();
    this.endedTurnsBySession.clear();
  }

  private openSpan(turn: ActiveTurnState): void {
    try {
      const id = newId('span');
      this.ctx.store.execution.openTurnSpan(id, turn.taskId, turn.seatId, turn.segmentId, turn.startedAt);
      this.spans.set(turn, id);
    } catch {
      /* metrics are best-effort and must never break a turn */
    }
  }

  private closeSpan(turn: ActiveTurnState | undefined): void {
    const id = turn ? this.spans.get(turn) : undefined;
    if (!turn || !id) return;
    this.spans.delete(turn);
    try {
      this.ctx.store.execution.closeTurnSpan(id, Math.max(turn.startedAt, this.ctx.now()));
    } catch {
      /* best-effort */
    }
  }

  begin(seat: Seat, deliveredSeqs: number[]): ActiveTurnState {
    const now = this.ctx.now();
    let segmentId: string | null = null;
    try {
      segmentId = this.ctx.store.execution.openSegment(seat.taskId, seat.id)?.id ?? null;
    } catch {
      /* best-effort */
    }
    const state: ActiveTurnState = {
      kernelTurnId: newId('kt'),
      taskId: seat.taskId,
      seatId: seat.id,
      role: seat.role,
      sessionId: seat.currentSessionId ?? ('' as EngineSessionId),
      backend: seat.model.backend,
      segmentId,
      model: { ...seat.model },
      deliveredSeqs,
      triggerSeqs: [...deliveredSeqs],
      textChunks: [],
      steps: [],
      turnId: null,
      itemSeq: 0,
      itemRevs: new Map(),
      openProseItemId: null,
      toolItemIds: new Map(),
      openToolItemIds: new Set(),
      streamedMessageIds: new Set(),
      streamedNullMessageText: false,
      itemsClosed: false,
      deferredSeqs: new Set(),
      lastError: null,
      startedAt: now,
      updatedAt: now,
      launchState: 'preparing',
    };
    const prev = this.activeTurns.get(seat.id);
    if (prev) {
      closeOpenItems(this.ctx, prev, now);
      this.markTurnEnded(prev.sessionId, prev.turnId);
      this.closeSpan(prev);
    }
    this.activeTurns.set(seat.id, state);
    this.openSpan(state);
    return state;
  }

  /** Opens the kernel turn for one the engine started by itself; no board message triggered it. */
  adopt(seat: Seat, sessionId: EngineSessionId, turnId: TurnId): ActiveTurnState {
    return Object.assign(this.begin(seat, []), { sessionId, turnId, launchState: 'sent' as const });
  }

  take(seatId: SeatId, opts: { closeSpan?: boolean } = {}): ActiveTurnState | undefined {
    const t = this.activeTurns.get(seatId);
    if (t) {
      closeOpenItems(this.ctx, t, this.ctx.now());
      this.markTurnEnded(t.sessionId, t.turnId);
      if (opts.closeSpan !== false) this.closeSpan(t);
      this.activeTurns.delete(seatId);
    }
    return t;
  }

  closeDetachedSpan(turn: ActiveTurnState): void {
    this.closeSpan(turn);
  }

  cancelIfCurrent(seatId: SeatId, turn: ActiveTurnState): boolean {
    if (this.activeTurns.get(seatId) !== turn) return false;
    closeOpenItems(this.ctx, turn, this.ctx.now());
    this.markTurnEnded(turn.sessionId, turn.turnId);
    this.closeSpan(turn);
    this.activeTurns.delete(seatId);
    return true;
  }

  /**
   * 取消尚未确认启动的回合：绑定会话前、等待检查点、或 send 已发出但尚未返回。
   * 调用方按 `launchState` 决定投递回收方式（sending 的消息模型可能已收到，不可重投）。
   */
  cancelPendingStartupTurns(taskId: TaskId): ActiveTurnState[] {
    const out: ActiveTurnState[] = [];
    const now = this.ctx.now();
    for (const [sid, t] of [...this.activeTurns]) {
      if (t.taskId === taskId && t.launchState !== 'sent') {
        t.cancelled = true;
        closeOpenItems(this.ctx, t, now);
        this.markTurnEnded(t.sessionId, t.turnId);
        this.closeSpan(t);
        this.activeTurns.delete(sid);
        out.push(t);
      }
    }
    return out;
  }

  releaseForSession(seatId: SeatId, sessionId: EngineSessionId): ActiveTurnState | null {
    const a = this.activeTurns.get(seatId);
    if (!a || (a.sessionId !== sessionId && a.sessionId !== ('' as EngineSessionId))) return null;
    closeOpenItems(this.ctx, a, this.ctx.now());
    this.markTurnEnded(a.sessionId, a.turnId);
    this.closeSpan(a);
    this.activeTurns.delete(seatId);
    return a;
  }

  closeOpenItemsForSession(seatId: SeatId, sessionId: EngineSessionId, at: EpochMs, turnId: TurnId | null = null): void {
    const turn = this.activeTurns.get(seatId);
    if (!turn || turn.sessionId !== sessionId) return;
    if (turnId !== null && !this.matchesTurn(turn, { sessionId, turnId })) return;
    closeOpenItems(this.ctx, turn, at, turn.turnId ?? turnId);
  }

  activeSessionIdsOfTask(taskId: TaskId): EngineSessionId[] {
    return [...this.activeTurns.values()].filter((t) => t.taskId === taskId && t.sessionId).map((t) => t.sessionId);
  }

  snapshots(taskId: TaskId): ActiveTurnSnapshot[] {
    return [...this.activeTurns.values()]
      .filter((t) => t.taskId === taskId)
      .map((t) => ({
        kernelTurnId: t.kernelTurnId,
        taskId: t.taskId,
        seatId: t.seatId,
        backend: t.backend,
        sessionId: t.sessionId || null,
        turnId: t.turnId,
        deliveredSeqs: [...t.deliveredSeqs] as ActiveTurnSnapshot['deliveredSeqs'],
        steps: structuredClone(t.steps),
        startedAt: t.startedAt,
        updatedAt: t.updatedAt,
      }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  applyEvent(seatId: SeatId, ev: NormEvent): void {
    const turn = this.activeTurns.get(seatId);
    if (!turn || !this.matchesTurn(turn, ev)) return;
    turn.updatedAt = this.ctx.now();
    this.apply(turn, ev);
  }

  apply(turn: ActiveTurnState | undefined, ev: NormEvent): void {
    if (!turn || !this.matchesTurn(turn, ev)) return;
    applyTurnItemEvent(this.ctx, turn, ev);
  }

  private persistTurnMessages(
    turn: ActiveTurnState,
    seat: Seat,
    raw: TurnStep[],
    at: number,
    final?: Pick<StoredTurnMessage, 'checkpoint' | 'turnEnd'>,
    turnId = turn.turnId,
    extraFlushedItemIds: string[] = [],
  ): BoardRecord[] {
    const steps = sanitizeStepsForStorage(cleanSteps(raw));
    const flushedItemIds = [...new Set([...raw.map((s) => s.itemId).filter((id): id is string => Boolean(id)), ...extraFlushedItemIds])];
    const payload: StoredTurnMessage = {
      ...(steps.length ? { steps } : {}),
      ...(flushedItemIds.length ? { flushedItemIds } : {}),
      ...triggerOf(turn),
      ...(final ?? { segment: true }),
    };
    if (raw.length > 1 && payloadBudgetViolation('agent_message', payload)) {
      const midpoint = Math.ceil(raw.length / 2);
      return [
        ...this.persistTurnMessages(turn, seat, raw.slice(0, midpoint), at, undefined, turnId, extraFlushedItemIds),
        ...this.persistTurnMessages(turn, seat, raw.slice(midpoint), at, final, turnId),
      ];
    }
    const texts = textOf(steps);
    const body = texts.length
      ? texts.join('\n\n')
      : final && !turn.steps.some((step) => step.kind === 'text' && step.text.trim())
        ? turn.textChunks.join('').trim()
        : '';
    return [
      this.ctx.store.board.appendEvent({
        taskId: seat.taskId,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: seat.id },
        fromSnapshot: fromSnapshotOf(seat, turn),
        body,
        payload,
        turnId,
        kernelTurnId: turn.kernelTurnId,
        createdAt: at,
      }),
    ];
  }

  flushSegment(taskId: TaskId, seatId: SeatId): void {
    const turn = this.activeTurns.get(seatId);
    if (!turn || turn.taskId !== taskId || turn.itemsClosed || !turn.steps.length) return;
    const isOpen = (s: TurnStep) => s.kind === 'tool' && !TERMINAL_TOOL_STATUS.has(s.status);
    const flushable = turn.steps.filter((s) => !isOpen(s));
    if (!cleanSteps(flushable).length) return;
    const seat = this.ctx.store.tasks.getSeat(taskId, seatId);
    if (!seat) return;
    const now = this.ctx.now();
    closeOpenProse(this.ctx, turn, now);
    const leadFiltered =
      seat.role === 'lead' ? stripSilentLeadSteps(flushable) : { steps: flushable, stripped: false, strippedItemIds: [] };
    if (!cleanSteps(leadFiltered.steps).length) {
      turn.steps = turn.steps.filter(isOpen);
      turn.textChunks = [];
      return;
    }
    const events = this.ctx.store.tx(() =>
      this.persistTurnMessages(turn, seat, leadFiltered.steps, now, undefined, turn.turnId, leadFiltered.strippedItemIds),
    );
    turn.steps = turn.steps.filter(isOpen);
    turn.textChunks = [];
    for (const event of events) this.ctx.emit('board/appended', { event });
  }

  appendFinalRecords(turn: ActiveTurnState, seat: Seat, ev: Extract<NormEvent, { type: 'turn_end' }>): BoardRecord[] {
    const checkpoint = turn.checkpoint?.before || turn.checkpoint?.after ? turn.checkpoint : undefined;
    const steps = finalizeToolSteps(cleanSteps(turn.steps));
    const texts = textOf(steps);
    const finalText = texts.length ? texts.join('\n\n') : turn.textChunks.join('').trim();
    const isNormalLeadEnd = seat.role === 'lead' && ev.stopReason === 'end_turn';
    const leadFiltered = isNormalLeadEnd ? stripSilentLeadSteps(steps) : { steps, stripped: false, strippedItemIds: [] };
    const silentLead = isNormalLeadEnd && isSilentLeadFinalText(finalText);
    const strippedSilent = leadFiltered.stripped || silentLead;
    const hasPriorTurnEvents = strippedSilent && this.ctx.store.board.eventsOfKernelTurn(turn.taskId, turn.kernelTurnId).length > 0;
    if (strippedSilent) turn.textChunks = [];
    if (!turn.textChunks.join('').trim() && !leadFiltered.steps.length && !checkpoint && !hasPriorTurnEvents) return [];
    const durationMs =
      typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs)
        ? ev.durationMs
        : Number.isFinite(turn.startedAt)
          ? Math.max(0, ev.at - turn.startedAt)
          : null;
    return this.persistTurnMessages(
      turn,
      seat,
      leadFiltered.steps,
      ev.at,
      {
        ...(checkpoint ? { checkpoint } : {}),
        turnEnd: { stopReason: ev.stopReason, durationMs },
      },
      ev.turnId,
      leadFiltered.strippedItemIds,
    );
  }
}
