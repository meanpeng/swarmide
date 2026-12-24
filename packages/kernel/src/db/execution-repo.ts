import type { BackendKind, BoardSeq, CommandRequestState, Effort, RoleCategory, SeatId, TaskId, EpochMs } from '@swarmide/shared';
import { COMMAND_FACT_TYPES, commandStateOf } from '../util/command-state';
import { pj, placeholders, type KernelDatabase, type Row } from './database';
import { eventKey, PAYLOAD_TYPE, type PayloadTypeTag } from './payload-keys';

export interface ModelSegment {
  id: string;
  taskId: TaskId;
  seatId: SeatId;
  backend: BackendKind;
  modelId: string;
  effort: Effort | null;
  profileKey: string;
  roleCategory: RoleCategory;
  reason: 'hire' | 'switch';
  startedAt: EpochMs;
  endedAt: EpochMs | null;
}

const toSegment = (r: Row): ModelSegment => ({
  id: r.id,
  taskId: r.task_id,
  seatId: r.seat_id,
  backend: r.backend,
  modelId: r.model_id,
  effort: (r.effort ?? null) as Effort | null,
  profileKey: r.profile_key,
  roleCategory: r.role_category,
  reason: r.reason,
  startedAt: r.started_at,
  endedAt: r.ended_at ?? null,
});

export class ExecutionRepo {
  constructor(private readonly db: KernelDatabase) {}

