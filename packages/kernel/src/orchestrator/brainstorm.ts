import type { BoardEvent, BoardSeq, EngineSessionId, Seat, SeatId, TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { fromSnapshotOf, type OrchestratorContext } from './context';
import type { TurnStream } from './turn-stream';

interface BrainstormDraftBlob { draft: string; title?: string; pros?: string[]; tradeoffs?: string[]; }

export class BlindBrainstorm {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly turns: TurnStream,
    private readonly deps: {
      resolveSeat(taskId: TaskId, handleOrId: string): Seat;
      hasLiveSession(sessionId: EngineSessionId): boolean;
      dropSession(seat: Seat): Promise<void>;
      /** Runs inside the reveal transaction; may append a lead-delivered event so it lands in the same mailbox batch. */
      onRevealed?(taskId: TaskId): BoardEvent | null;
    },
  ) {}

  isDrafting(taskId: TaskId, seatId: SeatId): boolean {
    const bs = this.ctx.store.openBrainstorm(taskId);
    return !!bs && this.ctx.store.brainstormEntries(bs.id).some((e) => e.seatId === seatId && e.submittedAt === null);
  }

  async start(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>): Promise<{ brainstormId: string; participants: string[] }> {
    const { ctx } = this, { store } = ctx;
    const topic = String(args.topic ?? '').trim();
    if (!topic) throw new KernelError('bad_request', 'topic is required');
    if (store.openBrainstorm(taskId)) throw new KernelError('conflict', 'an open brainstorm is already running in this task');
    const rawParticipants = Array.isArray(args.participants) ? args.participants.map(String) : [];
    const seats = [...new Map(rawParticipants.map((h) => this.deps.resolveSeat(taskId, h)).map((s) => [s.id, s] as const)).values()];
    if (seats.length === 0) throw new KernelError('bad_request', 'at least one active participant is required');
    for (const s of seats) if (s.permission !== 'read_only' && s.currentSessionId && this.deps.hasLiveSession(s.currentSessionId)) await this.deps.dropSession(s);
    const now = ctx.now(), brainstormId = newId('bs');
    this.turns.flushSegment(taskId, leadSeat.id);
    const ev = store.tx(() => {
      store.insertBrainstorm({ id: brainstormId, taskId, topic, state: 'open', createdAt: now }, seats.map((s) => s.id));
      const e = store.appendEvent({
        taskId, kind: 'gate', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
        body: `[只读盲写头脑风暴] ${topic}（参与者：${seats.map((s) => `@${s.handle}`).join('、')}）`,
        payload: {
          type: 'brainstorm', status: 'collecting', topic,
          proposals: seats.map((s) => ({ id: `${brainstormId}_${s.id}`, seatId: s.id, handle: s.handle, backend: s.model.backend, modelId: s.model.modelId, title: `${s.handle} 方案`, summary: '盲写起草中…', pros: [], tradeoffs: [], status: 'drafting' })),
        },
        createdAt: now,
      });
      for (const s of seats) store.insertDelivery(taskId, e.seq, s.id, 'direct');
      store.updateTaskExt(taskId, { stallStage: 0 });
      return store.getEvent(taskId, e.seq)!;
    });
    ctx.emit('board/appended', { event: ev });
    ctx.drainQueue();
    return { brainstormId, participants: seats.map((s) => s.handle) };
  }

  async submit(taskId: TaskId, participant: Seat, args: Record<string, unknown>): Promise<{ brainstormId: string; status: 'recorded' | 'revealed'; remaining: number }> {
    const { ctx } = this, { store } = ctx;
    const bs = store.openBrainstorm(taskId);
    if (!bs) throw new KernelError('not_found', 'no open brainstorm in this task');
    const draft = String(args.draft ?? '').trim();
    if (!draft) throw new KernelError('bad_request', 'draft is required');
    const blob: BrainstormDraftBlob = {
      draft,
      title: typeof args.title === 'string' ? args.title.trim() : undefined,
      pros: Array.isArray(args.pros) ? args.pros.map(String) : undefined,
      tradeoffs: Array.isArray(args.tradeoffs) ? args.tradeoffs.map(String) : undefined,
    };
    const now = ctx.now();
    if (!store.submitBrainstorm(bs.id, participant.id, JSON.stringify(blob), now)) throw new KernelError('conflict', 'participant is not in this brainstorm or has already submitted');
    const entries = store.brainstormEntries(bs.id);
    const remaining = entries.filter((e) => e.submittedAt === null).length;
    if (remaining > 0) return { brainstormId: bs.id, status: 'recorded', remaining };
    const task = store.getTask(taskId)!;
    const proposals = entries.map((e) => {
      const s = store.getSeat(taskId, e.seatId)!;
      let parsed: BrainstormDraftBlob = { draft: e.draft ?? '' };
      try { parsed = JSON.parse(e.draft ?? '{}') as BrainstormDraftBlob; } catch { /* raw text */ }
      return { id: `${bs.id}_${s.id}`, seatId: s.id, handle: s.handle, backend: s.model.backend, modelId: s.model.modelId, title: parsed.title || `${s.handle} 方案`, summary: parsed.draft, pros: parsed.pros ?? [], tradeoffs: parsed.tradeoffs ?? [], status: 'submitted' as const };
    });
    let closingEv: BoardEvent | null = null;
    const revealEv = store.tx(() => {
      store.setBrainstormState(bs.id, 'revealed', now);
      const e = store.appendEvent({
        taskId, kind: 'gate', from: { kind: 'kernel' },
        body: `[头脑风暴已揭晓] ${bs.topic}（共 ${proposals.length} 份独立方案）`,
        payload: { type: 'brainstorm', status: 'ready', topic: bs.topic, proposals },
        createdAt: now,
      });
      store.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
      closingEv = this.deps.onRevealed?.(taskId) ?? null;
      return store.getEvent(taskId, e.seq)!;
    });
    ctx.emit('board/appended', { event: revealEv });
    if (closingEv) ctx.emit('board/appended', { event: closingEv });
    ctx.drainQueue();
    return { brainstormId: bs.id, status: 'revealed', remaining: 0 };
  }

  async submitFromReport(taskId: TaskId, participant: Seat, summary: string): Promise<{ seq: BoardSeq; committedSha: null }> {
    await this.submit(taskId, participant, { draft: summary });
    return { seq: this.ctx.store.headSeq(taskId) ?? (0 as BoardSeq), committedSha: null };
  }
}
