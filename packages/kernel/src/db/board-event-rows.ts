import type { BoardActor, BoardRecord, BoardSeq, SeatId } from '@swarmide/shared';
import { pj, type KernelDatabase, type Row } from './database';

/** Maps a `board_events` row onto a `BoardRecord`: recipients from deliveries, payload overlaid with gate state and annotations. */
export function toBoardEvent(db: KernelDatabase, r: Row): BoardRecord {
  const to =
    r.recipients !== undefined
      ? pj<SeatId[]>(r.recipients, [])
      : db
          .all('SELECT seat_id FROM deliveries WHERE task_id = ? AND seq = ? ORDER BY seat_id', r.task_id, r.seq)
          .map((x) => x.seat_id as SeatId);
  const from: BoardActor =
    r.from_kind === 'seat' ? { kind: 'seat', seatId: r.from_seat_id } : r.from_kind === 'user' ? { kind: 'user' } : { kind: 'kernel' };
  return {
    taskId: r.task_id,
    seq: r.seq,
    kind: r.kind,
    from,
    to,
    body: r.body,
    refs: pj<BoardSeq[]>(r.refs_json, []),
    fromSnapshot: pj(r.from_snapshot_json, null),
    payload: eventPayload(db, r),
    turnId: r.turn_id ?? null,
    kernelTurnId: r.kernel_turn_id ?? null,
    createdAt: r.created_at,
  };
}

function eventPayload(db: KernelDatabase, row: Row): unknown {
  if (row.gate_state != null) return pj(row.gate_state, null);
  if (row.kind === 'gate') {
    const gate = db.get('SELECT state_json FROM gates WHERE task_id = ? AND seq = ?', row.task_id, row.seq);
    if (!gate) throw new Error(`Gate projection missing for ${row.task_id} #${row.seq}`);
    return pj(gate.state_json, null);
  }
  const payload = pj<Record<string, unknown> | null>(row.payload_json, null);
  if (!payload) return payload;
  if (row.kind === 'user_message' && payload.deliveryMode === 'steer') {
    const annotation =
      row.steer_fallback !== undefined
        ? row
        : db.get('SELECT steer_fallback FROM board_event_annotations WHERE task_id = ? AND seq = ?', row.task_id, row.seq);
    if (annotation?.steer_fallback) return { ...payload, steerFallback: true };
  }
  if (row.kind === 'system' && payload.type === 'experience_recorded') {
    const undo =
      row.undone_at !== undefined
        ? row.undone
          ? row
          : null
        : db.get('SELECT undone_at FROM experience_undo_log WHERE task_id = ? AND seq = ? AND undone = 1', row.task_id, row.seq);
    if (undo) return { ...payload, undone: true, undoneAt: undo.undone_at };
  }
  return payload;
}
