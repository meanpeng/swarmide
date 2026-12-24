import type { AbsPath, MemberId, ProjectId, Seat, SeatId, SeatRuntime, Task, TaskId, TaskMetrics, TaskSummary } from '@swarmide/shared';
import { j, placeholders, type KernelDatabase, type Row } from './database';
import { getTaskSummary, listTaskSummaries, type BackgroundOf } from './task-list-query';
import { insertModelSegment, retagOpenModelSegment, switchModelSegment } from './seat-model-segments';
import { hasSeatBoardActivity, idleRosterCandidateIds, nonIdleRosterSeatIds, taskParticipantIds } from './seat-activity-query';
import {
  leadUsesIntegrationWorktreeDb,
  TASK_SELECT,
  TASK_SELECT_PARAMS,
  toSeat,
  toTask,
  type SeatExt,
  type TaskExt,
} from './task-seat-rows';
import { WorkspaceMemberRepo, type WorkspaceMember, type WorkspaceMemberWrite } from './workspace-member-repo';
import { roleCategoryOf } from '../util/role-category';
import { canTransitionSeatRuntime } from '../util/seat-runtime-transitions';
import { KernelError } from '../errors';

export { emptyCharter, type SeatExt, type TaskExt } from './task-seat-rows';
export type { WorkspaceMember } from './workspace-member-repo';

const PRE_ACTIVE: ReadonlySet<string> = new Set(['proposed', 'approved', 'provisioning', 'failed_provisioning']);

/**
 * Projects, tasks and seats. Row mapping, model segments, participation queries and the workspace roster live in
 * sibling modules (`task-seat-rows`, `seat-model-segments`, `seat-activity-query`, `workspace-member-repo`).
 */
export type ActivitySeat = Pick<Seat, 'id' | 'role' | 'runtime' | 'currentSessionId'>;

export class TaskSeatRepo {
  private readonly members: WorkspaceMemberRepo;

  constructor(private readonly db: KernelDatabase) {
    this.members = new WorkspaceMemberRepo(db, this);
  }

  upsertProject(id: ProjectId, rootDir: AbsPath, repoHash: string | null, now: number): ProjectId {
    const existing = this.db.get('SELECT id FROM projects WHERE root_dir = ?', rootDir);
    if (existing) {
      if (repoHash) this.db.run('UPDATE projects SET repo_hash = ? WHERE id = ?', repoHash, existing.id);
      return existing.id as ProjectId;
    }
    this.db.run('INSERT INTO projects(id, root_dir, repo_hash, created_at) VALUES (?,?,?,?)', id, rootDir, repoHash, now);
    return id;
  }

  project(id: ProjectId): { id: ProjectId; rootDir: AbsPath; repoHash: string | null } | null {
    const r = this.db.get('SELECT id, root_dir, repo_hash FROM projects WHERE id = ?', id);
    return r ? { id: r.id as ProjectId, rootDir: r.root_dir as AbsPath, repoHash: (r.repo_hash as string | null) ?? null } : null;
  }

  insertTask(t: Omit<Task, 'leadSeatId' | 'contract' | 'integrationBranch' | 'baseSha'> & { leadSeatId: SeatId }): void {
    this.db.run(
      'INSERT INTO tasks(id, title, project_id, project_dir, status, contract_json, integration_branch, base_sha, lead_seat_id, created_at, updated_at) VALUES (?,?,?,?,?,NULL,NULL,NULL,?,?,?)',
      t.id,
      t.title,
      t.projectId,
      t.projectDir,
      t.status,
      t.leadSeatId,
      t.createdAt,
      t.updatedAt,
    );
  }

