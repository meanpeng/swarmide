import {
  type AbsPath,
  type EngineSessionId,
  type EpochMs,
  type SeatRuntime,
  type TaskId,
  type TaskStatus,
  type TaskSummary,
} from '@swarmide/shared';
import { taskActivityState } from '../util/task-activity';
import { normalizeProjectDir } from '../util/paths';
import { gateTodoCondition, gateTodoKinds } from './gate-todo';
import { placeholders, type KernelDatabase, type Row } from './database';

/** Background commands of a live session; they are engine reports held in memory, not rows. */
export type BackgroundOf = (sessionId: EngineSessionId) => number | null;

const SQLITE_IN_CHUNK = 400;

function chunks<T>(items: readonly T[], size = SQLITE_IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Avatar slots of every project's members (`members.avatar_slot`, allocated at join and never reused within the
 * project). Retired members keep theirs so old messages keep their look; an active member wins a reused handle.
 */
function projectAvatarSlots(db: KernelDatabase, projectDirs: readonly string[]): Map<string, Map<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const batch of chunks(projectDirs)) {
    const rows = db.all(
      `SELECT project_dir, handle, avatar_slot FROM members WHERE project_dir IN (${placeholders(batch.length)})
       ORDER BY status = 'active', avatar_slot`,
      ...batch,
    );
    for (const m of rows) {
      const dir = String(m.project_dir);
      const slots = out.get(dir) ?? new Map<string, number>();
      out.set(dir, slots);
      slots.set(String(m.handle), Number(m.avatar_slot));
    }
  }
  return out;
}

/** A task's slots: its project's numbering, then any member seat the project roster does not know, in seat order. */
function taskAvatarSlots(projectSlots: ReadonlyMap<string, number> | undefined, memberHandles: readonly string[]): Record<string, number> {
  const slots: Record<string, number> = Object.fromEntries(projectSlots ?? []);
  let next = projectSlots ? Math.max(-1, ...projectSlots.values()) + 1 : 0;
  for (const h of memberHandles) if (!(h in slots)) slots[h] = next++;
  return slots;
}

function maxTimestamp(...values: Array<number | null | undefined>): EpochMs | null {
  let best: number | null = null;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v) && (best === null || v > best)) best = v;
  }
  return best as EpochMs | null;
}

