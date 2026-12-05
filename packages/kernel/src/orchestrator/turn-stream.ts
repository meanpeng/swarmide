import type { ActiveTurnSnapshot, AgentMessagePayload, BoardEvent, EngineSessionId, NormEvent, Seat, SeatId, TaskId, TurnStep } from '@swarmide/shared';
import { newId } from '../util/ids';
import { type ActiveTurnState, fromSnapshotOf, type OrchestratorContext, TERMINAL_TOOL_STATUS } from './context';

const MAX_TOOL_OUTPUT = 8000;
type ToolStep = Extract<TurnStep, { kind: 'tool' }>;

const clip = (s: string | undefined) =>
  s === undefined || s.length <= MAX_TOOL_OUTPUT ? s : `${s.slice(0, MAX_TOOL_OUTPUT)}\n…（已截断，共 ${s.length} 字符）`;

const cleanSteps = (steps: TurnStep[]): TurnStep[] =>
  steps.map((s) => (s.kind === 'text' || s.kind === 'thought' ? { ...s, text: s.text.trim() } : s))
    .filter((s) => (s.kind === 'text' || s.kind === 'thought' ? s.text.length > 0 : true));

const textOf = (steps: TurnStep[]): string[] =>
  steps.filter((s): s is Extract<TurnStep, { kind: 'text' }> => s.kind === 'text').map((s) => s.text);

export class TurnStream {
  private readonly activeTurns = new Map<SeatId, ActiveTurnState>();
  constructor(private readonly ctx: OrchestratorContext) {}

  get(seatId: SeatId) { return this.activeTurns.get(seatId); }
  has(seatId: SeatId) { return this.activeTurns.has(seatId); }
  allActive() { return this.activeTurns.values(); }
  isCurrent(seatId: SeatId, turn: ActiveTurnState) { return this.activeTurns.get(seatId) === turn; }
  delete(seatId: SeatId) { return this.activeTurns.delete(seatId); }
  clear() { this.activeTurns.clear(); }

  begin(seat: Seat, deliveredSeqs: number[]): ActiveTurnState {
    const now = this.ctx.now();
    const state: ActiveTurnState = {
      kernelTurnId: newId('kt'), taskId: seat.taskId, seatId: seat.id, role: seat.role,
      sessionId: seat.currentSessionId ?? ('' as EngineSessionId), backend: seat.model.backend,
      deliveredSeqs, textChunks: [], steps: [], turnId: null, segmentSeqs: [],
      deferredSeqs: new Set(), lastError: null, startedAt: now, updatedAt: now,
    };
    this.activeTurns.set(seat.id, state);
    return state;
  }

  take(seatId: SeatId): ActiveTurnState | undefined {
    const t = this.activeTurns.get(seatId);
    if (t) this.activeTurns.delete(seatId);
    return t;
  }

  cancelIfCurrent(seatId: SeatId, turn: ActiveTurnState): boolean {
    if (this.activeTurns.get(seatId) !== turn) return false;
    this.activeTurns.delete(seatId);
    return true;
  }

  cancelPendingStartupTurns(taskId: TaskId): ActiveTurnState[] {
    const out: ActiveTurnState[] = [];
    for (const [sid, t] of [...this.activeTurns]) {
      if (t.taskId === taskId && !t.sessionId) { this.activeTurns.delete(sid); out.push(t); }
    }
    return out;
  }

  releaseForSession(seatId: SeatId, sessionId: EngineSessionId): ActiveTurnState | null {
    const a = this.activeTurns.get(seatId);
    if (!a || (a.sessionId !== sessionId && a.sessionId !== ('' as EngineSessionId))) return null;
    this.activeTurns.delete(seatId);
    return a;
  }

  activeSessionIdsOfTask(taskId: TaskId): EngineSessionId[] {
    return [...this.activeTurns.values()].filter((t) => t.taskId === taskId && t.sessionId).map((t) => t.sessionId);
  }

  snapshots(taskId: TaskId): ActiveTurnSnapshot[] {
    return [...this.activeTurns.values()]
      .filter((t) => t.taskId === taskId)
      .map((t) => ({
        taskId: t.taskId, seatId: t.seatId, backend: t.backend, sessionId: t.sessionId || null, turnId: t.turnId,
        deliveredSeqs: [...t.deliveredSeqs] as ActiveTurnSnapshot['deliveredSeqs'],
        segmentSeqs: [...t.segmentSeqs], steps: structuredClone(t.steps), startedAt: t.startedAt, updatedAt: t.updatedAt,
      }))
      .sort((a, b) => a.startedAt - b.startedAt);
  }

  applyEvent(seatId: SeatId, ev: NormEvent): void {
    const turn = this.activeTurns.get(seatId);
    if (!turn || turn.sessionId !== ev.sessionId) return;
    turn.updatedAt = this.ctx.now();
    this.apply(turn, ev);
  }

