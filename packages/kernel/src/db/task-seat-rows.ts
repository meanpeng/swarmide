import type {
  Effort,
  PermissionProfile,
  RoleCategory,
  Seat,
  SeatCharter,
  SeatId,
  SeatLifecycle,
  SeatRuntime,
  Task,
  TaskContract,
  TaskId,
  TaskStatus,
} from '@swarmide/shared';
import { pj, type KernelDatabase, type Row } from './database';
import { eventKey, PAYLOAD_TYPE } from './payload-keys';
import { toWorktree } from './runtime-repo';

const [ISOLATED_KIND, ISOLATED_TYPE] = eventKey('system:isolated_worktree');
const [FORK_KIND, FORK_TYPE] = eventKey('system:checkpoint_fork');

/** Single SQL predicate for whether a task's lead works inside its integration worktree instead of `projectDir`. */
const ISOLATED_WORKTREE_EXISTS = `EXISTS (
  SELECT 1 FROM board_events be
  WHERE be.task_id = tasks.id AND (
    (be.kind = ? AND json_extract(be.payload_json, '$.type') = ?)
    OR (be.kind = ? AND json_extract(be.payload_json, '$.type') = ? AND IFNULL(json_extract(be.payload_json, '$.isolatedWorktree'), 1) <> 0)
  )
)`;

export const TASK_SELECT = `SELECT tasks.*, ${ISOLATED_WORKTREE_EXISTS} AS isolated_worktree FROM tasks`;
export const TASK_SELECT_PARAMS = [ISOLATED_KIND, ISOLATED_TYPE, FORK_KIND, FORK_TYPE] as const;

/** Single DB-backed predicate: whether the task's lead works inside the integration worktree instead of `projectDir`. */
export function leadUsesIntegrationWorktreeDb(db: KernelDatabase, taskId: TaskId): boolean {
  return Boolean(
    db.get(
      `SELECT 1 FROM board_events
       WHERE task_id = ? AND (
         (kind = ? AND ${PAYLOAD_TYPE} = ?)
         OR (kind = ? AND ${PAYLOAD_TYPE} = ? AND IFNULL(json_extract(payload_json, '$.isolatedWorktree'), 1) <> 0)
       )
       LIMIT 1`,
      taskId,
      ISOLATED_KIND,
      ISOLATED_TYPE,
      FORK_KIND,
      FORK_TYPE,
    ),
  );
}

export interface TaskExt {
  targetBranch: string | null;
  repoRoot: string | null;
  nonGit: boolean;
  mainDirtyAtStart: boolean;
  pauseReason: string | null;
}
export interface SeatExt {
  proposalSeq: number | null;
  frozenReason: string | null;
  crashCount: number;
}

export const emptyCharter = (): SeatCharter => ({
  responsibility: '',
  deliverables: [],
  ownedPaths: [],
  forbidden: [],
  autoApproveCommands: [],
});

export const toTask = (r: Row): Task => ({
  id: r.id,
  title: r.title,
  projectId: r.project_id ?? null,
  projectDir: r.project_dir ?? null,
  status: r.status as TaskStatus,
  contract: pj<TaskContract | null>(r.contract_json, null),
  integrationBranch: r.integration_branch ?? null,
  baseSha: r.base_sha ?? null,
  targetBranch: r.target_branch ?? null,
  isolatedWorktree: r.isolated_worktree === 1,
  leadSeatId: r.lead_seat_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** Maps a `seats` row, with its check edges and live worktree, onto the shared `Seat`. */
export function toSeat(db: KernelDatabase, r: Row): Seat {
  const checks = db
    .all('SELECT author_seat_id FROM seat_checks WHERE task_id = ? AND checker_seat_id = ?', r.task_id, r.id)
    .map((x) => x.author_seat_id as SeatId);
  const wt = db.get("SELECT * FROM worktrees WHERE task_id = ? AND seat_id = ? AND state <> 'removed'", r.task_id, r.id);
  return {
    id: r.id,
    taskId: r.task_id,
    memberId: r.member_id ?? null,
    handle: r.handle,
    role: r.role,
    roleCategory: r.role_category as RoleCategory,
    charter: pj<SeatCharter>(r.charter_json, emptyCharter()),
    model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null },
    permission: r.permission as PermissionProfile,
    access: r.access,
    ephemeral: r.ephemeral === 1,
    lifecycle: r.lifecycle as SeatLifecycle,
    runtime: r.runtime as SeatRuntime,
    checks,
    currentSessionId: r.current_session_id ?? null,
    worktree: wt ? toWorktree(wt) : null,
    lastReadSeq: r.last_read_seq ?? null,
    statusReason: r.status_reason ?? null,
    createdAt: r.created_at,
    dismissedAt: r.dismissed_at ?? null,
  };
}
