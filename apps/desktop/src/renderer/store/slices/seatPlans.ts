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
  private readonly floorByTask = new Map<TaskId, number>();
  private readonly seqBySeat = new Map<string, number>();

  constructor(private readonly ctx: SyncContext) {}

  teardown(): void {
    this.floorByTask.clear();
    this.seqBySeat.clear();
  }

  /** Builds the map for a freshly loaded bundle: snapshot plans folded with post-snapshot events. */
  hydrate(taskId: TaskId, plans: readonly SeatPlanView[] | undefined, asOf: number | null, postSnapBuffer: readonly BufferedEvent[]): SeatPlanMap {
    this.floorByTask.set(taskId, asOf ?? 0);
    for (const key of [...this.seqBySeat.keys()]) if (key.startsWith(`${taskId}:`)) this.seqBySeat.delete(key);
    let next: SeatPlanMap = {};
    for (const plan of plans ?? []) next[plan.seatId] = plan;
    for (const item of postSnapBuffer) {
      if (item.kind !== 'seatPlan/updated' || item.taskId !== taskId) continue;
      if (!this.accept(taskId, item.seatId, item.eventSeq)) continue;
      next = withSeatPlan(next, item.seatId, item.plan);
    }
    return Object.keys(next).length ? next : EMPTY_SEAT_PLANS;
  }

  /** Applies one live `seatPlan/updated` event (active task only, after its snapshot is loaded). */
  apply(c: KernelClient, taskId: TaskId, seatId: SeatId, plan: SeatPlanView | null, eventSeq: number): void {
    const { ctx } = this;
    if (ctx.disposed || ctx.state.client !== c) return;
    if (ctx.state.activeTaskId !== taskId || ctx.state.snapshot?.task.id !== taskId) return;
    if (!this.accept(taskId, seatId, eventSeq)) return;
    const next = withSeatPlan(ctx.state.seatPlans, seatId, plan);
    if (next !== ctx.state.seatPlans) ctx.setState({ seatPlans: next }, { skipEffects: true });
  }

  private accept(taskId: TaskId, seatId: SeatId, eventSeq: number): boolean {
    const key = `${taskId}:${seatId}`;
    const last = Math.max(this.floorByTask.get(taskId) ?? 0, this.seqBySeat.get(key) ?? 0);
    if (eventSeq <= last) return false;
    this.seqBySeat.set(key, eventSeq);
    return true;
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
