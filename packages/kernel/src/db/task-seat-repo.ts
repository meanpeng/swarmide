import type {
  AbsPath, Effort, MemberId, ModelRef, PermissionProfile, ProjectId, Seat, SeatCharter, SeatId, SeatLifecycle, SeatRuntime, Task, TaskContract, TaskId, TaskMetrics, TaskStatus, TaskSummary,
} from '@swarmide/shared';
import { j, pj, placeholders, type KernelDatabase, type Row } from './database';
import { toWorktree } from './runtime-repo';
import { getTaskSummary, listTaskSummaries } from './task-list-query';
import { extractEffortSuffix, profileKeyOf } from '../util/model-keys';
import { roleCategoryOf } from '../util/role-category';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { normalizeProjectDir } from '../util/paths';

const PRE_ACTIVE: ReadonlySet<string> = new Set(['proposed', 'approved', 'provisioning', 'failed_provisioning']);

export interface TaskExt {
  targetBranch: string | null; repoRoot: string | null; nonGit: boolean;
  mainDirtyAtStart: boolean; pingpongCount: number; stallStage: number; pauseReason: string | null;
}
export interface SeatExt { proposalSeq: number | null; frozenReason: string | null; crashCount: number; }
export interface WorkspaceMember {
  id: MemberId; projectDir: AbsPath; repoKey: string | null; handle: string; charter: SeatCharter; model: ModelRef;
  permission: PermissionProfile; access: Seat['access'];
  checksHandles: string[]; createdAt: number; updatedAt: number;
}

type WorkspaceMemberWrite = Omit<WorkspaceMember, 'id' | 'repoKey' | 'createdAt' | 'updatedAt'>
  & { id?: MemberId; repoKey?: string | null }
  & ({ sourceTaskId: TaskId; sourceSeatId: SeatId } | { sourceTaskId?: never; sourceSeatId?: never });

export const emptyCharter = (): SeatCharter => ({ responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] });

const toTask = (r: Row): Task => ({
  id: r.id, title: r.title, projectId: r.project_id ?? null, projectDir: r.project_dir ?? null, status: r.status as TaskStatus,
  contract: pj<TaskContract | null>(r.contract_json, null), integrationBranch: r.integration_branch ?? null, baseSha: r.base_sha ?? null,
  leadSeatId: r.lead_seat_id, createdAt: r.created_at, updatedAt: r.updated_at,
});

