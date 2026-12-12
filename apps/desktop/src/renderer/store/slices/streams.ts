import type { TurnMessagePayload, BoardEvent, EngineEvent, SeatId, TaskId, TurnItemEvent, TurnSummary } from '@swarmide/shared';
import {
  applyNormEventToTaskStreams,
  applyBoardTurnMessageToTaskStreams,
  applyTurnSummaryToTaskStreams,
  applyTurnItemEventToTaskStreams,
  replayTaskStreamsFromSnapshot,
} from '../streamState';
import type { SwarmState } from '../swarmTypes';
import { SKIP, type SyncContext } from '../sync/context';
import { applyCapturedDiffEvent, omitKey, type BufferedEvent } from '../taskState';
import type { ActiveTurnSnapshot } from '../timelineTypes';

/** High-frequency live stream batching: deltas coalesce into one rAF flush; other events drain first. */
export class StreamSlice {
  private pending: TurnItemEvent[] = [];
  private rafHandle: number | ReturnType<typeof setTimeout> | null = null;
  private rafIsTimeout = false;

  constructor(private readonly ctx: SyncContext) {}

  dispose(): void {
    this.cancelScheduledFlush();
    this.pending = [];
  }

  private cancelScheduledFlush(): void {
    if (this.rafHandle === null) return;
    if (this.rafIsTimeout) clearTimeout(this.rafHandle as ReturnType<typeof setTimeout>);
    else if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.rafHandle as number);
    this.rafHandle = null;
  }

  /** Applies queued deltas and returns the resulting map without committing it. */
  drain(): SwarmState['liveStreamsByTask'] {
    this.cancelScheduledFlush();
    if (!this.pending.length) return this.ctx.state.liveStreamsByTask;
    const batch = this.pending;
    this.pending = [];
    let next = this.ctx.state.liveStreamsByTask;
    for (let i = 0; i < batch.length; i++) {
      const first = batch[i]!;
      let last = first;
      const stream = next[first.taskId]?.[first.seatId];
      // Only fold contiguous revisions of an existing item. A replayed prefix must not be appended twice.
      if (
        first.phase === 'delta' &&
        first.itemKind !== 'tool' &&
        stream?.kernelTurnId === first.kernelTurnId &&
        first.seq !== undefined &&
        first.seq === (stream.itemRevs?.[first.itemId] ?? 0) + 1 &&
        stream.steps.at(-1)?.itemId === first.itemId
      ) {
        let delta = first.delta ?? '';
        while (i + 1 < batch.length) {
          const candidate = batch[i + 1]!;
          if (
            candidate.phase !== 'delta' ||
            candidate.taskId !== first.taskId ||
            candidate.seatId !== first.seatId ||
            candidate.kernelTurnId !== first.kernelTurnId ||
            candidate.turnId !== first.turnId ||
            candidate.itemId !== first.itemId ||
            candidate.itemKind !== first.itemKind ||
            candidate.seq !== last.seq! + 1
          )
            break;
          delta += candidate.delta ?? '';
          last = candidate;
          i++;
        }
        if (last !== first) last = { ...last, delta };
      }
      next = applyTurnItemEventToTaskStreams(next, last);
    }
    return next;
  }

  flush = (): void => {
    const next = this.drain();
    if (next !== this.ctx.state.liveStreamsByTask) this.ctx.setState({ liveStreamsByTask: next }, SKIP);
  };

  private scheduleFlush(): void {
    if (this.rafHandle !== null) return;
    const run = () => {
      this.rafHandle = null;
      this.flush();
    };
    this.rafIsTimeout = typeof requestAnimationFrame !== 'function';
    this.rafHandle = this.rafIsTimeout ? setTimeout(run, 16) : requestAnimationFrame(run);
  }

  applyTurnItem(event: TurnItemEvent): void {
    const { ctx } = this;
    const shouldCoalesce = event.phase === 'delta' || (event.phase === 'started' && event.itemKind !== 'tool');
    if (ctx.batchMode === 'raf' && shouldCoalesce) {
      this.pending.push(event);
      this.scheduleFlush();
      return;
    }
    const next = applyTurnItemEventToTaskStreams(this.drain(), event);
    if (next !== ctx.state.liveStreamsByTask) ctx.setState({ liveStreamsByTask: next }, SKIP);
  }

  applyEngineEvent(taskId: TaskId, seatId: SeatId, event: EngineEvent): void {
    const { ctx } = this;
    const patch: Partial<SwarmState> = { liveStreamsByTask: applyNormEventToTaskStreams(this.drain(), taskId, seatId, event) };
    if (event.type === 'diff') patch.capturedDiffsByTask = applyCapturedDiffEvent(ctx.state.capturedDiffsByTask, taskId, seatId, event);
    ctx.setState(patch, SKIP);
  }

  applyBoardMessage(event: BoardEvent): void {
    if (event.kind !== 'agent_message' || event.from.kind !== 'seat') return;
    const payload = event.payload as TurnMessagePayload | null;
    if (payload?.segment || payload?.turnEnd) this.publish(applyBoardTurnMessageToTaskStreams(this.drain(), event));
  }

  applySummary(summary: TurnSummary): void {
    this.publish(applyTurnSummaryToTaskStreams(this.drain(), summary));
  }

  private publish(next: SwarmState['liveStreamsByTask']): void {
    if (next !== this.ctx.state.liveStreamsByTask) this.ctx.setState({ liveStreamsByTask: next }, SKIP);
  }

  replayActiveTurns(taskId: TaskId, activeTurns: ActiveTurnSnapshot[], postSnapBuffer: BufferedEvent[]): void {
    const base = this.drain();
    const rebuilt = replayTaskStreamsFromSnapshot(taskId, activeTurns, postSnapBuffer);
    const next = Object.keys(rebuilt).length === 0 ? omitKey(base, taskId) : { ...base, [taskId]: rebuilt };
    if (next !== this.ctx.state.liveStreamsByTask) this.ctx.setState({ liveStreamsByTask: next }, SKIP);
  }
}
