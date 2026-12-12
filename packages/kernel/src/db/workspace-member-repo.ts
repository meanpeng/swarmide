import type {
  AbsPath,
  Effort,
  MemberId,
  MemberRoleCategory,
  ModelRef,
  PermissionProfile,
  Seat,
  SeatCharter,
  SeatId,
  Task,
  TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { normalizeProjectDir } from '../util/paths';
import { j, pj, type KernelDatabase, type Row } from './database';
import { emptyCharter } from './task-seat-rows';

export interface WorkspaceMember {
  id: MemberId;
  projectDir: AbsPath;
  repoKey: string | null;
  handle: string;
  roleCategory: MemberRoleCategory;
  charter: SeatCharter;
  model: ModelRef;
  permission: PermissionProfile;
  access: Seat['access'];
  checksHandles: string[];
  createdAt: number;
  updatedAt: number;
}

export type WorkspaceMemberWrite = Omit<WorkspaceMember, 'id' | 'repoKey' | 'createdAt' | 'updatedAt'> & {
  id?: MemberId;
  repoKey?: string | null;
} & ({ sourceTaskId: TaskId; sourceSeatId: SeatId } | { sourceTaskId?: never; sourceSeatId?: never });

/** The seat reads and the one seat write a workspace-member registration needs (implemented by `TaskSeatRepo`). */
export interface MemberSeatAccess {
  getTask(id: TaskId): Task | null;
  getSeat(taskId: TaskId, seatId: SeatId): Seat | null;
  updateSeat(taskId: TaskId, seatId: SeatId, patch: { memberId: MemberId }): void;
}

/** Workspace roster (`members`): members that persist across tasks of one project directory. */
export class WorkspaceMemberRepo {
  constructor(
    private readonly db: KernelDatabase,
    private readonly seats: MemberSeatAccess,
  ) {}

  workspaceMembers(projectDir: AbsPath): WorkspaceMember[] {
    const rows = this.db.all(
      "SELECT * FROM members WHERE project_dir = ? AND status = 'active' ORDER BY created_at, rowid",
      normalizeProjectDir(projectDir),
    );
    const onRoster = new Set(rows.map((row) => String(row.handle)));
    return rows.map((row) => this.toMember(row, onRoster));
  }

  workspaceMember(id: MemberId | null | undefined): WorkspaceMember | null {
    if (!id) return null;
    const row = this.db.get("SELECT * FROM members WHERE id = ? AND status = 'active'", id);
    if (!row) return null;
    const onRoster = new Set(
      this.db.all("SELECT handle FROM members WHERE project_dir = ? AND status = 'active'", row.project_dir).map((m) => String(m.handle)),
    );
    return this.toMember(row, onRoster);
  }

  private toMember(row: Row, onRoster: ReadonlySet<string>): WorkspaceMember {
    return {
      id: row.id,
      projectDir: row.project_dir,
      repoKey: row.repo_key,
      handle: row.handle,
      roleCategory: row.role_category as MemberRoleCategory,
      charter: pj<SeatCharter>(row.charter_json, emptyCharter()),
      model: { backend: row.backend, modelId: row.model_id, effort: (row.effort ?? null) as Effort | null },
      permission: row.permission as PermissionProfile,
      access: row.access,
      checksHandles: pj<string[]>(row.checks_json, []).filter((handle) => handle !== row.handle && onRoster.has(handle)),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  upsertWorkspaceMember(member: WorkspaceMemberWrite, now: number): MemberId {
    return this.db.tx(() => {
      const projectDir = normalizeProjectDir(member.projectDir);
      const source = member.sourceTaskId ? this.seats.getSeat(member.sourceTaskId, member.sourceSeatId) : null;
      if (member.sourceTaskId) {
        const sourceDir = this.seats.getTask(member.sourceTaskId)?.projectDir;
        if (
          !source ||
          source.role !== 'member' ||
          source.ephemeral ||
          source.lifecycle === 'dismissed' ||
          source.handle !== member.handle ||
          !sourceDir ||
          normalizeProjectDir(sourceDir) !== projectDir ||
          (source.memberId && member.id && source.memberId !== member.id)
        ) {
          throw new KernelError('conflict', '登记工作区成员时，来源席位或所属工作区已变化');
        }
      }
      const id = member.id ?? source?.memberId ?? (newId('mem') as MemberId);
      // A new member takes the project's next avatar slot; an update keeps the slot it has.
      const avatarSlot = Number(
        this.db.get('SELECT COALESCE(MAX(avatar_slot), -1) + 1 AS n FROM members WHERE project_dir = ?', projectDir)?.n ?? 0,
      );
      const result = this.db.run(
        `INSERT INTO members(id, project_dir, repo_key, handle, role_category, charter_json, backend, model_id, effort, permission, access, checks_json, avatar_slot, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET repo_key=excluded.repo_key, role_category=excluded.role_category, charter_json=excluded.charter_json, backend=excluded.backend,
           model_id=excluded.model_id, effort=excluded.effort, permission=excluded.permission, access=excluded.access,
           checks_json=excluded.checks_json, updated_at=MAX(members.updated_at + 1, excluded.updated_at)
         WHERE members.status = 'active' AND members.project_dir = excluded.project_dir AND members.handle = excluded.handle`,
        id,
        projectDir,
        member.repoKey ?? null,
        member.handle,
        member.roleCategory,
        j({ ...member.charter, deliverables: [] }),
        member.model.backend,
        member.model.modelId,
        member.model.effort,
        member.permission,
        member.access,
        j(member.checksHandles),
        avatarSlot,
        now,
        now,
      );
      if (!result.changes) throw new KernelError('conflict', '工作区成员已更名或退场，请刷新后重试');
      if (source) this.seats.updateSeat(source.taskId, source.id, { memberId: id });
      return id;
    });
  }

  workspaceHandleInUse(projectDir: AbsPath, handle: string, exceptSeatId?: SeatId): boolean {
    return Boolean(
      this.db.get(
        `SELECT 1 FROM seats s JOIN tasks t ON t.id = s.task_id WHERE t.project_dir = ? AND t.status <> 'archived'
       AND s.role = 'member' AND s.lifecycle <> 'dismissed' AND s.ephemeral = 0 AND s.handle = ? AND s.id IS NOT ? LIMIT 1`,
        projectDir,
        handle,
        exceptSeatId ?? null,
      ),
    );
  }

  private rewriteWorkspaceChecks(
    projectDir: AbsPath,
    target: string,
    now: number,
    rewrite: (checks: string[], handle: string) => string[],
  ): void {
    for (const row of this.db.all("SELECT id, handle, checks_json FROM members WHERE project_dir = ? AND status = 'active'", projectDir)) {
      const checks = pj<string[]>(row.checks_json, []);
      if (checks.includes(target)) {
        this.db.run(
          'UPDATE members SET checks_json = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?',
          j(rewrite(checks, String(row.handle))),
          now,
          row.id,
        );
      }
    }
  }

  renameWorkspaceMember(member: WorkspaceMember, newHandle: string, now: number): void {
    this.db.run(
      "UPDATE members SET handle = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ? AND status = 'active'",
      newHandle,
      now,
      member.id,
    );
    this.rewriteWorkspaceChecks(member.projectDir, member.handle, now, (checks, handle) =>
      [...new Set(checks.map((h) => (h === member.handle ? newHandle : h)))].filter((h) => h !== handle),
    );
  }

  retireWorkspaceMember(memberId: MemberId, now: number): void {
    const member = this.workspaceMember(memberId);
    if (!member) return;
    this.db.run(
      "UPDATE members SET status = 'retired', updated_at = MAX(updated_at + 1, ?), retired_at = ? WHERE id = ?",
      now,
      now,
      memberId,
    );
    this.rewriteWorkspaceChecks(member.projectDir, member.handle, now, (checks) => checks.filter((h) => h !== member.handle));
  }

  mergeWorkspaceMemberChecks(sourceId: MemberId, targetId: MemberId, now: number): void {
    const source = this.workspaceMember(sourceId);
    const target = this.workspaceMember(targetId);
    if (!source || !target) return;
    const merged = [...new Set([...target.checksHandles, ...source.checksHandles])].filter(
      (handle) => handle !== target.handle && handle !== source.handle,
    );
    this.db.run('UPDATE members SET checks_json = ?, updated_at = MAX(updated_at + 1, ?) WHERE id = ?', j(merged), now, targetId);
    this.rewriteWorkspaceChecks(source.projectDir, source.handle, now, (checks, handle) =>
      [...new Set(checks.map((h) => (h === source.handle ? target.handle : h)))].filter((h) => h !== handle),
    );
  }
}