function hydrateTaskSummaries(db: KernelDatabase, taskRows: readonly Row[], backgroundOf: BackgroundOf): TaskSummary[] {
  if (taskRows.length === 0) return [];

  const taskIds = taskRows.map((r) => r.id as TaskId);
  const memberHandlesByTask = new Map<TaskId, string[]>();
  const anyRunningByTask = new Map<TaskId, boolean>();
  const failedCountByTask = new Map<TaskId, number>();
  const seatsByTask = new Map<TaskId, Row[]>();
  const openByTask = new Map<TaskId, { open: number; verifying: number }>();
  const pendingApprovalsByTask = new Map<TaskId, number>();
  const pendingApprovalAtByTask = new Map<TaskId, number>();
  const pendingDecisionGatesByTask = new Map<TaskId, number>();
  const pendingGateAtByTask = new Map<TaskId, number>();
  const leadResultAtByTask = new Map<TaskId, number>();

  for (const batch of chunks(taskIds)) {
    const ph = placeholders(batch.length);

    // 1. Active seats ordered identically to TaskSeatRepo.listSeats (`ORDER BY created_at, id`)
    const seatRows = db.all(
      `SELECT task_id, handle, role, runtime, status_reason, current_session_id
       FROM seats
       WHERE task_id IN (${ph}) AND lifecycle = 'active'
       ORDER BY created_at, id`,
      ...batch,
    );
    for (const s of seatRows) {
      const tid = s.task_id as TaskId;
      const seats = seatsByTask.get(tid);
      if (seats) seats.push(s);
      else seatsByTask.set(tid, [s]);
      if (s.role === 'member') {
        let arr = memberHandlesByTask.get(tid);
        if (!arr) {
          arr = [];
          memberHandlesByTask.set(tid, arr);
        }
        arr.push(String(s.handle));
      }
      const rt = String(s.runtime);
      if (rt === 'running' || rt === 'queued' || rt === 'awaiting_approval') {
        anyRunningByTask.set(tid, true);
      } else if (rt === 'failed' || rt === 'quota_blocked') {
        failedCountByTask.set(tid, (failedCountByTask.get(tid) ?? 0) + 1);
      }
    }

    // 2. Pending approvals per task (hits `approvals_pending` partial index)
    const approvalRows = db.all(
      `SELECT task_id, COUNT(*) AS cnt, MAX(created_at) AS max_at
       FROM approvals
       WHERE state = 'pending' AND task_id IN (${ph})
       GROUP BY task_id`,
      ...batch,
    );
    for (const a of approvalRows) {
      const tid = a.task_id as TaskId;
      pendingApprovalsByTask.set(tid, Number(a.cnt ?? 0));
      if (a.max_at != null) pendingApprovalAtByTask.set(tid, Number(a.max_at));
    }

    // 3. Pending user-owned decision gates per task (hits `idx_gates_pending` partial index)
    const gateRows = db.all(
      `SELECT task_id, COUNT(*) AS cnt, MAX(created_at) AS max_at FROM gates g
       WHERE task_id IN (${ph}) AND status = 'pending' AND ${gateTodoCondition}
       GROUP BY task_id`,
      ...batch,
      ...gateTodoKinds,
    );
    for (const g of gateRows) {
      const tid = g.task_id as TaskId;
      pendingDecisionGatesByTask.set(tid, Number(g.cnt ?? 0));
      if (g.max_at != null) pendingGateAtByTask.set(tid, Number(g.max_at));
    }

    // 4. Open assignments of active seats
    const openRows = db.all(
      `SELECT a.task_id, COUNT(*) AS open, SUM(a.state = 'verifying') AS verifying
       FROM assignments a JOIN seats s ON s.task_id = a.task_id AND s.id = a.seat_id
       WHERE a.task_id IN (${ph}) AND s.lifecycle = 'active' AND a.state NOT IN ('accepted', 'cancelled')
       GROUP BY a.task_id`,
      ...batch,
    );
    for (const o of openRows) openByTask.set(o.task_id as TaskId, { open: Number(o.open), verifying: Number(o.verifying) });

    // 5. Latest user-facing lead turn completion (excludes [SILENT] / empty / interrupted turns, and member turns)
    const leadTurnRows = db.all(
      `SELECT ts.task_id, MAX(ts.ended_at) AS max_at
       FROM turn_summaries ts
       JOIN seats s ON s.task_id = ts.task_id AND s.id = ts.seat_id
       WHERE ts.task_id IN (${ph})
         AND s.role = 'lead'
         AND ts.ended_at IS NOT NULL
         AND (
           (ts.answer_seq IS NOT NULL AND (ts.stop_reason IS NULL OR ts.stop_reason <> 'interrupted'))
           OR (ts.stop_reason = 'error' AND s.runtime = 'failed')
         )
       GROUP BY ts.task_id`,
      ...batch,
    );
    for (const lt of leadTurnRows) {
      if (lt.max_at != null) leadResultAtByTask.set(lt.task_id as TaskId, Number(lt.max_at));
    }
  }

  // Members are keyed by the normalized project dir (see TaskSeatRepo.upsertWorkspaceMember).
  const memberDir = (r: Row) => (r.project_dir ? normalizeProjectDir(r.project_dir as AbsPath) : null);
  const slotsByProject = projectAvatarSlots(db, [...new Set(taskRows.flatMap((r) => memberDir(r) ?? []))]);
  return taskRows.map((r) => {
    const id = r.id as TaskId;
    const memberHandles = memberHandlesByTask.get(id) ?? [];
    const status = r.status as TaskStatus;
    const todoCount = (pendingApprovalsByTask.get(id) ?? 0) + (pendingDecisionGatesByTask.get(id) ?? 0);
    const seats = seatsByTask.get(id) ?? [];
    const backgroundTaskCount = seats.reduce(
      (n, s) => n + (s.current_session_id ? (backgroundOf(s.current_session_id as EngineSessionId) ?? 0) : 0),
      0,
    );
    const { open, verifying } = openByTask.get(id) ?? { open: 0, verifying: 0 };
    return {
      id,
      title: String(r.title),
      status,
      projectDir: (r.project_dir ?? null) as AbsPath | null,
      memberHandles,
      avatarSlots: taskAvatarSlots(slotsByProject.get(memberDir(r) ?? ''), memberHandles),
      anyRunning: anyRunningByTask.get(id) ?? false,
      todoCount,
      failedSeatCount: failedCountByTask.get(id) ?? 0,
      activityState: taskActivityState({
        status,
        seats: seats.map((s) => ({ runtime: s.runtime as SeatRuntime, statusReason: (s.status_reason ?? null) as string | null })),
        todoCount,
        backgroundTaskCount,
        openAssignments: open,
        verifyingAssignments: verifying,
      }),
      backgroundTaskCount,
      lastResultAt: maxTimestamp(leadResultAtByTask.get(id), pendingApprovalAtByTask.get(id), pendingGateAtByTask.get(id)),
      updatedAt: Number(r.updated_at),
    };
  });
}

/**
 * Batch-aggregated task list query replacing the historical `1 + 3T + 2N` N+1 scan.
 * Uses `idx_gates_pending` partial index for pending decision gate counts and preserves
 * exact `TaskSummary` field semantics and `updated_at DESC` ordering.
 */
export function listTaskSummaries(
  db: KernelDatabase,
  opts: { query?: string; includeArchived?: boolean },
  backgroundOf: BackgroundOf,
): TaskSummary[] {
  const includeArchived = opts.includeArchived === true;
  const q = opts.query?.trim().toLowerCase() ?? '';
  const taskRows = db.all(
    `SELECT id, title, status, project_dir, updated_at FROM tasks ${includeArchived ? '' : "WHERE status <> 'archived'"} ORDER BY updated_at DESC`,
  );

  const matched = taskRows.filter((r) => {
    if (!q) return true;
    return (
      String(r.title ?? '')
        .toLowerCase()
        .includes(q) ||
      String(r.project_dir ?? '')
        .toLowerCase()
        .includes(q)
    );
  });
  return hydrateTaskSummaries(db, matched, backgroundOf);
}

/** Single-task summary query sharing the exact aggregation semantics of `listTaskSummaries`. */
export function getTaskSummary(db: KernelDatabase, taskId: TaskId, backgroundOf: BackgroundOf): TaskSummary | null {
  const row = db.get('SELECT id, title, status, project_dir, updated_at FROM tasks WHERE id = ?', taskId);
  if (!row) return null;
  return hydrateTaskSummaries(db, [row], backgroundOf)[0] ?? null;
}