  getTask(id: TaskId): Task | null {
    const r = this.db.get(`${TASK_SELECT} WHERE tasks.id = ?`, ...TASK_SELECT_PARAMS, id);
    return r ? toTask(r) : null;
  }
  leadUsesIntegrationWorktree(taskId: TaskId): boolean {
    return leadUsesIntegrationWorktreeDb(this.db, taskId);
  }
  /**
   * Members may only run as `read_only` (read access or a read-only row) or `auto_edit`. Rows written before that
   * rule (`ask`, `full_access`, or a writable row marked otherwise) are rewritten to the permission they are allowed;
   * the lead keeps the profile the user chose. Returns the member seats and workspace members that changed.
   */
  listTasks(includeArchived: boolean): Task[] {
    return this.db
      .all(
        `${TASK_SELECT} ${includeArchived ? '' : "WHERE tasks.status <> 'archived'"} ORDER BY tasks.updated_at DESC`,
        ...TASK_SELECT_PARAMS,
      )
      .map(toTask);
  }
  listTaskSummaries(opts: { query?: string; includeArchived?: boolean }, backgroundOf: BackgroundOf): TaskSummary[] {
    return listTaskSummaries(this.db, opts, backgroundOf);
  }
  getTaskSummary(taskId: TaskId, backgroundOf: BackgroundOf): TaskSummary | null {
    return getTaskSummary(this.db, taskId, backgroundOf);
  }

  /** Active seats with only what the activity projection needs (no worktree or checker reads). */
  activitySeats(taskId: TaskId): ActivitySeat[] {
    return this.db
      .all(
        "SELECT id, role, runtime, current_session_id FROM seats WHERE task_id = ? AND lifecycle = 'active' ORDER BY created_at, id",
        taskId,
      )
      .map((r) => ({ id: r.id, role: r.role, runtime: r.runtime, currentSessionId: r.current_session_id ?? null }));
  }

  countMcpCall(taskId: TaskId, knowledge: 'read' | 'write' | undefined): void {
    this.db.run(
      'UPDATE tasks SET mcp_calls = mcp_calls + 1, mcp_knowledge_reads = mcp_knowledge_reads + ?, mcp_knowledge_writes = mcp_knowledge_writes + ? WHERE id = ?',
      Number(knowledge === 'read'),
      Number(knowledge === 'write'),
      taskId,
    );
  }

  mcpCalls(taskId: TaskId): TaskMetrics['mcpCalls'] {
    const r = this.db.get('SELECT mcp_calls, mcp_knowledge_reads, mcp_knowledge_writes FROM tasks WHERE id = ?', taskId);
    return {
      total: Number(r?.mcp_calls ?? 0),
      knowledgeReads: Number(r?.mcp_knowledge_reads ?? 0),
      knowledgeWrites: Number(r?.mcp_knowledge_writes ?? 0),
    };
  }

  updateTask(id: TaskId, patch: Partial<Pick<Task, 'title' | 'status' | 'contract' | 'integrationBranch' | 'baseSha'>>, now: number): void {
    this.db.patch(
      'tasks',
      {
        updated_at: now,
        title: patch.title,
        status: patch.status,
        contract_json: patch.contract !== undefined ? (patch.contract === null ? null : j(patch.contract)) : undefined,
        integration_branch: patch.integrationBranch,
        base_sha: patch.baseSha,
      },
      'id = ?',
      id,
    );
  }

  touchTask(id: TaskId, now: number): void {
    this.db.run('UPDATE tasks SET updated_at = ? WHERE id = ?', now, id);
  }

  taskExt(id: TaskId): TaskExt {
    const r = this.db.get('SELECT target_branch, repo_root, non_git, main_dirty_at_start, pause_reason FROM tasks WHERE id = ?', id) ?? {};
    return {
      targetBranch: r.target_branch ?? null,
      repoRoot: r.repo_root ?? null,
      nonGit: r.non_git === 1,
      mainDirtyAtStart: r.main_dirty_at_start === 1,
      pauseReason: r.pause_reason ?? null,
    };
  }

