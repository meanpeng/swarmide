import { EventSequence } from '../sync/eventSequence';
import type { KernelClient, SeatId, SeatPlanView, TaskId } from '@swarmide/shared';
import type { SyncContext } from '../sync/context';
import { EMPTY_SEAT_PLANS, type BufferedEvent, type SeatPlanMap } from '../taskState';

/**
 * Active task's per-seat plan progress (`task/get.seatPlans` + `seatPlan/updated`). Lives in its own
 * state field so plan drawers re-render without churning the whole snapshot. Per-seat `eventSeq`
 * watermarks (tombstones included) reject out-of-order / pre-snapshot events; events for other
 * tasks never touch the map.
 */
export class SeatPlanSlice {
  private readonly sequence = new EventSequence();

  constructor(private readonly ctx: SyncContext) {}

  teardown(): void {
    this.sequence.reset();
  }

  /** Builds the map for a freshly loaded bundle: snapshot plans folded with post-snapshot events. */
  hydrate(
    taskId: TaskId,
    plans: readonly SeatPlanView[] | undefined,
    asOf: number | null,
    postSnapBuffer: readonly BufferedEvent[],
  ): SeatPlanMap {
    this.sequence.reset(asOf ?? 0);
    let next: SeatPlanMap = {};
    for (const plan of plans ?? []) next[plan.seatId] = plan;
    for (const item of postSnapBuffer) {
      if (item.kind !== 'seatPlan/updated' || item.taskId !== taskId) continue;
      if (!this.sequence.accept(item.seatId, item.eventSeq)) continue;
      next = withSeatPlan(next, item.seatId, item.plan);
    }
    return Object.keys(next).length ? next : EMPTY_SEAT_PLANS;
  }

  /** Applies one live `seatPlan/updated` event (active task only, after its snapshot is loaded). */
  apply(c: KernelClient, taskId: TaskId, seatId: SeatId, plan: SeatPlanView | null, eventSeq: number): void {
    const { ctx } = this;
    if (ctx.disposed || ctx.state.client !== c) return;
    if (ctx.state.activeTaskId !== taskId || ctx.state.snapshot?.task.id !== taskId) return;
    if (!this.sequence.accept(seatId, eventSeq)) return;
    const next = withSeatPlan(ctx.state.seatPlans, seatId, plan);
    if (next !== ctx.state.seatPlans) ctx.setState({ seatPlans: next }, { skipEffects: true });
  }
}

function withSeatPlan(map: SeatPlanMap, seatId: SeatId, plan: SeatPlanView | null): SeatPlanMap {
  if (plan === null) {
    if (!(seatId in map)) return map;
    const { [seatId]: _removed, ...rest } = map;
    return Object.keys(rest).length ? rest : EMPTY_SEAT_PLANS;
  }
  return { ...map, [seatId]: plan };
}