  // ---- model segments ----
  segmentsOfSeat = (taskId: TaskId, seatId: SeatId): ModelSegment[] =>
    this.db
      .all('SELECT * FROM seat_model_segments WHERE task_id = ? AND seat_id = ? ORDER BY started_at, rowid', taskId, seatId)
      .map(toSegment);
  executionSegments(filter: { profileKeys?: readonly string[] } | { taskId: TaskId }) {
    const profileKeys = 'taskId' in filter ? undefined : filter.profileKeys;
    if (profileKeys?.length === 0) return [];
    const where =
      'taskId' in filter ? 'WHERE s.task_id = ?' : profileKeys ? `WHERE s.profile_key IN (${placeholders(profileKeys.length)})` : '';
    const args = 'taskId' in filter ? [filter.taskId] : (profileKeys ?? []);
    return this.db
      .all(
        `SELECT s.*,
      (SELECT COUNT(*) FROM seat_turn_spans t WHERE t.task_id = s.task_id AND t.seat_id = s.seat_id
       AND t.segment_id = s.id AND t.ended_at IS NOT NULL) AS finished_turns
      FROM seat_model_segments s ${where} ORDER BY s.started_at, s.rowid`,
        ...args,
      )
      .map((r) => ({
        segment: toSegment(r),
        outputTokens: Number(r.output_tokens),
        reportedTurns: Number(r.output_turns),
        finishedTurns: Number(r.finished_turns),
      }));
  }
  openSegment = (taskId: TaskId, seatId: SeatId): ModelSegment | null => {
    const r = this.db.get(
      'SELECT * FROM seat_model_segments WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1',
      taskId,
      seatId,
    );
    return r ? toSegment(r) : null;
  };
  /** Only counts turns that actually reported a numeric outputTokens (distinguishes reported 0 from unreported null). */
  addSegmentOutputTokens(taskId: TaskId, seatId: SeatId, segmentId: string | null, outputTokens: number | null): void {
    if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens)) return;
    const targetId = segmentId ?? this.openSegment(taskId, seatId)?.id ?? null;
    if (!targetId) return;
    this.db.run(
      'UPDATE seat_model_segments SET output_tokens = output_tokens + ?, output_turns = output_turns + 1 WHERE id = ?',
      outputTokens,
      targetId,
    );
  }
  // ---- turn spans ----
  openTurnSpan(id: string, taskId: TaskId, seatId: SeatId, segmentId: string | null, startedAt: number): void {
    this.db.run(
      'INSERT INTO seat_turn_spans(id, task_id, seat_id, segment_id, started_at) VALUES (?,?,?,?,?)',
      id,
      taskId,
      seatId,
      segmentId,
      startedAt,
    );
  }
  closeTurnSpan(id: string, endedAt: number): void {
    this.db.run('UPDATE seat_turn_spans SET ended_at = ? WHERE id = ? AND ended_at IS NULL', endedAt, id);
  }
  latestTurnEndedAtBySeat(taskId: TaskId): Map<SeatId, EpochMs> {
    const rows = this.db.all(
      'SELECT seat_id, MAX(ended_at) AS max_ended_at FROM seat_turn_spans WHERE task_id = ? AND ended_at IS NOT NULL GROUP BY seat_id',
      taskId,
    );
    const out = new Map<SeatId, EpochMs>();
    for (const r of rows) if (typeof r.seat_id === 'string' && r.max_ended_at != null) out.set(r.seat_id as SeatId, Number(r.max_ended_at));
    return out;
  }
  /**
   * Counts only closed spans, excluding both active turns and orphan spans after a crash.
   */
  activeWorkMs(taskId: TaskId, seatId: SeatId, from: number, to: number, segmentId: string): number | null {
    const rows = this.db.all(
      `SELECT started_at, ended_at, segment_id FROM seat_turn_spans
       WHERE task_id = ? AND seat_id = ? AND ended_at IS NOT NULL
         AND (segment_id = ? OR (segment_id IS NULL AND ended_at > ? AND started_at < ?))`,
      taskId,
      seatId,
      segmentId,
      from,
      to,
    );
    let total = 0;
    for (const r of rows) {
      if (r.segment_id === segmentId) total += Math.max(0, Number(r.ended_at) - Number(r.started_at));
      else total += Math.max(0, Math.min(Number(r.ended_at), to) - Math.max(Number(r.started_at), from));
    }
    return rows.length ? total : null;
  }

  // ---- metric sources ----
  seatEventsOfKind(
    taskId: TaskId,
    seatId: SeatId,
    kind: string,
  ): { seq: number; payload: Record<string, unknown> | null; createdAt: number; segmentId: string | null }[] {
    return this.db
      .all(
        "SELECT seq, payload_json, created_at, json_extract(from_snapshot_json, '$.segmentId') AS segment_id FROM board_events WHERE task_id = ? AND from_seat_id = ? AND kind = ? ORDER BY seq",
        taskId,
        seatId,
        kind,
      )
      .map((r) => ({
        seq: Number(r.seq),
        payload: pj<Record<string, unknown> | null>(r.payload_json, null),
        createdAt: Number(r.created_at),
        segmentId: (r.segment_id ?? null) as string | null,
      }));
  }
  kernelEventsOfType(taskId: TaskId, type: PayloadTypeTag): { seq: number; payload: Record<string, unknown>; createdAt: number }[] {
    return this.db
      .all(`SELECT seq, payload_json, created_at FROM board_events WHERE task_id = ? AND ${PAYLOAD_TYPE} = ? ORDER BY seq`, taskId, type)
      .map((r) => ({ seq: Number(r.seq), payload: pj<Record<string, unknown>>(r.payload_json, {}), createdAt: Number(r.created_at) }));
  }
  /** Only the state for command requests referenced by the current board page; no command output is loaded. */
  latestCommandStates(taskId: TaskId, requestIds: readonly string[]): ReadonlyMap<string, CommandRequestState> {
    if (!requestIds.length) return new Map();
    const rows = this.db.all(
      `WITH command_facts AS (
        SELECT seq,
          json_extract(payload_json, '$.requestId') AS request_id,
          ${PAYLOAD_TYPE} AS type,
          json_extract(payload_json, '$.outcome') AS outcome,
          json_extract(payload_json, '$.timedOut') AS timed_out,
          json_extract(payload_json, '$.exitCode') AS exit_code
        FROM board_events
        WHERE task_id = ? AND kind = 'system'
          AND ${PAYLOAD_TYPE} IN (${placeholders(COMMAND_FACT_TYPES.length)})
          AND json_extract(payload_json, '$.requestId') IN (${placeholders(requestIds.length)})
      ), latest AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY request_id ORDER BY seq DESC) AS rank FROM command_facts
      )
      SELECT seq, request_id, type, outcome, timed_out, exit_code FROM latest WHERE rank = 1`,
      taskId,
      ...COMMAND_FACT_TYPES,
      ...requestIds,
    );
    const states = new Map<string, CommandRequestState>();
    for (const r of rows) {
      if (typeof r.request_id !== 'string') continue;
      states.set(
        r.request_id,
        commandStateOf(Number(r.seq) as BoardSeq, {
          type: r.type,
          outcome: r.outcome,
          timedOut: r.timed_out,
          exitCode: r.exit_code,
        }),
      );
    }
    return states;
  }

  staffingReceiptSeqs(taskId: TaskId, gateSeqs: readonly BoardSeq[]): ReadonlyMap<number, BoardSeq> {
    if (!gateSeqs.length) return new Map();
    const rows = this.db.all(
      `SELECT json_extract(payload_json, '$.proposalSeq') AS gate_seq, MAX(seq) AS seq
       FROM board_events WHERE task_id = ? AND kind = ? AND ${PAYLOAD_TYPE} = ?
         AND json_extract(payload_json, '$.proposalSeq') IN (${placeholders(gateSeqs.length)})
       GROUP BY gate_seq`,
      taskId,
      ...eventKey('system:staffing_decision'),
      ...gateSeqs,
    );
    return new Map(rows.map((row) => [Number(row.gate_seq), Number(row.seq) as BoardSeq]));
  }

  verdictAttributions(taskId: TaskId, checkerSeatId: SeatId): Array<{ createdAt: number; segmentId: string | null }> {
    return this.db
      .all('SELECT created_at, segment_id FROM review_verdicts WHERE task_id = ? AND checker_seat_id = ?', taskId, checkerSeatId)
      .map((r) => ({ createdAt: Number(r.created_at), segmentId: r.segment_id ?? null }));
  }

  latestSeatTurnStartAt(taskId: TaskId, seatId: SeatId): number | null {
    const span = this.db.get('SELECT MAX(started_at) AS at FROM seat_turn_spans WHERE task_id = ? AND seat_id = ?', taskId, seatId);
    const deliv = this.db.get(
      'SELECT MAX(delivered_at) AS at FROM deliveries WHERE task_id = ? AND seat_id = ? AND delivered_at IS NOT NULL',
      taskId,
      seatId,
    );
    const times = [span?.at, deliv?.at].filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return times.length ? Math.max(...times) : null;
  }

  /** Latest kernel-clock (`ctx.now()`) activity timestamp recorded for this seat across spans, deliveries and board events. */
  latestSeatActivityAt(taskId: TaskId, seatId: SeatId): number | null {
    const span = this.db.get(
      'SELECT MAX(COALESCE(ended_at, started_at)) AS at FROM seat_turn_spans WHERE task_id = ? AND seat_id = ?',
      taskId,
      seatId,
    );
    const deliv = this.db.get(
      'SELECT MAX(delivered_at) AS at FROM deliveries WHERE task_id = ? AND seat_id = ? AND delivered_at IS NOT NULL',
      taskId,
      seatId,
    );
    const board = this.db.get(
      `SELECT MAX(b.created_at) AS at FROM board_events b
       WHERE b.task_id = ? AND (b.from_seat_id = ? OR EXISTS (
         SELECT 1 FROM deliveries d WHERE d.task_id = b.task_id AND d.seq = b.seq AND d.seat_id = ?
       ))`,
      taskId,
      seatId,
      seatId,
    );
    const times = [span?.at, deliv?.at, board?.at].filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return times.length ? Math.max(...times) : null;
  }
}