  updateTaskExt(id: TaskId, patch: Partial<TaskExt>): void {
    this.db.patch(
      'tasks',
      {
        target_branch: patch.targetBranch,
        repo_root: patch.repoRoot,
        non_git: patch.nonGit === undefined ? undefined : patch.nonGit ? 1 : 0,
        main_dirty_at_start: patch.mainDirtyAtStart === undefined ? undefined : patch.mainDirtyAtStart ? 1 : 0,
        pause_reason: patch.pauseReason,
      },
      'id = ?',
      id,
    );
  }

  nonGitWriter(taskId: TaskId): SeatId | null {
    return (
      (this.db.get('SELECT non_git_writer_seat_id FROM tasks WHERE id = ?', taskId)?.non_git_writer_seat_id as SeatId | undefined) ?? null
    );
  }
  setNonGitWriter(taskId: TaskId, seatId: SeatId): void {
    this.db.run('UPDATE tasks SET non_git_writer_seat_id = ? WHERE id = ?', seatId, taskId);
  }
  clearNonGitWriter(taskId: TaskId): void {
    this.db.run('UPDATE tasks SET non_git_writer_seat_id = NULL WHERE id = ?', taskId);
  }
  liveWorkspaceTasks(projectDir: AbsPath): Task[] {
    return this.db
      .all(
        `${TASK_SELECT} WHERE tasks.project_dir = ? AND tasks.status IN ('active','paused') ORDER BY tasks.created_at`,
        ...TASK_SELECT_PARAMS,
        projectDir,
      )
      .map(toTask);
  }