export class TaskSeatRepo {
  constructor(private readonly db: KernelDatabase) {}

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
      t.id, t.title, t.projectId, t.projectDir, t.status, t.leadSeatId, t.createdAt, t.updatedAt,
    );
  }

  getTask(id: TaskId): Task | null { const r = this.db.get('SELECT * FROM tasks WHERE id = ?', id); return r ? toTask(r) : null; }
  listTasks(includeArchived: boolean): Task[] {
    return this.db.all(`SELECT * FROM tasks ${includeArchived ? '' : "WHERE status <> 'archived'"} ORDER BY updated_at DESC`).map(toTask);
  }
  listTaskSummaries(opts: { query?: string; includeArchived?: boolean } = {}): TaskSummary[] {
    return listTaskSummaries(this.db, opts);
  }
  getTaskSummary(taskId: TaskId): TaskSummary | null {
    return getTaskSummary(this.db, taskId);
  }

  countMcpCall(taskId: TaskId, knowledge: 'read' | 'write' | undefined): void {
    this.db.run(
      'UPDATE tasks SET mcp_calls = mcp_calls + 1, mcp_knowledge_reads = mcp_knowledge_reads + ?, mcp_knowledge_writes = mcp_knowledge_writes + ? WHERE id = ?',
      Number(knowledge === 'read'), Number(knowledge === 'write'), taskId,
    );
  }

  mcpCalls(taskId: TaskId): TaskMetrics['mcpCalls'] {
    const r = this.db.get('SELECT mcp_calls, mcp_knowledge_reads, mcp_knowledge_writes FROM tasks WHERE id = ?', taskId);
    return { total: Number(r?.mcp_calls ?? 0), knowledgeReads: Number(r?.mcp_knowledge_reads ?? 0), knowledgeWrites: Number(r?.mcp_knowledge_writes ?? 0) };
  }

  updateTask(id: TaskId, patch: Partial<Pick<Task, 'title' | 'status' | 'contract' | 'integrationBranch' | 'baseSha'>>, now: number): void {
    this.db.patch('tasks', {
      updated_at: now, title: patch.title, status: patch.status,
      contract_json: patch.contract !== undefined ? (patch.contract === null ? null : j(patch.contract)) : undefined,
      integration_branch: patch.integrationBranch, base_sha: patch.baseSha,
    }, 'id = ?', id);
  }

  touchTask(id: TaskId, now: number): void { this.db.run('UPDATE tasks SET updated_at = ? WHERE id = ?', now, id); }

  taskExt(id: TaskId): TaskExt {
    const r = this.db.get('SELECT target_branch, repo_root, non_git, main_dirty_at_start, pingpong_count, stall_stage, pause_reason FROM tasks WHERE id = ?', id) ?? {};
    return {
      targetBranch: r.target_branch ?? null, repoRoot: r.repo_root ?? null, nonGit: r.non_git === 1,
      mainDirtyAtStart: r.main_dirty_at_start === 1, pingpongCount: Number(r.pingpong_count ?? 0),
      stallStage: Number(r.stall_stage ?? 0), pauseReason: r.pause_reason ?? null,
    };
  }

  updateTaskExt(id: TaskId, patch: Partial<TaskExt>): void {
    this.db.patch('tasks', {
      target_branch: patch.targetBranch, repo_root: patch.repoRoot,
      non_git: patch.nonGit === undefined ? undefined : patch.nonGit ? 1 : 0,
      main_dirty_at_start: patch.mainDirtyAtStart === undefined ? undefined : patch.mainDirtyAtStart ? 1 : 0,
      pingpong_count: patch.pingpongCount, stall_stage: patch.stallStage, pause_reason: patch.pauseReason,
    }, 'id = ?', id);
  }

  nonGitWriter(taskId: TaskId): SeatId | null { return (this.db.get('SELECT non_git_writer_seat_id FROM tasks WHERE id = ?', taskId)?.non_git_writer_seat_id as SeatId | undefined) ?? null; }
  setNonGitWriter(taskId: TaskId, seatId: SeatId): void { this.db.run('UPDATE tasks SET non_git_writer_seat_id = ? WHERE id = ?', seatId, taskId); }
  clearNonGitWriter(taskId: TaskId): void { this.db.run('UPDATE tasks SET non_git_writer_seat_id = NULL WHERE id = ?', taskId); }
  liveWorkspaceTasks(projectDir: AbsPath): Task[] {
    return this.db.all("SELECT * FROM tasks WHERE project_dir = ? AND status IN ('active','paused') ORDER BY created_at", projectDir).map(toTask);
  }

  private insertModelSegment(seat: Seat, reason: 'hire' | 'switch', startedAt: number): void {
    const { model } = seat;
    const eff = model.effort ?? extractEffortSuffix(model.modelId);
    this.db.run(
      'INSERT INTO seat_model_segments(id, task_id, seat_id, backend, model_id, effort, profile_key, role_category, reason, started_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      newId('seg'), seat.taskId, seat.id, model.backend, model.modelId, eff, profileKeyOf(model.backend, model.modelId), roleCategoryOf(seat), reason, startedAt,
    );
  }

  insertSeat(s: Seat, ext: { proposalSeq?: number | null; inheritedFromRoster?: boolean } = {}): void {
    const eph = s.ephemeral ? 1 : 0;
    this.db.run(
      `INSERT INTO seats(id, task_id, handle, role, charter_json, backend, model_id, effort, permission, access, ephemeral, member_id, roster_inherited, lifecycle, runtime,
         current_session_id, last_read_seq, status_reason, proposal_seq, created_at, dismissed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      s.id, s.taskId, s.handle, s.role, j(s.charter), s.model.backend, s.model.modelId, s.model.effort, s.permission, s.access, eph, s.memberId ?? null, ext.inheritedFromRoster ? 1 : 0,
      s.lifecycle, s.runtime, s.currentSessionId, s.lastReadSeq, s.statusReason, ext.proposalSeq ?? null, s.createdAt, s.dismissedAt,
    );
    this.insertModelSegment(s, 'hire', s.createdAt);
  }

  /** Open a segment only when the model, effort or role category changes. */
  switchModelSegment(seat: Seat, at: number): void {
    const { taskId, id: seatId, model } = seat;
    const eff = model.effort ?? extractEffortSuffix(model.modelId);
    const open = this.db.get('SELECT * FROM seat_model_segments WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1', taskId, seatId);
    if (open && open.backend === model.backend && open.model_id === model.modelId && open.effort === eff && open.role_category === roleCategoryOf(seat)) return;
    const boundary = open ? Math.max(at, Number(open.started_at)) : at;
    if (open) this.db.run('UPDATE seat_model_segments SET ended_at = ? WHERE id = ?', boundary, open.id);
    this.insertModelSegment(seat, 'switch', boundary);
  }

  getSeat(taskId: TaskId, seatId: SeatId): Seat | null { const r = this.db.get('SELECT * FROM seats WHERE task_id = ? AND id = ?', taskId, seatId); return r ? this.toSeat(r) : null; }
  findSeatAnyTask(seatId: SeatId): Seat | null { const r = this.db.get('SELECT * FROM seats WHERE id = ?', seatId); return r ? this.toSeat(r) : null; }
  seatsWithInFlightState(): Pick<Seat, 'id' | 'taskId' | 'currentSessionId' | 'runtime' | 'lifecycle'>[] {
    return this.db.all(
      `SELECT id, task_id, current_session_id, runtime, lifecycle FROM seats s
       WHERE runtime IN ('running', 'queued', 'awaiting_approval') OR lifecycle = 'provisioning'
         OR EXISTS (SELECT 1 FROM deliveries d WHERE d.task_id = s.task_id AND d.seat_id = s.id AND d.state = 'delivered')`,
    ).map((r) => ({ id: r.id, taskId: r.task_id, currentSessionId: r.current_session_id, runtime: r.runtime, lifecycle: r.lifecycle }));
  }

  listSeats(taskId: TaskId): Seat[] { return this.db.all('SELECT * FROM seats WHERE task_id = ? ORDER BY created_at, id', taskId).map((r) => this.toSeat(r)); }
  allActiveSeats(): Seat[] { return this.db.all("SELECT s.* FROM seats s JOIN tasks t ON t.id = s.task_id WHERE s.lifecycle = 'active' AND t.status IN ('active','paused')").map((r) => this.toSeat(r)); }
  drainCandidateSeats(): Array<{ seat: Seat; firstPendingAt: number | null }> {
    const rows = this.db.all(
      `SELECT s.*,
        (SELECT MIN(be.created_at)
         FROM deliveries d
         JOIN board_events be ON be.task_id = d.task_id AND be.seq = d.seq
         WHERE d.task_id = s.task_id AND d.seat_id = s.id AND d.state = 'pending') AS first_pending_at
       FROM seats s
       JOIN tasks t ON t.id = s.task_id
       WHERE s.lifecycle = 'active'
         AND t.status IN ('active', 'paused')
         AND (
           s.runtime = 'queued'
           OR EXISTS (SELECT 1 FROM deliveries d WHERE d.task_id = s.task_id AND d.seat_id = s.id AND d.state = 'pending')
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

  updateSeat(
    taskId: TaskId, seatId: SeatId,
    patch: Partial<Pick<Seat, 'handle' | 'lifecycle' | 'runtime' | 'statusReason' | 'currentSessionId' | 'lastReadSeq' | 'model' | 'permission' | 'access' | 'ephemeral' | 'memberId' | 'dismissedAt' | 'charter'>>,
  ): void {
    const cols: Record<string, unknown> = {
      handle: patch.handle, lifecycle: patch.lifecycle, runtime: patch.runtime, status_reason: patch.statusReason,
      current_session_id: patch.currentSessionId, last_read_seq: patch.lastReadSeq, permission: patch.permission,
      access: patch.access, ephemeral: patch.ephemeral === undefined ? undefined : patch.ephemeral ? 1 : 0,
      member_id: patch.memberId, dismissed_at: patch.dismissedAt,
      charter_json: patch.charter !== undefined ? j(patch.charter) : undefined,
    };
    if (patch.model !== undefined) {
      cols.backend = patch.model.backend; cols.model_id = patch.model.modelId; cols.effort = patch.model.effort;
    }
    if (patch.model || patch.charter || patch.access || patch.handle) {
      const seat = this.getSeat(taskId, seatId);
      if (seat && PRE_ACTIVE.has(seat.lifecycle)) {
        const model = patch.model ?? seat.model;
        const eff = model.effort ?? extractEffortSuffix(model.modelId);
        const role = roleCategoryOf({ ...seat, charter: patch.charter ?? seat.charter, access: patch.access ?? seat.access, handle: patch.handle ?? seat.handle });
        this.db.run('UPDATE seat_model_segments SET backend = ?, model_id = ?, effort = ?, profile_key = ?, role_category = ? WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL',
          model.backend, model.modelId, eff, profileKeyOf(model.backend, model.modelId), role, taskId, seatId);
      }
    }
    this.db.patch('seats', cols, 'task_id = ? AND id = ?', taskId, seatId);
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
    this.db.patch('seats', { proposal_seq: patch.proposalSeq, frozen_reason: patch.frozenReason, crash_count: patch.crashCount }, 'task_id = ? AND id = ?', taskId, seatId);
  }

  isInheritedRosterSeat(taskId: TaskId, seatId: SeatId): boolean {
    return this.db.get('SELECT roster_inherited FROM seats WHERE task_id = ? AND id = ?', taskId, seatId)?.roster_inherited === 1;
  }

  setSuppressRosterRefill(taskId: TaskId, seatId: SeatId, suppress: boolean): void {
    this.db.run('UPDATE seats SET suppress_roster_refill = ? WHERE task_id = ? AND id = ?', suppress ? 1 : 0, taskId, seatId);
  }
  isRosterRefillSuppressed(taskId: TaskId, memberId: MemberId): boolean {
    return Boolean(this.db.get(
      "SELECT 1 FROM seats WHERE task_id = ? AND member_id = ? AND lifecycle = 'dismissed' AND suppress_roster_refill = 1 LIMIT 1",
      taskId, memberId,
    ));
  }
  taskParticipantIds(taskId: TaskId): Set<SeatId> {
    const rows = this.db.all(
      `SELECT seat_id FROM assignments WHERE task_id = ?
       UNION SELECT checker_seat_id AS seat_id FROM assignment_checkers WHERE task_id = ?
       UNION SELECT checker_seat_id AS seat_id FROM review_verdicts WHERE task_id = ?
       UNION SELECT d.seat_id FROM deliveries d JOIN board_events e ON e.task_id = d.task_id AND e.seq = d.seq
         WHERE d.task_id = ? AND e.kind = 'review_request'
       UNION SELECT from_seat_id AS seat_id FROM board_events
         WHERE task_id = ? AND from_kind = 'seat' AND kind = 'agent_message' AND trim(body) <> ''`,
      taskId, taskId, taskId, taskId, taskId,
    );
    return new Set(rows.map((row) => row.seat_id as SeatId));
  }
  hasSeatBoardActivity(taskId: TaskId, seatId: SeatId): boolean {
    return Boolean(this.db.get(
      `SELECT 1 FROM board_events e WHERE e.task_id = ? AND (
        e.from_seat_id = ?
        OR EXISTS (SELECT 1 FROM deliveries d WHERE d.task_id = e.task_id AND d.seq = e.seq AND d.seat_id = ?)
        OR EXISTS (SELECT 1 FROM board_mentions m WHERE m.task_id = e.task_id AND m.seq = e.seq AND m.seat_id = ?)
        OR (e.kind NOT IN ('agent_message', 'user_message') AND EXISTS (SELECT 1 FROM json_tree(e.payload_json) j WHERE j.value = ?))
        OR (e.kind = 'gate' AND EXISTS (
          SELECT 1 FROM gates g, json_tree(g.state_json) j WHERE g.task_id = e.task_id AND g.seq = e.seq AND j.value = ?
        ))
      ) LIMIT 1`,
      taskId, seatId, seatId, seatId, seatId, seatId,
    ));
  }

  /** Cheap seat-level prefilter for inherited roster seats eligible to be idle. */
  idleRosterCandidateIds(taskId: TaskId): SeatId[] {
    return this.db.all(
      `SELECT id FROM seats
       WHERE task_id = ?
         AND role = 'member'
         AND lifecycle = 'active'
         AND runtime = 'idle'
         AND current_session_id IS NULL
         AND roster_inherited = 1
       ORDER BY created_at, id`,
      taskId,
    ).map((r) => r.id as SeatId);
  }

  /**
   * Batch-evaluate non-idle seat IDs among `candidates` in constant SQL queries (no per-seat N+1),
   * matching `SeatOps.idleRosterSeatReason` semantics including `board_mentions` and non-message payloads.
   */
  nonIdleRosterSeatIds(taskId: TaskId, candidates: readonly SeatId[]): Set<SeatId> {
    const busy = new Set<SeatId>();
    if (!candidates.length) return busy;
    const candidateSet = new Set<SeatId>(candidates);

    // 1. Non-board tables (single UNION query for the task)
    const nonBoardRows = this.db.all(
      `SELECT seat_id FROM engine_sessions WHERE task_id = ?
       UNION SELECT seat_id FROM worktrees WHERE task_id = ? AND seat_id IS NOT NULL AND state <> 'removed'
       UNION SELECT checker_seat_id AS seat_id FROM review_verdicts WHERE task_id = ?
       UNION SELECT seat_id FROM assignments WHERE task_id = ?
       UNION SELECT checker_seat_id AS seat_id FROM assignment_checkers WHERE task_id = ?
       UNION SELECT seat_id FROM queued_messages WHERE task_id = ?
       UNION SELECT seat_id FROM approvals WHERE task_id = ? AND state = 'pending'`,
      taskId, taskId, taskId, taskId, taskId, taskId, taskId,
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
      const boardRows = this.db.all(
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
        taskId, taskId, taskId, taskId, ...chunk, taskId, ...chunk,
      );
      for (const r of boardRows) {
        const sid = r.seat_id as SeatId;
        if (candidateSet.has(sid)) busy.add(sid);
      }
    }
    return busy;
  }

  setChecks(taskId: TaskId, checker: SeatId, authors: SeatId[]): void {
    this.db.run('DELETE FROM seat_checks WHERE task_id = ? AND checker_seat_id = ?', taskId, checker);
    this.addChecks(taskId, checker, authors);
  }
  addChecks(taskId: TaskId, checker: SeatId, authors: SeatId[]): void {
    for (const a of authors) this.db.run('INSERT OR IGNORE INTO seat_checks(task_id, checker_seat_id, author_seat_id) VALUES (?,?,?)', taskId, checker, a);
  }
  clearChecksOf(taskId: TaskId, seatId: SeatId): SeatId[] {
    const affected = this.db.all('SELECT DISTINCT checker_seat_id FROM seat_checks WHERE task_id = ? AND author_seat_id = ? AND checker_seat_id <> ?', taskId, seatId, seatId).map((r) => r.checker_seat_id as SeatId);
    this.db.run('DELETE FROM seat_checks WHERE task_id = ? AND (checker_seat_id = ? OR author_seat_id = ?)', taskId, seatId, seatId);
    return affected;
  }
  checkersOf(taskId: TaskId, author: SeatId): SeatId[] {
    return this.db.all('SELECT checker_seat_id FROM seat_checks WHERE task_id = ? AND author_seat_id = ?', taskId, author).map((r) => r.checker_seat_id as SeatId);
  }

  workspaceMembers(projectDir: AbsPath): WorkspaceMember[] {
    const rows = this.db.all("SELECT * FROM members WHERE project_dir = ? AND status = 'active' ORDER BY created_at, rowid", normalizeProjectDir(projectDir));
    const onRoster = new Set(rows.map((row) => String(row.handle)));
    return rows.map((row) => this.toMember(row, onRoster));
  }

  workspaceMember(id: MemberId | null | undefined): WorkspaceMember | null {
    if (!id) return null;
    const row = this.db.get("SELECT * FROM members WHERE id = ? AND status = 'active'", id);
    if (!row) return null;
    const onRoster = new Set(this.db.all("SELECT handle FROM members WHERE project_dir = ? AND status = 'active'", row.project_dir).map((m) => String(m.handle)));
    return this.toMember(row, onRoster);
  }

  private toMember(row: Row, onRoster: ReadonlySet<string>): WorkspaceMember {
    return {
      id: row.id, projectDir: row.project_dir, repoKey: row.repo_key, handle: row.handle,
      charter: pj<SeatCharter>(row.charter_json, emptyCharter()),
      model: { backend: row.backend, modelId: row.model_id, effort: (row.effort ?? null) as Effort | null },
      permission: row.permission as PermissionProfile, access: row.access,
      checksHandles: pj<string[]>(row.checks_json, []).filter((handle) => handle !== row.handle && onRoster.has(handle)),
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  upsertWorkspaceMember(member: WorkspaceMemberWrite, now: number): MemberId {
    return this.db.tx(() => {
      const projectDir = normalizeProjectDir(member.projectDir);
      const source = member.sourceTaskId ? this.getSeat(member.sourceTaskId, member.sourceSeatId) : null;
      if (member.sourceTaskId) {
        const sourceDir = this.getTask(member.sourceTaskId)?.projectDir;
        if (!source || source.role !== 'member' || source.ephemeral || source.lifecycle === 'dismissed'
            || source.handle !== member.handle || !sourceDir || normalizeProjectDir(sourceDir) !== projectDir
            || (source.memberId && member.id && source.memberId !== member.id)) {
          throw new KernelError('conflict', '登记工作区成员时，来源席位或所属工作区已变化');
        }
      }
      const id = member.id ?? source?.memberId ?? (newId('mem') as MemberId);
      // A new member takes the project's next avatar slot; an update keeps the slot it has.
      const avatarSlot = Number(this.db.get('SELECT COALESCE(MAX(avatar_slot), -1) + 1 AS n FROM members WHERE project_dir = ?', projectDir)?.n ?? 0);
      const result = this.db.run(
        `INSERT INTO members(id, project_dir, repo_key, handle, charter_json, backend, model_id, effort, permission, access, checks_json, avatar_slot, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET repo_key=excluded.repo_key, charter_json=excluded.charter_json, backend=excluded.backend,
           model_id=excluded.model_id, effort=excluded.effort, permission=excluded.permission, access=excluded.access,
           checks_json=excluded.checks_json, updated_at=MAX(members.updated_at + 1, excluded.updated_at)
         WHERE members.status = 'active' AND members.project_dir = excluded.project_dir AND members.handle = excluded.handle`,
        id, projectDir, member.repoKey ?? null, member.handle, j({ ...member.charter, deliverables: [] }),
        member.model.backend, member.model.modelId, member.model.effort, member.permission, member.access,
        j(member.checksHandles), avatarSlot, now, now,
      );
      if (!result.changes) throw new KernelError('conflict', '工作区成员已更名或退场，请刷新后重试');
      if (source) this.updateSeat(source.taskId, source.id, { memberId: id });
      return id;
    });
  }

  activeSeatsForMember(memberId: MemberId | null | undefined): Seat[] {
    if (!memberId) return [];
    return this.db.all(
      `SELECT s.* FROM seats s JOIN tasks t ON t.id = s.task_id
       WHERE s.member_id = ? AND s.lifecycle NOT IN ('dismissed','proposed') AND t.status IN ('active','paused')
       ORDER BY t.created_at, s.created_at`,
      memberId,
    ).map((row) => this.toSeat(row));
  }

  seatForMember(taskId: TaskId, memberId: MemberId | null | undefined): Seat | null {
    if (!memberId) return null;
    const row = this.db.get("SELECT * FROM seats WHERE task_id = ? AND member_id = ? AND lifecycle <> 'dismissed'", taskId, memberId);
    return row ? this.toSeat(row) : null;
  }

  workspaceHandleInUse(projectDir: AbsPath, handle: string, exceptSeatId?: SeatId): boolean {
    return Boolean(this.db.get(
      `SELECT 1 FROM seats s JOIN tasks t ON t.id = s.task_id WHERE t.project_dir = ? AND t.status <> 'archived'
       AND s.role = 'member' AND s.lifecycle <> 'dismissed' AND s.ephemeral = 0 AND s.handle = ? AND s.id IS NOT ? LIMIT 1`,
      projectDir, handle, exceptSeatId ?? null,
    ));
  }

  private rewriteWorkspaceChecks(projectDir: AbsPath, target: string, now: number, rewrite: (checks: string[], handle: string) => string[]): void {
    for (const row of this.db.all("SELECT id, handle, checks_json FROM members WHERE project_dir = ? AND status = 'active'", projectDir)) {
      const checks = pj<string[]>(row.checks_json, []);
      if (checks.includes(target)) {
        this.db.run('UPDATE members SET checks_json = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?', j(rewrite(checks, String(row.handle))), now, row.id);
      }
    }
  }

  renameWorkspaceMember(member: WorkspaceMember, newHandle: string, now: number): void {
    this.db.run("UPDATE members SET handle = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND status = 'active'", newHandle, now, member.id);
    this.rewriteWorkspaceChecks(member.projectDir, member.handle, now, (checks, handle) =>
      [...new Set(checks.map((h) => h === member.handle ? newHandle : h))].filter((h) => h !== handle));
  }

  retireWorkspaceMember(memberId: MemberId, now: number): void {
    const member = this.workspaceMember(memberId);
    if (!member) return;
    this.db.run("UPDATE members SET status = 'retired', updated_at = MAX(updated_at + 1, ?), retired_at = ? WHERE id = ?", now, now, memberId);
    this.rewriteWorkspaceChecks(member.projectDir, member.handle, now, (checks) => checks.filter((h) => h !== member.handle));
  }

  mergeWorkspaceMemberChecks(sourceId: MemberId, targetId: MemberId, now: number): void {
    const source = this.workspaceMember(sourceId);
    const target = this.workspaceMember(targetId);
    if (!source || !target) return;
    const merged = [...new Set([...target.checksHandles, ...source.checksHandles])]
      .filter((handle) => handle !== target.handle && handle !== source.handle);
    this.db.run('UPDATE members SET checks_json = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?', j(merged), now, targetId);
    this.rewriteWorkspaceChecks(source.projectDir, source.handle, now, (checks, handle) =>
      [...new Set(checks.map((h) => h === source.handle ? target.handle : h))].filter((h) => h !== handle));
  }

  private toSeat(r: Row): Seat {
    const checks = this.db.all('SELECT author_seat_id FROM seat_checks WHERE task_id = ? AND checker_seat_id = ?', r.task_id, r.id).map((x) => x.author_seat_id as SeatId);
    const wt = this.db.get("SELECT * FROM worktrees WHERE task_id = ? AND seat_id = ? AND state <> 'removed'", r.task_id, r.id);
    return {
      id: r.id, taskId: r.task_id, memberId: r.member_id ?? null, handle: r.handle, role: r.role, charter: pj<SeatCharter>(r.charter_json, emptyCharter()),
      model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null }, permission: r.permission as PermissionProfile,
      access: r.access, ephemeral: r.ephemeral === 1, lifecycle: r.lifecycle as SeatLifecycle, runtime: r.runtime as SeatRuntime, checks,
      currentSessionId: r.current_session_id ?? null, worktree: wt ? toWorktree(wt) : null, lastReadSeq: r.last_read_seq ?? null,
      statusReason: r.status_reason ?? null, createdAt: r.created_at, dismissedAt: r.dismissed_at ?? null,
    };
  }
}
