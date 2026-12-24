import type { BackendKind, BoardSeq, QuotaBlockedGatePayload, SeatId, TaskId } from '@swarmide/shared';
import { notifyLeadSystem, requireTask, type OrchestratorContext } from './context';

export interface QuotaRetryDeps {
  /** Never resumes a paused task; settles the seat's quota cards in the transaction that queues its mail again. */
  retrySeat(taskId: TaskId, seatId: SeatId): Promise<unknown>;
  /** Runs right before a due retry; the returned callback runs once the seat goes on. */
  prepare(taskId: TaskId, seatId: SeatId, backend: BackendKind): Promise<(() => void) | null>;
}

/**
 * Retries a seat when its quota card says the quota is back. The card itself is the record of the pending retry: it
 * changes only together with the retry, so a crash at any point leaves it to be armed again on the next start. While
 * the task is paused nothing fires; `restore` arms the cards again when it resumes.
 */
export class QuotaRetries {
  private readonly timers = new Map<SeatId, ReturnType<typeof setTimeout>>();
  private readonly retrying = new Set<SeatId>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: QuotaRetryDeps,
  ) {}

  shutdown(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  clear(seatId: SeatId): void {
    clearTimeout(this.timers.get(seatId));
    this.timers.delete(seatId);
  }

  restore(taskId: TaskId): void {
    const seen = new Set<SeatId>();
    for (const event of this.ctx.store.gates.scheduledQuotaWaits(taskId)) {
      const { seatId } = event.payload as QuotaBlockedGatePayload;
      if (seen.has(seatId)) continue;
      seen.add(seatId);
      this.schedule(taskId, event.seq);
    }
  }

  /** The card while its retry is still wanted, or null when the seat, the task or the decision moved on. */
  private wanted(taskId: TaskId, seq: BoardSeq): (QuotaBlockedGatePayload & { resetsAt: number }) | null {
    if (this.ctx.isClosed()) return null;
    const { store } = this.ctx;
    const card = store.gates.getGateEvent(taskId, seq)?.payload as QuotaBlockedGatePayload | undefined;
    if (!card || card.resetsAt === null || card.retryAttemptedAt !== undefined) return null;
    if (card.status !== 'pending' && card.decision !== 'wait') return null;
    const seat = store.tasks.getSeat(taskId, card.seatId);
    return store.tasks.getTask(taskId)?.status === 'active' &&
      seat?.lifecycle === 'active' &&
      seat.runtime === 'quota_blocked' &&
      seat.model.backend === card.backend &&
      seat.model.modelId === card.modelId
      ? { ...card, resetsAt: card.resetsAt }
      : null;
  }

  schedule(taskId: TaskId, seq: BoardSeq): void {
    const card = this.wanted(taskId, seq);
    if (!card || this.retrying.has(card.seatId)) return;
    this.clear(card.seatId);
    const timer = setTimeout(
      () => {
        this.timers.delete(card.seatId);
        void this.fire(taskId, seq);
      },
      Math.min(Math.max(0, card.resetsAt - this.ctx.now()), 2_147_483_647),
    );
    timer.unref();
    this.timers.set(card.seatId, timer);
  }

  private async fire(taskId: TaskId, seq: BoardSeq): Promise<void> {
    const card = this.wanted(taskId, seq);
    if (!card) return;
    if (this.ctx.now() < card.resetsAt) return this.schedule(taskId, seq);
    this.retrying.add(card.seatId);
    try {
      const resumed = await this.deps.prepare(taskId, card.seatId, card.backend);
      if (!this.wanted(taskId, seq)) return;
      await this.deps.retrySeat(taskId, card.seatId);
      resumed?.();
    } catch (error) {
      this.failed(taskId, seq, error);
    } finally {
      this.retrying.delete(card.seatId);
      if (!this.ctx.isClosed()) this.restore(taskId); // paused and resumed, or given another time, while this one ran
    }
  }

  private failed(taskId: TaskId, seq: BoardSeq, error: unknown): void {
    const card = this.wanted(taskId, seq);
    if (!card) return;
    const { store } = this.ctx;
    const message = error instanceof Error ? error.message : String(error);
    store.tx(() => {
      store.gates.updatePayload(taskId, seq, card.status, { ...card, retryAttemptedAt: this.ctx.now() });
      notifyLeadSystem(
        this.ctx,
        taskId,
        requireTask(store, taskId).leadSeatId,
        `@${card.seatHandle} 等待额度后重试失败：${message}。请主控决定下一步。`,
        { refs: [seq], drain: true, payload: { type: 'quota_retry_failed', gateSeq: seq, seatId: card.seatId, error: message } },
      );
    });
    const event = store.gates.getGateEvent(taskId, seq);
    if (event) this.ctx.emit('board/updated', { event });
  }
}
