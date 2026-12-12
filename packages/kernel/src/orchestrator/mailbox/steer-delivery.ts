import type { BoardSeq, Seat, SeatId, SessionHandle, Task, TaskId, UserMessagePayload } from '@swarmide/shared';
import type { KernelAdapter } from '../../adapters/types';
import type { DeliveryRow } from '../../db/board-queue-repo';
import type { ActiveTurnState, OrchestratorContext } from '../context';
import { contractUpdate, formatMailboxBatch } from '../prompts';
import type { TurnStream } from '../turns/turn-stream';
import type { SteerRequests } from './steer-requests';

type SteerOutcome = 'sent' | 'rejected' | 'cancelled';

export interface SteerDeliveryDeps {
  readonly turns: TurnStream;
  readonly sessions: { steerTarget(turn: ActiveTurnState): { adapter: KernelAdapter; handle: SessionHandle } | null };
  readonly steer: SteerRequests;
  readonly rewinding: ReadonlySet<TaskId>;
  runnableSeqs(task: Task, seqs: BoardSeq[]): BoardSeq[];
  scheduleDrain(): void;
}

/**
 * Steers a seat's pending mail into its running turn when the engine accepts mid-turn input. Delivery state follows
 * the outcome: sent mail joins the turn, rejected mail returns to pending for the next turn, cancelled mail becomes
 * `unknown_outcome`.
 */
export function steerIntoActiveTurn(
  ctx: OrchestratorContext,
  deps: SteerDeliveryDeps,
  task: Task,
  seat: Seat,
  pending: readonly DeliveryRow[],
  activeTurn: ActiveTurnState,
): void {
  const { store } = ctx;
  const target = deps.sessions.steerTarget(activeTurn);
  // Member command requests wait for the lead's next turn instead of being steered into the running one (§8).
  const nextTurnOnly = new Set(
    store.board
      .eventsBySeqs(
        seat.taskId,
        pending.map((d) => d.seq),
      )
      .filter((e) => (e.payload as { type?: unknown } | null)?.type === 'command_request')
      .map((e) => e.seq),
  );
  const seqs = deps
    .runnableSeqs(
      task,
      pending.map((d) => d.seq),
    )
    .filter((seq) => !activeTurn.deferredSeqs.has(seq) && !nextTurnOnly.has(seq));
  if (seqs.length && target && !deps.steer.get(seat.id)) {
    const batch = formatMailboxBatch(store, seat.taskId, seqs, seat.role === 'lead');
    store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'delivered', ctx.now());
    const update = contractUpdate(target.handle, task.contract, activeTurn.contractUpdate?.version);
    const sent = Promise.resolve()
      .then(() => {
        if (deps.rewinding.has(seat.taskId) || !deps.turns.isCurrent(seat.id, activeTurn)) throw new Error('steer target turn ended');
        return target.adapter.steer(target.handle, {
          text: [update?.text, batch.text].filter(Boolean).join('\n\n'),
          images: batch.images.length ? batch.images : undefined,
        });
      })
      .then<SteerOutcome, SteerOutcome>(
        () => 'sent',
        () => 'rejected',
      );
    let cancel!: () => void;
    const cancelled = new Promise<SteerOutcome>((resolve) => {
      cancel = () => resolve('cancelled');
    });
    const done = Promise.race([sent, cancelled])
      .then((outcome) => {
        if (ctx.isClosed()) return;
        const current = deps.turns.isCurrent(seat.id, activeTurn);
        if (outcome === 'cancelled') {
          store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'unknown_outcome', ctx.now());
        } else if (outcome === 'rejected') {
          store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'pending', ctx.now());
          if (current) for (const q of seqs) activeTurn.deferredSeqs.add(q);
          markSteerFallback(ctx, seat.taskId, seat.id, seqs);
        } else if (current) {
          if (update) activeTurn.contractUpdate = update;
          activeTurn.deliveredSeqs.push(...seqs);
        } else {
          store.board.setDeliveryState(seat.taskId, seat.id, seqs, 'consumed', ctx.now());
        }
      })
      .finally(() => {
        deps.steer.clear(seat.id, done);
        if (
          !ctx.isClosed() &&
          store.board.deliveriesFor(seat.taskId, seat.id, ['pending']).some((d) => !activeTurn.deferredSeqs.has(d.seq))
        )
          deps.scheduleDrain();
      });
    deps.steer.set(seat.id, { done, cancel });
  }
}

function markSteerFallback(ctx: OrchestratorContext, taskId: TaskId, seatId: SeatId, seqs: number[]): void {
  const { store } = ctx;
  let marked = 0;
  for (const ev of store.board.eventsBySeqs(taskId, seqs)) {
    const p = ev.payload as UserMessagePayload | null;
    if (ev.kind !== 'user_message' || p?.deliveryMode !== 'steer' || p.steerFallback) continue;
    store.board.markSteerFallback(taskId, ev.seq);
    marked++;
  }
  if (marked)
    ctx.emit('kernel/notice', {
      level: 'info',
      message: `@${store.tasks.getSeat(taskId, seatId)?.handle ?? seatId} 未能即时接收插话，已改为在其下一回合开始时投递。`,
      taskId,
    });
}
