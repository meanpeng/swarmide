import type { EpochMs, SeatId, TaskId } from '@swarmide/shared';
import { j, pj, type KernelDatabase } from './database';

export interface SeatPlanRow<Step> {
  seatId: SeatId;
  steps: Step[];
  firstSeenAt: EpochMs;
  updatedAt: EpochMs;
}

/** Current plan per seat (contract v5 `seat_plans`; plans are display state and never go on the board). */
export class SeatPlanRepo {
  constructor(private readonly db: KernelDatabase) {}

  upsert<Step>(taskId: TaskId, seatId: SeatId, steps: Step[], firstSeenAt: EpochMs, updatedAt: EpochMs): void {
    this.db.run(
      `INSERT INTO seat_plans(task_id, seat_id, steps_json, first_seen_at, updated_at) VALUES (?,?,?,?,?)
       ON CONFLICT(task_id, seat_id) DO UPDATE SET steps_json = excluded.steps_json, first_seen_at = excluded.first_seen_at, updated_at = excluded.updated_at`,
      taskId,
      seatId,
      j(steps),
      firstSeenAt,
      updatedAt,
    );
  }

  delete(taskId: TaskId, seatId: SeatId): void {
    this.db.run('DELETE FROM seat_plans WHERE task_id = ? AND seat_id = ?', taskId, seatId);
  }

  deleteTask(taskId: TaskId): SeatId[] {
    return this.db.all('DELETE FROM seat_plans WHERE task_id = ? RETURNING seat_id', taskId).map((row) => row.seat_id as SeatId);
  }

  list<Step>(taskId: TaskId): SeatPlanRow<Step>[] {
    return this.db
      .all('SELECT seat_id, steps_json, first_seen_at, updated_at FROM seat_plans WHERE task_id = ? ORDER BY updated_at DESC', taskId)
      .map((r) => ({
        seatId: r.seat_id as SeatId,
        steps: pj<Step[]>(r.steps_json, []),
        firstSeenAt: r.first_seen_at,
        updatedAt: r.updated_at,
      }));
  }
}
