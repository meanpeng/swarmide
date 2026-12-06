import type {
  AbsPath, CandidateId, Effort, ModelRef, PermissionProfile, ProjectId, Seat, SeatCharter, SeatId, SeatLifecycle, SeatRuntime, Task, TaskContract, TaskId, TaskStatus,
} from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';
import { toWorktree } from './runtime-repo';
import { extractEffortSuffix, profileKeyOf } from '../talent/keys';
import { newId } from '../util/ids';

const PRE_ACTIVE: ReadonlySet<string> = new Set(['proposed', 'approved', 'provisioning', 'failed_provisioning']);

export interface TaskExt {
  targetBranch: string | null; repoRoot: string | null; nonGit: boolean;
  mainDirtyAtStart: boolean; pingpongCount: number; stallStage: number; pauseReason: string | null;
}
export interface SeatExt { proposalSeq: number | null; frozenReason: string | null; crashCount: number; }
export interface WorkspaceMember {
  projectDir: AbsPath; handle: string; charter: SeatCharter; model: ModelRef;
  permission: PermissionProfile; access: Seat['access']; candidateId: CandidateId | null;
  checksHandles: string[]; sourceTaskId: TaskId; sourceSeatId: SeatId; createdAt: number; updatedAt: number;
}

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

  private insertModelSegment(taskId: TaskId, seatId: SeatId, model: ModelRef, reason: 'hire' | 'switch' | 'legacy', startedAt: number, endedAt: number | null = null): void {
    const eff = model.effort ?? extractEffortSuffix(model.modelId);
    this.db.run(
      'INSERT INTO seat_model_segments(id, task_id, seat_id, backend, model_id, effort, profile_key, reason, started_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      newId('seg'), taskId, seatId, model.backend, model.modelId, eff, profileKeyOf(model.backend, model.modelId), reason, startedAt, endedAt,
    );
  }

  insertSeat(s: Seat, ext: { proposalSeq?: number | null } = {}): void {
    this.db.run(
      `INSERT INTO seats(id, task_id, handle, role, charter_json, backend, model_id, effort, permission, access, lifecycle, runtime,
         candidate_id, current_session_id, last_read_seq, status_reason, proposal_seq, created_at, dismissed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      s.id, s.taskId, s.handle, s.role, j(s.charter), s.model.backend, s.model.modelId, s.model.effort, s.permission, s.access,
      s.lifecycle, s.runtime, s.candidateId, s.currentSessionId, s.lastReadSeq, s.statusReason, ext.proposalSeq ?? null, s.createdAt, s.dismissedAt,
    );
    this.insertModelSegment(s.taskId, s.id, s.model, 'hire', s.createdAt);
  }

  /** Close the seat's open model segment and open a new one (explicit switch_model / quota switch). No-op if the model is unchanged. */
  switchModelSegment(taskId: TaskId, seatId: SeatId, model: ModelRef, at: number): void {
    const eff = model.effort ?? extractEffortSuffix(model.modelId);
    const total = Number(this.db.get('SELECT COUNT(*) AS n FROM seat_model_segments WHERE task_id = ? AND seat_id = ?', taskId, seatId)?.n ?? 0);
    if (total === 0) {
      const prev = this.db.get('SELECT backend, model_id, effort, created_at FROM seats WHERE task_id = ? AND id = ?', taskId, seatId);
      if (prev) {
        const prevEff = (prev.effort as Effort | null) ?? extractEffortSuffix(String(prev.model_id));
        const prevStart = Number(prev.created_at);
        const same = prev.backend === model.backend && prev.model_id === model.modelId && (prevEff ?? null) === (eff ?? null);
        this.insertModelSegment(taskId, seatId, { backend: prev.backend, modelId: prev.model_id, effort: prevEff }, 'legacy', prevStart, same ? null : Math.max(at, prevStart));
        if (same) return;
      }
      this.insertModelSegment(taskId, seatId, model, 'switch', at);
      return;
    }
    const open = this.db.get('SELECT * FROM seat_model_segments WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL ORDER BY started_at DESC, rowid DESC LIMIT 1', taskId, seatId);
    if (open && open.backend === model.backend && open.model_id === model.modelId && (open.effort ?? null) === (eff ?? null)) return;
    if (open) this.db.run('UPDATE seat_model_segments SET ended_at = ? WHERE id = ?', Math.max(at, Number(open.started_at)), open.id);
    this.insertModelSegment(taskId, seatId, model, 'switch', at);
  }

  getSeat(taskId: TaskId, seatId: SeatId): Seat | null { const r = this.db.get('SELECT * FROM seats WHERE task_id = ? AND id = ?', taskId, seatId); return r ? this.toSeat(r) : null; }
  findSeatAnyTask(seatId: SeatId): Seat | null { const r = this.db.get('SELECT * FROM seats WHERE id = ?', seatId); return r ? this.toSeat(r) : null; }
  listSeats(taskId: TaskId): Seat[] { return this.db.all('SELECT * FROM seats WHERE task_id = ? ORDER BY created_at, id', taskId).map((r) => this.toSeat(r)); }
  allActiveSeats(): Seat[] { return this.db.all("SELECT s.* FROM seats s JOIN tasks t ON t.id = s.task_id WHERE s.lifecycle = 'active' AND t.status IN ('active','paused')").map((r) => this.toSeat(r)); }
  seatByHandle(taskId: TaskId, handle: string): Seat | null {
    const r = this.db.get("SELECT * FROM seats WHERE task_id = ? AND handle = ? AND lifecycle <> 'dismissed'", taskId, handle);
    return r ? this.toSeat(r) : null;
  }

  updateSeat(
    taskId: TaskId, seatId: SeatId,
    patch: Partial<Pick<Seat, 'handle' | 'lifecycle' | 'runtime' | 'statusReason' | 'currentSessionId' | 'lastReadSeq' | 'model' | 'permission' | 'access' | 'candidateId' | 'dismissedAt' | 'charter'>>,
  ): void {
    const cols: Record<string, unknown> = {
      handle: patch.handle, lifecycle: patch.lifecycle, runtime: patch.runtime, status_reason: patch.statusReason,
      current_session_id: patch.currentSessionId, last_read_seq: patch.lastReadSeq, permission: patch.permission,
      access: patch.access, candidate_id: patch.candidateId, dismissed_at: patch.dismissedAt,
      charter_json: patch.charter !== undefined ? j(patch.charter) : undefined,
    };
    if (patch.model !== undefined) {
      cols.backend = patch.model.backend; cols.model_id = patch.model.modelId; cols.effort = patch.model.effort;
      const lifecycle = this.db.get('SELECT lifecycle FROM seats WHERE task_id = ? AND id = ?', taskId, seatId)?.lifecycle;
      if (lifecycle && PRE_ACTIVE.has(String(lifecycle))) {
        const eff = patch.model.effort ?? extractEffortSuffix(patch.model.modelId);
        this.db.run('UPDATE seat_model_segments SET backend = ?, model_id = ?, effort = ?, profile_key = ? WHERE task_id = ? AND seat_id = ? AND ended_at IS NULL',
          patch.model.backend, patch.model.modelId, eff, profileKeyOf(patch.model.backend, patch.model.modelId), taskId, seatId);
      }
    }
    this.db.patch('seats', cols, 'task_id = ? AND id = ?', taskId, seatId);
  }

  seatExt(taskId: TaskId, seatId: SeatId): SeatExt {
    const r = this.db.get('SELECT proposal_seq, frozen_reason, crash_count FROM seats WHERE task_id = ? AND id = ?', taskId, seatId) ?? {};
    return { proposalSeq: r.proposal_seq ?? null, frozenReason: r.frozen_reason ?? null, crashCount: Number(r.crash_count ?? 0) };
  }

  updateSeatExt(taskId: TaskId, seatId: SeatId, patch: Partial<SeatExt>): void {
    this.db.patch('seats', { proposal_seq: patch.proposalSeq, frozen_reason: patch.frozenReason, crash_count: patch.crashCount }, 'task_id = ? AND id = ?', taskId, seatId);
  }

  setRosterOrigin(taskId: TaskId, seatId: SeatId, sourceSeatId: SeatId): void {
    this.db.run('UPDATE seats SET roster_origin_seat_id = ? WHERE task_id = ? AND id = ?', sourceSeatId, taskId, seatId);
  }
  rosterOrigin(taskId: TaskId, seatId: SeatId): SeatId | null {
    return (this.db.get('SELECT roster_origin_seat_id FROM seats WHERE task_id = ? AND id = ?', taskId, seatId)?.roster_origin_seat_id as SeatId | undefined) ?? null;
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
    const rows = this.db.all('SELECT * FROM workspace_members WHERE project_dir = ? ORDER BY created_at, rowid', projectDir);
    const onRoster = new Set(rows.map((r) => r.handle as string));
    return rows.map((r) => ({
      projectDir: r.project_dir, handle: r.handle, charter: pj<SeatCharter>(r.charter_json, emptyCharter()),
      model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null }, permission: r.permission as PermissionProfile,
      access: r.access, candidateId: r.candidate_id ?? null,
      checksHandles: pj<string[]>(r.checks_json, []).filter((h) => h !== r.handle && onRoster.has(h)),
      sourceTaskId: r.source_task_id, sourceSeatId: r.source_seat_id, createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  }

  upsertWorkspaceMember(m: Omit<WorkspaceMember, 'createdAt' | 'updatedAt'>, now: number): void {
    this.db.run(
      `INSERT INTO workspace_members(project_dir, handle, charter_json, backend, model_id, effort, permission, access, candidate_id, checks_json, source_task_id, source_seat_id, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(project_dir, handle) DO UPDATE SET charter_json=excluded.charter_json, backend=excluded.backend, model_id=excluded.model_id, effort=excluded.effort,
         permission=excluded.permission, access=excluded.access, candidate_id=excluded.candidate_id, checks_json=excluded.checks_json,
         source_task_id=excluded.source_task_id, source_seat_id=excluded.source_seat_id, updated_at=excluded.updated_at`,
      m.projectDir, m.handle, j({ ...m.charter, deliverables: [] }), m.model.backend, m.model.modelId, m.model.effort, m.permission, m.access,
      m.candidateId, j(m.checksHandles), m.sourceTaskId, m.sourceSeatId, now, now,
    );
  }

  liveSeatsByWorkspaceHandle(projectDir: AbsPath, handle: string): Seat[] {
    return this.db.all(
      "SELECT s.* FROM seats s JOIN tasks t ON t.id = s.task_id WHERE t.project_dir = ? AND t.status <> 'archived' AND s.role = 'member' AND s.lifecycle <> 'dismissed' AND s.handle = ? ORDER BY t.created_at, s.created_at",
      projectDir, handle,
    ).map((r) => this.toSeat(r));
  }

  private rewriteWorkspaceChecks(projectDir: AbsPath, target: string, now: number, rewrite: (checks: string[], handle: string) => string[]): void {
    for (const r of this.db.all('SELECT handle, checks_json FROM workspace_members WHERE project_dir = ?', projectDir)) {
      const checks = pj<string[]>(r.checks_json, []);
      if (checks.includes(target)) {
        this.db.run('UPDATE workspace_members SET checks_json = ?, updated_at = ? WHERE project_dir = ? AND handle = ?', j(rewrite(checks, String(r.handle))), now, projectDir, r.handle);
      }
    }
  }

  renameWorkspaceMember(projectDir: AbsPath, oldHandle: string, newHandle: string, now: number): boolean {
    const res = this.db.run('UPDATE workspace_members SET handle = ?, updated_at = ? WHERE project_dir = ? AND handle = ?', newHandle, now, projectDir, oldHandle);
    this.rewriteWorkspaceChecks(projectDir, oldHandle, now, (checks, handle) => [...new Set(checks.map((h) => (h === oldHandle ? newHandle : h)))].filter((h) => h !== handle));
    return Number(res.changes ?? 0) > 0;
  }

  removeWorkspaceMember(projectDir: AbsPath, handle: string, now: number): boolean {
    const had = Boolean(this.db.get('SELECT 1 FROM workspace_members WHERE project_dir = ? AND handle = ?', projectDir, handle));
    this.db.run('DELETE FROM workspace_members WHERE project_dir = ? AND handle = ?', projectDir, handle);
    this.rewriteWorkspaceChecks(projectDir, handle, now, (checks) => checks.filter((h) => h !== handle));
    return had;
  }

  private toSeat(r: Row): Seat {
    const checks = this.db.all('SELECT author_seat_id FROM seat_checks WHERE task_id = ? AND checker_seat_id = ?', r.task_id, r.id).map((x) => x.author_seat_id as SeatId);
    const wt = this.db.get("SELECT * FROM worktrees WHERE task_id = ? AND seat_id = ? AND state <> 'removed'", r.task_id, r.id);
    return {
      id: r.id, taskId: r.task_id, handle: r.handle, role: r.role, charter: pj<SeatCharter>(r.charter_json, emptyCharter()),
      model: { backend: r.backend, modelId: r.model_id, effort: (r.effort ?? null) as Effort | null }, permission: r.permission as PermissionProfile,
      access: r.access, lifecycle: r.lifecycle as SeatLifecycle, runtime: r.runtime as SeatRuntime, checks, candidateId: r.candidate_id ?? null,
      currentSessionId: r.current_session_id ?? null, worktree: wt ? toWorktree(wt) : null, lastReadSeq: r.last_read_seq ?? null,
      statusReason: r.status_reason ?? null, createdAt: r.created_at, dismissedAt: r.dismissed_at ?? null,
    };
  }
}