  apply(turn: ActiveTurnState | undefined, ev: NormEvent): void {
    if (!turn || turn.sessionId !== ev.sessionId) return;
    const appendText = (kind: 'thought' | 'text', text: string) => {
      const last = turn.steps.at(-1);
      if (last?.kind === kind) { last.text += text; last.endedAt = ev.at; }
      else turn.steps.push({ kind, text, startedAt: ev.at, endedAt: ev.at });
    };
    switch (ev.type) {
      case 'thought_delta': if (ev.text) appendText('thought', ev.text); break;
      case 'text_delta': turn.textChunks.push(ev.text); appendText('text', ev.text); break;
      case 'message': if (!turn.textChunks.length && ev.text) { turn.textChunks.push(ev.text); turn.steps.push({ kind: 'text', text: ev.text, startedAt: ev.at, endedAt: ev.at }); } break;
      case 'tool_call': {
        const ex = turn.steps.find((s): s is ToolStep => s.kind === 'tool' && s.toolCallId === ev.toolCallId);
        if (ex) {
          ex.title = ev.title || ex.title; ex.status = ev.status;
          if (ev.input !== undefined) ex.input = ev.input;
          if (TERMINAL_TOOL_STATUS.has(ev.status) && ex.endedAt === undefined) ex.endedAt = ev.at;
        } else {
          turn.steps.push({ kind: 'tool', toolCallId: ev.toolCallId, name: ev.name, toolKind: ev.kind, title: ev.title, status: ev.status, input: ev.input, startedAt: ev.at, ...(TERMINAL_TOOL_STATUS.has(ev.status) ? { endedAt: ev.at } : {}) });
        }
        break;
      }
      case 'tool_update': {
        const ex = turn.steps.find((s): s is ToolStep => s.kind === 'tool' && s.toolCallId === ev.toolCallId);
        if (ex) {
          ex.status = ev.status;
          if (ev.output !== undefined) ex.output = clip(ev.output);
          else if (ev.outputDelta) ex.output = clip(`${ex.output ?? ''}${ev.outputDelta}`);
          if (ev.error !== undefined) ex.error = ev.error;
          if (TERMINAL_TOOL_STATUS.has(ev.status) && ex.endedAt === undefined) ex.endedAt = ev.at;
        } else {
          turn.steps.push({ kind: 'tool', toolCallId: ev.toolCallId, name: ev.toolCallId, toolKind: 'other', title: ev.toolCallId, status: ev.status, output: clip(ev.output ?? ev.outputDelta), error: ev.error, startedAt: ev.at, ...(TERMINAL_TOOL_STATUS.has(ev.status) ? { endedAt: ev.at } : {}) });
        }
        break;
      }
      case 'error': turn.lastError = ev.message; break;
    }
  }

  flushSegment(taskId: TaskId, seatId: SeatId): void {
    const turn = this.activeTurns.get(seatId);
    if (!turn || turn.taskId !== taskId || !turn.steps.length || this.ctx.isSeatInOpenBrainstorm(taskId, seatId)) return;
    const isOpen = (s: TurnStep) => s.kind === 'tool' && !TERMINAL_TOOL_STATUS.has(s.status);
    const steps = cleanSteps(turn.steps.filter((s) => !isOpen(s)));
    if (!steps.length) return;
    const seat = this.ctx.store.getSeat(taskId, seatId);
    if (!seat) return;
    turn.steps = turn.steps.filter(isOpen);
    turn.textChunks = [];
    const ev = this.ctx.store.appendEvent({
      taskId, kind: 'agent_message', from: { kind: 'seat', seatId }, fromSnapshot: fromSnapshotOf(seat),
      body: textOf(steps).join('\n\n'), payload: { steps, segment: true } satisfies AgentMessagePayload,
      turnId: turn.turnId, createdAt: this.ctx.now(),
    });
    turn.segmentSeqs.push(ev.seq);
    this.ctx.emit('board/appended', { event: ev });
  }

  appendFinal(turn: ActiveTurnState, seat: Seat, ev: Extract<NormEvent, { type: 'turn_end' }>): BoardEvent | null {
    const steps = cleanSteps(turn.steps);
    const texts = textOf(steps);
    const assembled = texts.length ? texts.join('\n\n') : turn.textChunks.join('').trim();
    const checkpoint = turn.checkpoint?.before || turn.checkpoint?.after ? turn.checkpoint : undefined;
    if ((!assembled && !steps.length && !checkpoint) || this.ctx.isSeatInOpenBrainstorm(seat.taskId, seat.id)) return null;
    const durationMs = typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs) ? ev.durationMs : Number.isFinite(turn.startedAt) ? Math.max(0, ev.at - turn.startedAt) : null;
    const msgEv = this.ctx.store.appendEvent({
      taskId: seat.taskId, kind: 'agent_message', from: { kind: 'seat', seatId: seat.id }, fromSnapshot: fromSnapshotOf(seat),
      body: assembled,
      payload: { ...(steps.length ? { steps } : {}), ...(checkpoint ? { checkpoint } : {}), turnEnd: { stopReason: ev.stopReason, durationMs } } satisfies AgentMessagePayload,
      turnId: ev.turnId, createdAt: ev.at,
    });
    this.ctx.emit('board/appended', { event: msgEv });
    return msgEv;
  }
}
