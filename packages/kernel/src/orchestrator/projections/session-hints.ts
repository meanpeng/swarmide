import type { EngineSession, Seat, SeatId, SeatSessionHint } from '@swarmide/shared';
import type { ContextResetRow } from '../../db/board-queue-repo';
import { isSessionInvalidatedByResets } from '../context';
function groupBySeat<T extends { seatId: SeatId }>(rows: readonly T[]) {
  const groups = new Map<SeatId, T[]>();
  for (const row of rows) {
    const group = groups.get(row.seatId);
    if (group) group.push(row);
    else groups.set(row.seatId, [row]);
  }
  return groups;
}

/**
 * Compute authoritative per-seat resumable session & latest `context_reset` hints from SQLite rows.
 * Matches desktop `getSeatSession` semantics while covering full task history (no 20x200 paging backfill).
 */
export function computeSeatSessionHints(
  seats: readonly Pick<Seat, 'id' | 'currentSessionId'>[],
  sessions: readonly EngineSession[],
  resets: readonly ContextResetRow[],
): Record<SeatId, SeatSessionHint> {
  const bySeat = groupBySeat(sessions);
  const byReset = groupBySeat(resets);
  const hints = {} as Record<SeatId, SeatSessionHint>;
  for (const seat of seats) {
    const seatResets = byReset.get(seat.id) ?? [];
    const lastReset = seatResets.at(-1);
    const own = bySeat.get(seat.id) ?? [];
    let resolved = own.find((s) => s.id === seat.currentSessionId);
    if (!resolved) {
      const valid = own.filter((s) => !isSessionInvalidatedByResets(s, seatResets)).sort((a, b) => b.createdAt - a.createdAt);
      resolved = valid.find((s) => s.nativeId) ?? valid[0];
    }
    hints[seat.id] = {
      resumableSession: resolved
        ? {
            sessionId: resolved.id,
            nativeId: resolved.nativeId,
            backend: resolved.backend,
            model: resolved.model,
            state: resolved.state,
            createdAt: resolved.createdAt,
          }
        : null,
      lastContextResetSeq: lastReset ? lastReset.seq : null,
      lastContextResetAt: lastReset ? lastReset.createdAt : null,
    };
  }
  return hints;
}