  insertSeat(s: Seat, ext: { proposalSeq?: number | null; inheritedFromRoster?: boolean } = {}): void {
    const eph = s.ephemeral ? 1 : 0;
    const roleCategory = roleCategoryOf(s);
    this.db.run(
      `INSERT INTO seats(id, task_id, handle, role, role_category, charter_json, backend, model_id, effort, permission, access, ephemeral, member_id, roster_inherited, lifecycle, runtime,
         current_session_id, last_read_seq, status_reason, proposal_seq, created_at, dismissed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      s.id,
      s.taskId,
      s.handle,
      s.role,
      roleCategory,
      j(s.charter),
      s.model.backend,
      s.model.modelId,
      s.model.effort,
      s.permission,
      s.access,
      eph,
      s.memberId ?? null,
      ext.inheritedFromRoster ? 1 : 0,
      s.lifecycle,
      s.runtime,
      s.currentSessionId,
      s.lastReadSeq,
      s.statusReason,
      ext.proposalSeq ?? null,
      s.createdAt,
      s.dismissedAt,
    );
    insertModelSegment(this.db, { ...s, roleCategory }, 'hire', s.createdAt);
    this.db.changed({ kind: 'session', taskId: s.taskId, seatId: s.id });
  }
  /** Open a segment only when the model, effort or role category changes. */
  switchModelSegment(seat: Seat, at: number): void {
    switchModelSegment(this.db, seat, at);
  }

  getSeat(taskId: TaskId, seatId: SeatId): Seat | null {
    const r = this.db.get('SELECT * FROM seats WHERE task_id = ? AND id = ?', taskId, seatId);
    return r ? this.toSeat(r) : null;
  }
  findSeatAnyTask(seatId: SeatId): Seat | null {
    const r = this.db.get('SELECT * FROM seats WHERE id = ?', seatId);
    return r ? this.toSeat(r) : null;
  }
  seatsWithInFlightState(): Pick<Seat, 'id' | 'taskId' | 'currentSessionId' | 'runtime' | 'lifecycle'>[] {
    return this.db
      .all(
        `SELECT id, task_id, current_session_id, runtime, lifecycle FROM seats s
       WHERE runtime IN ('running', 'queued', 'awaiting_approval') OR lifecycle = 'provisioning'
         OR EXISTS (SELECT 1 FROM deliveries d WHERE d.task_id = s.task_id AND d.seat_id = s.id AND d.state = 'delivered')`,
      )
      .map((r) => ({ id: r.id, taskId: r.task_id, currentSessionId: r.current_session_id, runtime: r.runtime, lifecycle: r.lifecycle }));
  }

  sessionRefs(taskId: TaskId, seatIds: ReadonlySet<SeatId>): Pick<Seat, 'id' | 'currentSessionId'>[] {
    return this.db
      .all(
        'SELECT id,current_session_id FROM seats WHERE task_id=? AND id IN (SELECT value FROM json_each(?))',
        taskId,
        JSON.stringify([...seatIds]),
      )
      .map((r) => ({ id: r.id, currentSessionId: r.current_session_id }));
  }
  seatHandles(taskIds: readonly TaskId[]) {
    const groups = new Map<TaskId, Pick<Seat, 'id' | 'handle'>[]>();
    for (const row of this.db.all(
      'SELECT task_id,id,handle FROM seats WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY task_id,created_at,id',
      j(taskIds),
    )) {
      const seats = groups.get(row.task_id) ?? [];
      seats.push({ id: row.id, handle: row.handle });
      groups.set(row.task_id, seats);
    }
    return groups;
  }
  listSeats(taskId: TaskId): Seat[] {
    return this.db.all('SELECT * FROM seats WHERE task_id = ? ORDER BY created_at, id', taskId).map((r) => this.toSeat(r));
  }
  allActiveSeats(): Seat[] {
    return this.db
      .all("SELECT s.* FROM seats s JOIN tasks t ON t.id = s.task_id WHERE s.lifecycle = 'active' AND t.status IN ('active','paused')")
      .map((r) => this.toSeat(r));
  }
  drainCandidateSeats(): Array<{ seat: Seat; firstPendingAt: number | null }> {
    const rows = this.db.all(
      `SELECT s.*,
        (SELECT MIN(be.created_at)
         FROM deliveries d
         JOIN board_events be ON be.task_id = d.task_id AND be.seq = d.seq
         WHERE d.task_id = s.task_id AND d.seat_id = s.id AND d.state = 'pending'
           AND (t.status <> 'completed' OR be.kind = 'user_message')) AS first_pending_at
       FROM seats s
       JOIN tasks t ON t.id = s.task_id
       WHERE s.lifecycle = 'active'
         AND (t.status IN ('active', 'paused') OR (t.status = 'completed' AND s.id = t.lead_seat_id))
         AND (
           (s.runtime = 'queued' AND t.status <> 'completed')
           OR EXISTS (
             SELECT 1 FROM deliveries d JOIN board_events be ON be.task_id = d.task_id AND be.seq = d.seq
             WHERE d.task_id = s.task_id AND d.seat_id = s.id AND d.state = 'pending'
               AND (t.status <> 'completed' OR be.kind = 'user_message')
           )
           OR EXISTS (SELECT 1 FROM queued_messages q WHERE q.task_id = s.task_id AND q.seat_id = s.id)
         )`,
    );
    return rows.map((r) => ({
      seat: this.toSeat(r),
      firstPendingAt: r.first_pending_at == null ? null : Number(r.first_pending_at),
    }));
  }
  seatByHandle(taskId: TaskId, handle: string): Seat | null {
    const r = this.db.get("SELECT * FROM seats WHERE task_id = ? AND handle = ? AND lifecycle <> 'dismissed'", taskId, handle);
    return r ? this.toSeat(r) : null;
  }

  /** The single seat write; a runtime change must be legal (`util/seat-runtime-transitions`). */
  updateSeat(
    taskId: TaskId,
    seatId: SeatId,
    patch: Partial<Omit<Seat, 'id' | 'taskId' | 'role' | 'checks' | 'worktree' | 'createdAt'>>,
  ): void {
    if (patch.runtime !== undefined) {
      const from = this.db.get('SELECT runtime FROM seats WHERE task_id = ? AND id = ?', taskId, seatId)?.runtime as
        | SeatRuntime
        | undefined;
      if (from && !canTransitionSeatRuntime(from, patch.runtime))
        throw new KernelError('conflict', `成员 ${seatId} 的运行状态不能从 ${from} 变为 ${patch.runtime}`);
    }
    const cols: Record<string, unknown> = {
      handle: patch.handle,
      role_category: patch.roleCategory,
      lifecycle: patch.lifecycle,
      runtime: patch.runtime,
      status_reason: patch.statusReason,
      current_session_id: patch.currentSessionId,
      last_read_seq: patch.lastReadSeq,
      permission: patch.permission,
      access: patch.access,
      ephemeral: patch.ephemeral === undefined ? undefined : patch.ephemeral ? 1 : 0,
      member_id: patch.memberId,
      dismissed_at: patch.dismissedAt,
      charter_json: patch.charter !== undefined ? j(patch.charter) : undefined,
    };
    if (patch.model !== undefined) {
      cols.backend = patch.model.backend;
      cols.model_id = patch.model.modelId;
      cols.effort = patch.model.effort;
    }
    if (patch.model || patch.roleCategory || patch.access) {
      const seat = this.getSeat(taskId, seatId);
      if (seat && PRE_ACTIVE.has(seat.lifecycle)) {
        const role = roleCategoryOf({
          ...seat,
          roleCategory: patch.roleCategory ?? seat.roleCategory,
          access: patch.access ?? seat.access,
        });
        retagOpenModelSegment(this.db, taskId, seatId, patch.model ?? seat.model, role);
      }
    }
    this.db.patch('seats', cols, 'task_id = ? AND id = ?', taskId, seatId);
    if (patch.currentSessionId !== undefined) this.db.changed({ kind: 'session', taskId, seatId });
  }

  renameSeatDisplay(seatIds: readonly SeatId[], handle: string): void {
    if (!seatIds.length) return;
    this.db.run(`UPDATE seats SET handle = ? WHERE id IN (${placeholders(seatIds.length)})`, handle, ...seatIds);
  }

  seatExt(taskId: TaskId, seatId: SeatId): SeatExt {
    const r = this.db.get('SELECT proposal_seq, frozen_reason, crash_count FROM seats WHERE task_id = ? AND id = ?', taskId, seatId) ?? {};
    return { proposalSeq: r.proposal_seq ?? null, frozenReason: r.frozen_reason ?? null, crashCount: Number(r.crash_count ?? 0) };
  }

  updateSeatExt(taskId: TaskId, seatId: SeatId, patch: Partial<SeatExt>): void {
    this.db.patch(
      'seats',
      { proposal_seq: patch.proposalSeq, frozen_reason: patch.frozenReason, crash_count: patch.crashCount },
      'task_id = ? AND id = ?',
      taskId,
      seatId,
    );
  }

  isInheritedRosterSeat(taskId: TaskId, seatId: SeatId): boolean {
    return this.db.get('SELECT roster_inherited FROM seats WHERE task_id = ? AND id = ?', taskId, seatId)?.roster_inherited === 1;
  }

  setSuppressRosterRefill(taskId: TaskId, seatId: SeatId, suppress: boolean): void {
    this.db.run('UPDATE seats SET suppress_roster_refill = ? WHERE task_id = ? AND id = ?', suppress ? 1 : 0, taskId, seatId);
  }
  isRosterRefillSuppressed(taskId: TaskId, memberId: MemberId): boolean {
    return Boolean(
      this.db.get(
        "SELECT 1 FROM seats WHERE task_id = ? AND member_id = ? AND lifecycle = 'dismissed' AND suppress_roster_refill = 1 LIMIT 1",
        taskId,
        memberId,
      ),
    );
  }
  taskParticipantIds(taskId: TaskId): Set<SeatId> {
    return taskParticipantIds(this.db, taskId);
  }
  hasSeatBoardActivity(taskId: TaskId, seatId: SeatId): boolean {
    return hasSeatBoardActivity(this.db, taskId, seatId);
  }
  /** Cheap seat-level prefilter for inherited roster seats eligible to be idle. */
  idleRosterCandidateIds(taskId: TaskId): SeatId[] {
    return idleRosterCandidateIds(this.db, taskId);
  }
  /** Non-idle seats among `candidates`, in constant SQL queries (see `seat-activity-query`). */
  nonIdleRosterSeatIds(taskId: TaskId, candidates: readonly SeatId[]): Set<SeatId> {
    return nonIdleRosterSeatIds(this.db, taskId, candidates);
  }

  setChecks(taskId: TaskId, checker: SeatId, authors: SeatId[]): void {
    this.db.run('DELETE FROM seat_checks WHERE task_id = ? AND checker_seat_id = ?', taskId, checker);
    this.addChecks(taskId, checker, authors);
  }
  addChecks(taskId: TaskId, checker: SeatId, authors: SeatId[]): void {
    for (const a of authors)
      this.db.run('INSERT OR IGNORE INTO seat_checks(task_id, checker_seat_id, author_seat_id) VALUES (?,?,?)', taskId, checker, a);
  }
  clearChecksOf(taskId: TaskId, seatId: SeatId): SeatId[] {
    const affected = this.db
      .all(
        'SELECT DISTINCT checker_seat_id FROM seat_checks WHERE task_id = ? AND author_seat_id = ? AND checker_seat_id <> ?',
        taskId,
        seatId,
        seatId,
      )
      .map((r) => r.checker_seat_id as SeatId);
    this.db.run('DELETE FROM seat_checks WHERE task_id = ? AND (checker_seat_id = ? OR author_seat_id = ?)', taskId, seatId, seatId);
    return affected;
  }
  checkersOf(taskId: TaskId, author: SeatId): SeatId[] {
    return this.db
      .all('SELECT checker_seat_id FROM seat_checks WHERE task_id = ? AND author_seat_id = ?', taskId, author)
      .map((r) => r.checker_seat_id as SeatId);
  }

  // Workspace roster: implemented by `WorkspaceMemberRepo` (call sites still reach it through `store.tasks`).
  workspaceMembers(projectDir: AbsPath): WorkspaceMember[] {
    return this.members.workspaceMembers(projectDir);
  }
  workspaceMember(id: MemberId | null | undefined): WorkspaceMember | null {
    return this.members.workspaceMember(id);
  }
  upsertWorkspaceMember(member: WorkspaceMemberWrite, now: number): MemberId {
    return this.members.upsertWorkspaceMember(member, now);
  }
  workspaceHandleInUse(projectDir: AbsPath, handle: string, exceptSeatId?: SeatId): boolean {
    return this.members.workspaceHandleInUse(projectDir, handle, exceptSeatId);
  }
  renameWorkspaceMember(member: WorkspaceMember, newHandle: string, now: number): void {
    this.members.renameWorkspaceMember(member, newHandle, now);
  }
  retireWorkspaceMember(memberId: MemberId, now: number): void {
    this.members.retireWorkspaceMember(memberId, now);
  }
  mergeWorkspaceMemberChecks(sourceId: MemberId, targetId: MemberId, now: number): void {
    this.members.mergeWorkspaceMemberChecks(sourceId, targetId, now);
  }

  activeSeatsForMember(memberId: MemberId | null | undefined): Seat[] {
    if (!memberId) return [];
    return this.db
      .all(
        `SELECT s.* FROM seats s JOIN tasks t ON t.id = s.task_id
       WHERE s.member_id = ? AND s.lifecycle NOT IN ('dismissed','proposed') AND t.status IN ('active','paused')
       ORDER BY t.created_at, s.created_at`,
        memberId,
      )
      .map((row) => this.toSeat(row));
  }

  seatForMember(taskId: TaskId, memberId: MemberId | null | undefined): Seat | null {
    if (!memberId) return null;
    const row = this.db.get("SELECT * FROM seats WHERE task_id = ? AND member_id = ? AND lifecycle <> 'dismissed'", taskId, memberId);
    return row ? this.toSeat(row) : null;
  }

  private toSeat(r: Row): Seat {
    return toSeat(this.db, r);
  }
}
