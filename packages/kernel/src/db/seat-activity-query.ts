import type { SeatId, TaskId } from '@swarmide/shared';
import { placeholders, type KernelDatabase } from './database';

// Seat participation queries over board, deliveries and workflow tables (roster idling and session resume decisions).

export function taskParticipantIds(db: KernelDatabase, taskId: TaskId): Set<SeatId> {
  const rows = db.all(
    `SELECT seat_id FROM assignments WHERE task_id = ?
     UNION SELECT checker_seat_id AS seat_id FROM assignment_checkers WHERE task_id = ?
     UNION SELECT checker_seat_id AS seat_id FROM review_verdicts WHERE task_id = ?
     UNION SELECT d.seat_id FROM deliveries d JOIN board_events e ON e.task_id = d.task_id AND e.seq = d.seq
       WHERE d.task_id = ? AND e.kind = 'review_request'
     UNION SELECT from_seat_id AS seat_id FROM board_events
       WHERE task_id = ? AND from_kind = 'seat' AND kind = 'agent_message' AND trim(body) <> ''`,
    taskId,
    taskId,
    taskId,
    taskId,
    taskId,
  );
  return new Set(rows.map((row) => row.seat_id as SeatId));
}
export function hasSeatBoardActivity(db: KernelDatabase, taskId: TaskId, seatId: SeatId): boolean {
  return Boolean(
    db.get(
      `SELECT 1 FROM board_events e WHERE e.task_id = ? AND (
      e.from_seat_id = ?
      OR EXISTS (SELECT 1 FROM deliveries d WHERE d.task_id = e.task_id AND d.seq = e.seq AND d.seat_id = ?)
      OR EXISTS (SELECT 1 FROM board_mentions m WHERE m.task_id = e.task_id AND m.seq = e.seq AND m.seat_id = ?)
      OR (e.kind NOT IN ('agent_message', 'user_message') AND EXISTS (SELECT 1 FROM json_tree(e.payload_json) j WHERE j.value = ?))
      OR (e.kind = 'gate' AND EXISTS (
        SELECT 1 FROM gates g, json_tree(g.state_json) j WHERE g.task_id = e.task_id AND g.seq = e.seq AND j.value = ?
      ))
    ) LIMIT 1`,
      taskId,
      seatId,
      seatId,
      seatId,
      seatId,
      seatId,
    ),
  );
}

/** Cheap seat-level prefilter for inherited roster seats eligible to be idle. */
export function idleRosterCandidateIds(db: KernelDatabase, taskId: TaskId): SeatId[] {
  return db
    .all(
      `SELECT id FROM seats
     WHERE task_id = ?
       AND role = 'member'
       AND lifecycle = 'active'
       AND runtime = 'idle'
       AND current_session_id IS NULL
       AND roster_inherited = 1
     ORDER BY created_at, id`,
      taskId,
    )
    .map((r) => r.id as SeatId);
}

/**
 * Batch-evaluate non-idle seat IDs among `candidates` in constant SQL queries (no per-seat N+1),
 * matching `SeatOps.idleRosterSeatReason` semantics including `board_mentions` and non-message payloads.
 */
export function nonIdleRosterSeatIds(db: KernelDatabase, taskId: TaskId, candidates: readonly SeatId[]): Set<SeatId> {
  const busy = new Set<SeatId>();
  if (!candidates.length) return busy;
  const candidateSet = new Set<SeatId>(candidates);

  // 1. Non-board tables (single UNION query for the task)
  const nonBoardRows = db.all(
    `SELECT seat_id FROM engine_sessions WHERE task_id = ?
     UNION SELECT seat_id FROM worktrees WHERE task_id = ? AND seat_id IS NOT NULL AND state <> 'removed'
     UNION SELECT checker_seat_id AS seat_id FROM review_verdicts WHERE task_id = ?
     UNION SELECT seat_id FROM assignments WHERE task_id = ?
     UNION SELECT checker_seat_id AS seat_id FROM assignment_checkers WHERE task_id = ?
     UNION SELECT seat_id FROM queued_messages WHERE task_id = ?
     UNION SELECT seat_id FROM approvals WHERE task_id = ? AND state = 'pending'`,
    taskId,
    taskId,
    taskId,
    taskId,
    taskId,
    taskId,
    taskId,
  );
  for (const r of nonBoardRows) {
    const sid = r.seat_id as SeatId;
    if (candidateSet.has(sid)) busy.add(sid);
  }

  const remaining = candidates.filter((id) => !busy.has(id));
  if (!remaining.length) return busy;

  // 2. Board activity (sender, deliveries, mentions, and non-message payload references) in a single pass per 400-seat chunk
  for (let i = 0; i < remaining.length; i += 400) {
    const chunk = remaining.slice(i, i + 400);
    const boardRows = db.all(
      `SELECT from_seat_id AS seat_id FROM board_events WHERE task_id = ? AND from_seat_id IS NOT NULL
       UNION SELECT seat_id FROM deliveries WHERE task_id = ?
       UNION SELECT seat_id FROM board_mentions WHERE task_id = ?
       UNION SELECT j.value AS seat_id
             FROM board_events e, json_tree(e.payload_json) j
             WHERE e.task_id = ?
               AND e.kind NOT IN ('agent_message', 'user_message')
               AND e.payload_json IS NOT NULL
               AND j.type = 'text'
               AND j.value IN (${placeholders(chunk.length)})
       UNION SELECT j.value AS seat_id FROM gates g, json_tree(g.state_json) j
              WHERE g.task_id = ? AND j.type = 'text' AND j.value IN (${placeholders(chunk.length)})`,
      taskId,
      taskId,
      taskId,
      taskId,
      ...chunk,
      taskId,
      ...chunk,
    );
    for (const r of boardRows) {
      const sid = r.seat_id as SeatId;
      if (candidateSet.has(sid)) busy.add(sid);
    }
  }
  return busy;
}
