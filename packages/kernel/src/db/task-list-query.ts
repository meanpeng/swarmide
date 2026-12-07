import { DECISION_GATE_KINDS, type AbsPath, type TaskId, type TaskStatus, type TaskSummary } from '@swarmide/shared';
import { placeholders, type KernelDatabase, type Row } from './database';

const SQLITE_IN_CHUNK = 400;

function chunks<T>(items: readonly T[], size = SQLITE_IN_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function hydrateTaskSummaries(db: KernelDatabase, taskRows: readonly Row[]): TaskSummary[] {
  if (taskRows.length === 0) return [];

  const taskIds = taskRows.map((r) => r.id as TaskId);
  const memberHandlesByTask = new Map<TaskId, string[]>();
  const anyRunningByTask = new Map<TaskId, boolean>();
  const failedCountByTask = new Map<TaskId, number>();
  const pendingApprovalsByTask = new Map<TaskId, number>();
  const pendingDecisionGatesByTask = new Map<TaskId, number>();

  for (const batch of chunks(taskIds)) {
    const ph = placeholders(batch.length);

    // 1. Active seats ordered identically to TaskSeatRepo.listSeats (`ORDER BY created_at, id`)
    const seatRows = db.all(
      `SELECT task_id, handle, role, runtime
       FROM seats
       WHERE task_id IN (${ph}) AND lifecycle = 'active'
       ORDER BY created_at, id`,
      ...batch,
    );
    for (const s of seatRows) {
      const tid = s.task_id as TaskId;
      if (s.role === 'member') {
        let arr = memberHandlesByTask.get(tid);
        if (!arr) { arr = []; memberHandlesByTask.set(tid, arr); }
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
      `SELECT task_id, COUNT(*) AS cnt
       FROM approvals
       WHERE state = 'pending' AND task_id IN (${ph})
       GROUP BY task_id`,
      ...batch,
    );
    for (const a of approvalRows) {
      pendingApprovalsByTask.set(a.task_id as TaskId, Number(a.cnt ?? 0));
    }

    // 3. Pending user-owned decision gates per task (hits `idx_gates_pending` partial index)
    if (DECISION_GATE_KINDS.length > 0) {
      const gateRows = db.all(
        `SELECT task_id, COUNT(*) AS cnt
         FROM gates
         WHERE task_id IN (${ph})
           AND status = 'pending'
           AND kind IN (${placeholders(DECISION_GATE_KINDS.length)})
           AND owner = 'user'
         GROUP BY task_id`,
        ...batch,
        ...DECISION_GATE_KINDS,
      );
      for (const g of gateRows) {
        pendingDecisionGatesByTask.set(g.task_id as TaskId, Number(g.cnt ?? 0));
      }
    }
  }

  return taskRows.map((r) => {
    const id = r.id as TaskId;
    return {
      id,
      title: String(r.title),
      status: r.status as TaskStatus,
      projectDir: (r.project_dir ?? null) as AbsPath | null,
      memberHandles: memberHandlesByTask.get(id) ?? [],
      anyRunning: anyRunningByTask.get(id) ?? false,
      // Same rule as AttentionItem.countsAsTodo: pending approvals + user-owned decision gates.
      todoCount: (pendingApprovalsByTask.get(id) ?? 0) + (pendingDecisionGatesByTask.get(id) ?? 0),
      failedSeatCount: failedCountByTask.get(id) ?? 0,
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
  opts: { query?: string; includeArchived?: boolean } = {},
): TaskSummary[] {
  const includeArchived = opts.includeArchived === true;
  const q = opts.query?.trim().toLowerCase() ?? '';
  const taskRows = db.all(
    `SELECT id, title, status, project_dir, updated_at FROM tasks ${includeArchived ? '' : "WHERE status <> 'archived'"} ORDER BY updated_at DESC`,
  );

  const matched = taskRows.filter((r) => {
    if (!q) return true;
    return String(r.title ?? '').toLowerCase().includes(q)
      || String(r.project_dir ?? '').toLowerCase().includes(q);
  });
  return hydrateTaskSummaries(db, matched);
}

/** Single-task summary query sharing the exact aggregation semantics of `listTaskSummaries`. */
export function getTaskSummary(db: KernelDatabase, taskId: TaskId): TaskSummary | null {
  const row = db.get('SELECT id, title, status, project_dir, updated_at FROM tasks WHERE id = ?', taskId);
  if (!row) return null;
  return hydrateTaskSummaries(db, [row])[0] ?? null;
}
