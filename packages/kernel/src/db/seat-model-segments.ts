import type { ModelRef, RoleCategory, Seat, SeatId, TaskId } from '@swarmide/shared';
import { extractEffortSuffix, profileKeyOf } from '../util/model-keys';
import { roleCategoryOf } from '../util/role-category';
import { newId } from '../util/ids';
import type { KernelDatabase } from './database';

/** Opens a model segment: the span during which a seat ran one model, effort and role category. */
export function insertModelSegment(db: KernelDatabase, seat: Seat, reason: 'hire' | 'switch', startedAt: number): void {
  const { model } = seat;
  const eff = model.effort ?? extractEffortSuffix(model.modelId);
  db.run(
    'INSERT INTO seat_model_segments(id, task_id, seat_id, backend, model_id, effort, profile_key, role_category, reason, started_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
    newId('seg'),
    seat.taskId,
    seat.id,
    model.backend,
    model.modelId,
    eff,
    profileKeyOf(model.backend, model.modelId),
    roleCategoryOf(seat),
    reason,
    startedAt,
  );
}

/** Open a segment only when the model, effort or role category changes. */
export function switchModelSegment(db: KernelDatabase, seat: Seat, at: number): void {
  const { taskId, id: seatId, model } = seat;
  const eff = model.effort ?? extractEffortSuffix(model.modelId);
  const open = db.get(
    'SELECT * FROM seat_model_segments WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1',
    taskId,
    seatId,
  );
  if (
    open &&
    open.backend === model.backend &&
    open.model_id === model.modelId &&
    open.effort === eff &&
    open.role_category === roleCategoryOf(seat)
  )
    return;
  const boundary = open ? Math.max(at, Number(open.started_at)) : at;
  if (open) db.run('UPDATE seat_model_segments SET ended_at = ? WHERE id = ?', boundary, open.id);
  insertModelSegment(db, seat, 'switch', boundary);
}

/** Rewrites the open segment in place while the seat is not yet active (the hire is still being edited). */
export function retagOpenModelSegment(db: KernelDatabase, taskId: TaskId, seatId: SeatId, model: ModelRef, role: RoleCategory): void {
  const eff = model.effort ?? extractEffortSuffix(model.modelId);
  db.run(
    'UPDATE seat_model_segments SET backend = ?, model_id = ?, effort = ?, profile_key = ?, role_category = ? WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL',
    model.backend,
    model.modelId,
    eff,
    profileKeyOf(model.backend, model.modelId),
    role,
    taskId,
    seatId,
  );
}
