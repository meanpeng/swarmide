import type { BoardSeq, ExperienceId, KernelTurnId, SeatId, TaskId, TurnFiles, TurnId, TurnSummary } from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';

const toSummary = (r: Row): TurnSummary => ({
  taskId: r.task_id as TaskId,
  kernelTurnId: r.kernel_turn_id as KernelTurnId,
  nativeTurnId: (r.native_turn_id ?? null) as TurnId | null,
  seatId: r.seat_id as SeatId,
  startedAt: r.started_at,
  endedAt: r.ended_at ?? null,
  durationMs: r.duration_ms ?? null,
  stopReason: r.stop_reason ?? null,
  thoughtMs: r.thought_ms,
  tools: pj(r.tools_json, {}),
  failedTools: r.failed_tools,
  files: pj<TurnFiles>(r.files_json, { status: 'unavailable', reason: 'no_checkpoint' }),
  recalledExperienceIds: pj<ExperienceId[]>(r.recalled_json, []),
  recordedExperienceIds: pj<ExperienceId[]>(r.recorded_json, []),
  autoApprovals: r.auto_approvals,
  triggerSeqs: pj<BoardSeq[]>(r.trigger_seqs_json, []),
  answerSeq: (r.answer_seq ?? null) as BoardSeq | null,
  updatedAt: r.updated_at,
});

/** Per-turn summary projection (contract v5 `turn_summaries`). */
export class TurnSummaryRepo {
  constructor(private readonly db: KernelDatabase) {}

  upsert(s: TurnSummary): void {
    this.db.run(
      `INSERT INTO turn_summaries(task_id, kernel_turn_id, seat_id, native_turn_id, started_at, ended_at, duration_ms, stop_reason,
         thought_ms, tools_json, failed_tools, files_json, recalled_json, recorded_json, auto_approvals, trigger_seqs_json, answer_seq, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(task_id, kernel_turn_id) DO UPDATE SET
         native_turn_id = excluded.native_turn_id, ended_at = excluded.ended_at, duration_ms = excluded.duration_ms,
         stop_reason = excluded.stop_reason, thought_ms = excluded.thought_ms, tools_json = excluded.tools_json,
         failed_tools = excluded.failed_tools, files_json = excluded.files_json, recalled_json = excluded.recalled_json,
         recorded_json = excluded.recorded_json, auto_approvals = excluded.auto_approvals,
         trigger_seqs_json = excluded.trigger_seqs_json, answer_seq = excluded.answer_seq, updated_at = excluded.updated_at`,
      s.taskId,
      s.kernelTurnId,
      s.seatId,
      s.nativeTurnId,
      s.startedAt,
      s.endedAt,
      s.durationMs,
      s.stopReason,
      s.thoughtMs,
      j(s.tools),
      s.failedTools,
      j(s.files),
      j(s.recalledExperienceIds),
      j(s.recordedExperienceIds),
      s.autoApprovals,
      j(s.triggerSeqs),
      s.answerSeq,
      s.updatedAt,
    );
  }

  get(taskId: TaskId, kernelTurnId: string): TurnSummary | null {
    const r = this.db.get('SELECT * FROM turn_summaries WHERE task_id = ? AND kernel_turn_id = ?', taskId, kernelTurnId);
    return r ? toSummary(r) : null;
  }

  /** Most recent turns first by start time, returned oldest-first. */
  recent(taskId: TaskId, limit: number): TurnSummary[] {
    return this.db
      .all('SELECT * FROM turn_summaries WHERE task_id = ? ORDER BY started_at DESC, kernel_turn_id DESC LIMIT ?', taskId, limit)
      .map(toSummary)
      .reverse();
  }

  /** Latest persisted turn activity of a seat (kernel-clock timestamps so fake adapter clocks never skew it). */
  lastActivityOfSeat(taskId: TaskId, seatId: SeatId): number | null {
    const r = this.db.get(
      'SELECT MAX(MAX(started_at, COALESCE(ended_at, 0))) AS at FROM turn_summaries WHERE task_id = ? AND seat_id = ?',
      taskId,
      seatId,
    );
    return r?.at ?? null;
  }

  /** Latest kernel-clock turn summary timestamp (`started_at` / `updated_at`), immune to adapter clock skew. */
  lastKernelActivityOfSeat(taskId: TaskId, seatId: SeatId): number | null {
    const r = this.db.get(
      'SELECT MAX(MAX(started_at, updated_at)) AS at FROM turn_summaries WHERE task_id = ? AND seat_id = ?',
      taskId,
      seatId,
    );
    return r?.at ?? null;
  }

  /**
   * True if the seat finished a turn with `stop_reason = 'end_turn'` at or after `sinceAt`.
   * When `minTriggerSeq` is given, requires a turn triggered at or after that board seq (immune to clock ties and stale deliveries).
   */
  hasNormalTurnEndSince(taskId: TaskId, seatId: SeatId, sinceAt: number, minTriggerSeq?: BoardSeq): boolean {
    if (minTriggerSeq !== undefined) {
      return Boolean(
        this.db.get(
          `SELECT 1 FROM turn_summaries
           WHERE task_id = ? AND seat_id = ? AND stop_reason = 'end_turn' AND ended_at IS NOT NULL
             AND EXISTS (SELECT 1 FROM json_each(trigger_seqs_json) WHERE CAST(value AS INTEGER) >= ?)
           LIMIT 1`,
          taskId,
          seatId,
          minTriggerSeq,
        ),
      );
    }
    return Boolean(
      this.db.get(
        `SELECT 1 FROM turn_summaries
         WHERE task_id = ? AND seat_id = ? AND stop_reason = 'end_turn' AND ended_at IS NOT NULL AND updated_at >= ?
         LIMIT 1`,
        taskId,
        seatId,
        sinceAt,
      ),
    );
  }

  /** How the seat's latest finished turn ended; null before the first one. */
  lastStopReason(taskId: TaskId, seatId: SeatId): TurnSummary['stopReason'] {
    const r = this.db.get(
      'SELECT stop_reason FROM turn_summaries WHERE task_id = ? AND seat_id = ? AND ended_at IS NOT NULL ORDER BY started_at DESC, kernel_turn_id DESC LIMIT 1',
      taskId,
      seatId,
    );
    return r?.stop_reason ?? null;
  }

  byIds(taskId: TaskId, ids: readonly string[]): TurnSummary[] {
    if (ids.length === 0) return [];
    const marks = ids.map(() => '?').join(',');
    return this.db
      .all(`SELECT * FROM turn_summaries WHERE task_id = ? AND kernel_turn_id IN (${marks}) ORDER BY started_at`, taskId, ...ids)
      .map(toSummary);
  }

  /** Turns that have at least one board event within [fromSeq, toSeq] (for older history pages). */
  bySeqRange(taskId: TaskId, fromSeq: number, toSeq: number): TurnSummary[] {
    return this.db
      .all(
        `SELECT s.* FROM turn_summaries s WHERE s.task_id = ? AND s.kernel_turn_id IN (
         SELECT DISTINCT kernel_turn_id FROM board_events WHERE task_id = ? AND seq BETWEEN ? AND ? AND kernel_turn_id IS NOT NULL
       ) ORDER BY s.started_at`,
        taskId,
        taskId,
        fromSeq,
        toSeq,
      )
      .map(toSummary);
  }
}
