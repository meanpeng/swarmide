import { isHostInterruptedStatusReason, type BoardSeq, type QueuedMessage, type Seat, type SeatId, type TaskId } from '@swarmide/shared';
import type { DeliveryRow } from '../../db/board-queue-repo';
import type { Store } from '../../db/store';
import { readJsonMeta, writeJsonMeta } from '../context';

const HOST_INTERRUPT_BARRIERS_KEY = 'host_interrupt_barriers_v1';

/**
 * Per-seat boundary captured when a seat enters a host-interrupted state (`host_crash`, `host_shutdown`, or
 * `host_resume_blocked:*`). Any `pending` delivery with `seq <= headSeq` or `queued_messages` row in `queuedIds`
 * predates the interruption and must not auto-start the seat; any newer delivery wakes the seat through the single
 * rule in `MailboxScheduler.runDrainPass`.
 */
interface HostInterruptBarrier {
  headSeq: number;
  queuedIds: string[];
}

type BarrierMap = Record<string, HostInterruptBarrier>;

function readBarriers(store: Store): BarrierMap {
  const raw = readJsonMeta<unknown>(store, HOST_INTERRUPT_BARRIERS_KEY, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: BarrierMap = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const rec = v as { headSeq?: unknown; queuedIds?: unknown };
    if (typeof rec.headSeq !== 'number' || !Number.isFinite(rec.headSeq)) continue;
    const queuedIds = Array.isArray(rec.queuedIds) ? rec.queuedIds.filter((id): id is string => typeof id === 'string') : [];
    out[k] = { headSeq: rec.headSeq, queuedIds };
  }
  return out;
}

function writeBarriers(store: Store, map: BarrierMap): void {
  writeJsonMeta(store, HOST_INTERRUPT_BARRIERS_KEY, map);
}

function snapshotBarrier(store: Store, taskId: TaskId, seatId: SeatId): HostInterruptBarrier {
  const headSeq = store.board.headSeq(taskId) ?? 0;
  const queuedIds = store.board
    .listQueued(taskId)
    .filter((q) => q.seatId === seatId)
    .map((q) => q.id);
  return { headSeq, queuedIds };
}

function getHostInterruptBarrier(store: Store, seatId: SeatId): HostInterruptBarrier | null {
  return readBarriers(store)[seatId] ?? null;
}

export function recordHostInterruptBarrier(store: Store, taskId: TaskId, seatId: SeatId): HostInterruptBarrier {
  const map = readBarriers(store);
  const barrier = snapshotBarrier(store, taskId, seatId);
  map[seatId] = barrier;
  writeBarriers(store, map);
  return barrier;
}

export function clearHostInterruptBarrier(store: Store, seatId: SeatId): void {
  const map = readBarriers(store);
  if (!(seatId in map)) return;
  delete map[seatId];
  writeBarriers(store, map);
}

/** Releases one queued item from a seat's interruption barrier when the user explicitly clicks Send Now after restart. */
export function releaseQueuedFromHostInterruptBarrier(store: Store, seatId: SeatId, queueId: string): void {
  const map = readBarriers(store);
  const barrier = map[seatId];
  if (!barrier || !barrier.queuedIds.includes(queueId)) return;
  map[seatId] = { ...barrier, queuedIds: barrier.queuedIds.filter((id) => id !== queueId) };
  writeBarriers(store, map);
}

/**
 * Called during startup reconciliation: ensures every host-interrupted seat has a barrier (covering normal
 * shutdowns and direct DB fixtures) and prunes barriers for seats that are no longer host-interrupted.
 */
export function syncHostInterruptBarriersOnStartup(store: Store): void {
  const map = readBarriers(store);
  const liveInterrupted = new Set<SeatId>();
  let changed = false;
  for (const task of store.tasks.listTasks(true)) {
    for (const seat of store.tasks.listSeats(task.id)) {
      if (seat.lifecycle === 'active' && seat.runtime === 'idle' && isHostInterruptedStatusReason(seat.statusReason)) {
        liveInterrupted.add(seat.id);
        if (!(seat.id in map)) {
          map[seat.id] = snapshotBarrier(store, task.id, seat.id);
          changed = true;
        }
      }
    }
  }
  for (const seatId of Object.keys(map)) {
    if (!liveInterrupted.has(seatId as SeatId)) {
      delete map[seatId];
      changed = true;
    }
  }
  if (changed) writeBarriers(store, map);
}

/**
 * Single host-interrupt drain gate: returns `'hold'` when a host-interrupted seat only has pre-interruption
 * (or startup-reconcile held) deliveries, or `{ wake: true, staleResumeCutoff }` when a newer delivery arrived.
 */
export function checkHostInterruptWake(
  store: Store,
  seat: Seat,
  pending: readonly DeliveryRow[],
  queue: readonly QueuedMessage[],
  pendingAutoResumeSeq: number | undefined,
): 'pass' | 'hold' | { wake: true; staleResumeCutoff: number | null } {
  if (seat.runtime !== 'idle' || !isHostInterruptedStatusReason(seat.statusReason)) return 'pass';
  const barrier = getHostInterruptBarrier(store, seat.id);
  const cutoffSeq = Math.max(barrier?.headSeq ?? -1, pendingAutoResumeSeq ?? -1);
  const queuedCutoff = new Set(barrier?.queuedIds ?? []);
  if (!pending.some((d) => d.seq > cutoffSeq) && !queue.some((q) => !queuedCutoff.has(q.id))) return 'hold';
  return { wake: true, staleResumeCutoff: barrier?.headSeq ?? null };
}

/** Clears the seat's barrier when a new delivery wakes it and returns any pre-interruption `unknown_outcome` seqs. */
export function consumeHostInterruptOnWake(store: Store, seat: Seat): BoardSeq[] {
  const unknownSeqs = store.board
    .deliveriesFor(seat.taskId, seat.id, ['unknown_outcome'])
    .map((d) => d.seq)
    .filter((s) => s > (seat.lastReadSeq ?? 0));
  clearHostInterruptBarrier(store, seat.id);
  return unknownSeqs;
}

/** Fails superseded pre-barrier `system:seat_resumed` deliveries so a new wakeup never mixes with an aborted auto-resume. */
export function dropStaleSeatResumes(store: Store, seat: Seat, seqs: BoardSeq[], cutoff: number | null, now: number): BoardSeq[] {
  if (cutoff === null || !seqs.length) return seqs;
  const stale = store.board
    .eventsBySeqs(
      seat.taskId,
      seqs.filter((s) => s <= cutoff),
    )
    .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'seat_resumed')
    .map((e) => e.seq);
  if (!stale.length) return seqs;
  store.board.setDeliveryState(seat.taskId, seat.id, stale, 'failed', now);
  const dropped = new Set(stale);
  return seqs.filter((s) => !dropped.has(s));
}
