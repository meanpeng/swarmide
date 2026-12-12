import type {
  AbsPath,
  BackendKind,
  BoardSeq,
  ExperienceCategory,
  ExperienceEntry,
  ExperienceId,
  ExperienceScope,
  ExperienceSnapshot,
  ExperienceStatus,
  MemberId,
  TaskId,
} from '@swarmide/shared';
import { j, pj, placeholders, type KernelDatabase, type Row } from './database';

export interface ExperienceUndoRecord {
  taskId: TaskId;
  seq: BoardSeq;
  entryId: ExperienceId;
  projectDir: AbsPath;
  actorHandle: string;
  action: 'created' | 'updated' | 'expired';
  before: ExperienceSnapshot | null;
  after: ExperienceSnapshot;
  beforeVersion: number;
  afterVersion: number;
  undone: boolean;
  undoneAt: number | null;
  createdAt: number;
}
export interface ExperienceQueryFilter {
  excludePending?: boolean;
  projectDir: AbsPath;
  repoKey?: string | null;
  scope?: ExperienceScope;
  seatHandle?: string | null;
  memberId?: MemberId | null;
  status?: ExperienceStatus | 'all';
  category?: ExperienceCategory;
  sourceTaskId?: TaskId;
  query?: string;
  limit?: number;
  offset?: number;
}
export interface ScopeActiveCount {
  scope: ExperienceScope;
  seatHandle: string | null;
  activeCount: number;
}

const escapeLike = (s: string) => s.replace(/[%_\\]/g, (c) => '\\' + c);

export class ExperienceRepo {
  constructor(private readonly db: KernelDatabase) {}

  private wsCond(prefix: string, projectDir: AbsPath, repoKey?: string | null): { sql: string; params: unknown[] } {
    return repoKey
      ? { sql: `(${prefix}repo_key = ? OR ${prefix}project_dir = ?)`, params: [repoKey, projectDir] }
      : { sql: `${prefix}project_dir = ?`, params: [projectDir] };
  }

  private scopeWhere(
    prefix: string,
    filter: Pick<
      ExperienceQueryFilter,
      'projectDir' | 'repoKey' | 'scope' | 'seatHandle' | 'memberId' | 'status' | 'category' | 'sourceTaskId' | 'excludePending'
    >,
  ) {
    const ws = this.wsCond(prefix, filter.projectDir, filter.repoKey);
    const where = [ws.sql],
      params: unknown[] = [...ws.params];
    if (filter.scope) {
      where.push(`${prefix}scope = ?`);
      params.push(filter.scope);
    }
    if (filter.memberId !== undefined) {
      where.push(`${prefix}member_id IS ?`);
      params.push(filter.memberId);
    }
    if (filter.seatHandle !== undefined) {
      if (filter.seatHandle === null) where.push(`${prefix}seat_handle IS NULL`);
      else {
        where.push(`${prefix}seat_handle = ?`);
        params.push(filter.seatHandle);
      }
    }
    if (filter.status && filter.status !== 'all') {
      where.push(`${prefix}status = ?`);
      params.push(filter.status);
    }
    if (filter.excludePending) where.push(`${prefix}status <> 'pending'`);
    if (filter.category) {
      where.push(`${prefix}category = ?`);
      params.push(filter.category);
    }
    if (filter.sourceTaskId) {
      where.push(
        `(${prefix}source_task_id = ? OR EXISTS (` +
          `SELECT 1 FROM experience_undo_log u` +
          ` WHERE u.task_id = ? AND u.entry_id = ${prefix}id AND u.undone = 0 AND u.action IN ('created', 'updated')))`,
      );
      params.push(filter.sourceTaskId, filter.sourceTaskId);
    }
    return { where, params };
  }

  insert(e: ExperienceEntry, repoKey: string | null = null): ExperienceEntry {
    this.db.tx(() => {
      const memberId = e.scope === 'seat' ? (e.memberId ?? null) : null;
      const handle = e.scope === 'seat' ? (this.memberHandle(memberId) ?? e.seatHandle) : null;
      this.db.run(
        `INSERT INTO workspace_experiences(id,project_dir,repo_key,scope,seat_handle,member_id,category,title,detail,paths_json,status,pinned,source_task_id,source_seat_handle,source_model_id,source_backend,hit_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        e.id,
        e.projectDir,
        repoKey,
        e.scope,
        handle,
        memberId,
        e.category,
        e.title,
        e.detail,
        j(e.paths),
        e.status,
        e.pinned ? 1 : 0,
        e.sourceTaskId,
        e.sourceSeatHandle,
        e.sourceModelId,
        e.sourceBackend,
        e.hitCount,
        e.createdAt,
        e.updatedAt,
      );
      this.db.run('INSERT OR REPLACE INTO experience_versions(entry_id, version) VALUES (?, 1)', e.id);
      this.syncFts(e);
    });
    return this.get(e.id)!;
  }

  getRepoKey(id: ExperienceId): string | null {
    const r = this.db.get('SELECT repo_key FROM workspace_experiences WHERE id = ?', id);
    return r && typeof r.repo_key === 'string' && r.repo_key ? r.repo_key : null;
  }

  getVersion(id: ExperienceId): number {
    const r = this.db.get('SELECT version FROM experience_versions WHERE entry_id = ?', id);
    return r ? Number(r.version) : 1;
  }

  get(id: ExperienceId): ExperienceEntry | null {
    const row = this.db.get('SELECT * FROM workspace_experiences WHERE id = ?', id);
    return row ? this.toEntry(row) : null;
  }

  getMany(ids: ExperienceId[]): ExperienceEntry[] {
    if (ids.length === 0) return [];
    const byId = new Map(
      this.db
        .all(`SELECT * FROM workspace_experiences WHERE id IN (${placeholders(ids.length)})`, ...ids)
        .map((r) => [String(r.id), this.toEntry(r)]),
    );
    return ids.map((id) => byId.get(id)).filter((e): e is ExperienceEntry => Boolean(e));
  }

  update(
    id: ExperienceId,
    patch: Partial<
      Pick<ExperienceEntry, 'scope' | 'seatHandle' | 'memberId' | 'category' | 'title' | 'detail' | 'paths' | 'status' | 'pinned'>
    >,
    updatedAt: number,
    setVersion?: number,
  ): ExperienceEntry | null {
    return this.db.tx(() => {
      const cur = this.get(id);
      if (!cur) return null;
      const scope = patch.scope ?? cur.scope;
      const memberId = scope === 'shared' ? null : patch.memberId === undefined ? (cur.memberId ?? null) : patch.memberId;
      const memberHandle = this.memberHandle(memberId);
      const seatHandle = scope === 'shared' ? null : (memberHandle ?? patch.seatHandle ?? cur.seatHandle);
      const next: ExperienceEntry = {
        ...cur,
        scope,
        seatHandle,
        memberId,
        category: patch.category ?? cur.category,
        title: patch.title ?? cur.title,
        detail: patch.detail ?? cur.detail,
        paths: patch.paths ?? cur.paths,
        status: patch.status ?? cur.status,
        pinned: patch.pinned ?? cur.pinned,
        updatedAt,
      };
      this.db.run(
        'UPDATE workspace_experiences SET scope=?, seat_handle=?, member_id=?, category=?, title=?, detail=?, paths_json=?, status=?, pinned=?, updated_at=? WHERE id=?',
        next.scope,
        next.seatHandle,
        next.memberId,
        next.category,
        next.title,
        next.detail,
        j(next.paths),
        next.status,
        next.pinned ? 1 : 0,
        next.updatedAt,
        id,
      );
      if (setVersion !== undefined)
        this.db.run('INSERT OR REPLACE INTO experience_versions(entry_id, version) VALUES (?, ?)', id, setVersion);
      else
        this.db.run(
          'INSERT INTO experience_versions(entry_id, version) VALUES (?, 2) ON CONFLICT(entry_id) DO UPDATE SET version = version + 1',
          id,
        );
      this.syncFts(next);
      return this.get(id);
    });
  }

  delete(id: ExperienceId): boolean {
    let removed = false;
    this.db.tx(() => {
      removed = Number(this.db.run('DELETE FROM workspace_experiences WHERE id = ?', id).changes) > 0;
      this.db.run('DELETE FROM experience_fts WHERE entry_id = ?', id);
    });
    return removed;
  }

  incrementHits(ids: ExperienceId[]): void {
    if (ids.length > 0)
      this.db.run(`UPDATE workspace_experiences SET hit_count = hit_count + 1 WHERE id IN (${placeholders(ids.length)})`, ...ids);
  }

  list(filter: ExperienceQueryFilter): ExperienceEntry[] {
    const q = this.buildListQuery(filter);
    return this.db.all(q.selectSql, ...q.selectParams).map((r) => this.toEntry(r));
  }

  listPage(filter: ExperienceQueryFilter): { entries: ExperienceEntry[]; totalCount: number; hasMore: boolean } {
    const q = this.buildListQuery(filter);
    return this.db.tx(() => {
      const totalCount = Number(this.db.get(q.countSql, ...q.countParams)?.cnt ?? 0);
      const entries = this.db.all(q.selectSql, ...q.selectParams).map((r) => this.toEntry(r));
      return { entries, totalCount, hasMore: q.offset + entries.length < totalCount };
    });
  }

  private buildListQuery(filter: ExperienceQueryFilter) {
    const { where, params } = this.scopeWhere('e.', filter);
    const limit = filter.limit ? Math.min(Math.max(Math.trunc(filter.limit), 1), 500) : 500;
    const offset = filter.offset ? Math.max(Math.trunc(filter.offset), 0) : 0;
    const tokens = (filter.query ?? '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((t) => [...t].length >= 3)) {
      const from = `experience_fts f JOIN workspace_experiences e ON e.id = f.entry_id WHERE experience_fts MATCH ? AND ${where.join(' AND ')}`;
      const base = [tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' '), ...params];
      return {
        countSql: `SELECT COUNT(*) AS cnt FROM ${from}`,
        countParams: base,
        selectSql: `SELECT e.* FROM ${from} ORDER BY e.pinned DESC, bm25(experience_fts), e.updated_at DESC, e.id ASC LIMIT ? OFFSET ?`,
        selectParams: [...base, limit, offset],
        offset,
      };
    }
    for (const token of tokens) {
      const like = `%${escapeLike(token)}%`;
      where.push("(e.title LIKE ? ESCAPE '\\' OR e.detail LIKE ? ESCAPE '\\' OR e.paths_json LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    const clause = where.join(' AND ');
    return {
      countSql: `SELECT COUNT(*) AS cnt FROM workspace_experiences e WHERE ${clause}`,
      countParams: [...params],
      selectSql: `SELECT e.* FROM workspace_experiences e WHERE ${clause} ORDER BY e.pinned DESC, e.updated_at DESC, e.created_at DESC, e.id ASC LIMIT ? OFFSET ?`,
      selectParams: [...params, limit, offset],
      offset,
    };
  }

  listActiveVisibleWithPaths(
    projectDir: AbsPath,
    seatHandle: string | null,
    excludeIds: readonly ExperienceId[] = [],
    repoKey?: string | null,
    memberId?: MemberId | null,
  ): ExperienceEntry[] {
    const ws = this.wsCond('', projectDir, repoKey);
    const excludeClause = excludeIds.length > 0 ? ` AND id NOT IN (${placeholders(excludeIds.length)})` : '';
    const { sql: scopeClause, params: scopeParams } = this.recallScope('', memberId, seatHandle);
    return this.db
      .all(
        `SELECT * FROM workspace_experiences
       WHERE ${ws.sql}
         AND status = 'active'
         AND paths_json != '[]'
         AND ${scopeClause}${excludeClause}
       ORDER BY pinned DESC, updated_at DESC, id ASC`,
        ...ws.params,
        ...scopeParams,
        ...excludeIds,
      )
      .map((r) => this.toEntry(r));
  }

  searchRecallFts(params: {
    projectDir: AbsPath;
    repoKey?: string | null;
    seatHandle: string | null;
    memberId?: MemberId | null;
    keywords: readonly string[];
    excludeIds?: readonly ExperienceId[];
    limit: number;
  }): ExperienceEntry[] {
    const tokens = params.keywords.map((k) => k.trim()).filter((k) => [...k].length >= 3);
    if (tokens.length === 0 || params.limit <= 0) return [];
    const matchExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    const ws = this.wsCond('e.', params.projectDir, params.repoKey);
    const excludeIds = params.excludeIds ?? [];
    const excludeClause = excludeIds.length > 0 ? ` AND e.id NOT IN (${placeholders(excludeIds.length)})` : '';
    const { sql: scopeClause, params: scopeParams } = this.recallScope('e.', params.memberId, params.seatHandle);
    try {
      return this.db
        .all(
          `SELECT e.* FROM experience_fts f
         JOIN workspace_experiences e ON e.id = f.entry_id
         WHERE experience_fts MATCH ?
           AND ${ws.sql}
           AND e.status = 'active'
           AND ${scopeClause}${excludeClause}
         ORDER BY bm25(experience_fts) ASC, e.pinned DESC, e.updated_at DESC, e.id ASC
         LIMIT ?`,
          matchExpr,
          ...ws.params,
          ...scopeParams,
          ...excludeIds,
          Math.trunc(params.limit),
        )
        .map((r) => this.toEntry(r));
    } catch {
      return [];
    }
  }

  private recallScope(prefix: string, memberId: MemberId | null | undefined, handle: string | null) {
    const shared = `${prefix}scope = 'shared'`;
    if (memberId) return { sql: `(${shared} OR ${prefix}member_id = ?)`, params: [memberId] };
    if (handle) return { sql: `(${shared} OR (${prefix}member_id IS NULL AND ${prefix}seat_handle = ?))`, params: [handle] };
    return { sql: shared, params: [] };
  }

  listSeatHandles(projectDir: AbsPath, repoKey?: string | null): string[] {
    const ws = this.wsCond('', projectDir, repoKey);
    return this.db
      .all(
        `SELECT DISTINCT seat_handle FROM workspace_experiences WHERE ${ws.sql} AND scope = 'seat' AND seat_handle IS NOT NULL ORDER BY seat_handle ASC`,
        ...ws.params,
      )
      .map((r) => String(r.seat_handle));
  }

  countActiveByScope(projectDir: AbsPath, repoKey?: string | null): ScopeActiveCount[] {
    const ws = this.wsCond('', projectDir, repoKey);
    return this.db
      .all(
        `SELECT scope, seat_handle, COUNT(*) AS cnt FROM workspace_experiences WHERE ${ws.sql} AND status = 'active' GROUP BY scope, seat_handle ORDER BY scope ASC, seat_handle ASC`,
        ...ws.params,
      )
      .map((r) => ({
        scope: r.scope as ExperienceScope,
        seatHandle: r.seat_handle == null ? null : String(r.seat_handle),
        activeCount: Number(r.cnt ?? 0),
      }));
  }

  hasTaskSeatRecorded(taskId: TaskId, seatHandle: string): boolean {
    return Boolean(
      this.db.get('SELECT 1 FROM experience_undo_log WHERE task_id = ? AND actor_handle = ? AND undone = 0 LIMIT 1', taskId, seatHandle) ||
      this.db.get('SELECT 1 FROM workspace_experiences WHERE source_task_id = ? AND source_seat_handle = ? LIMIT 1', taskId, seatHandle),
    );
  }

  listAllInScope(filter: {
    projectDir: AbsPath;
    repoKey?: string | null;
    scope?: ExperienceScope;
    seatHandle?: string | null;
    memberId?: MemberId | null;
    status?: ExperienceStatus | 'all';
  }): ExperienceEntry[] {
    const { where, params } = this.scopeWhere('', filter);
    return this.db
      .all(
        `SELECT * FROM workspace_experiences WHERE ${where.join(' AND ')} ORDER BY pinned DESC, updated_at DESC, hit_count DESC, created_at DESC`,
        ...params,
      )
      .map((r) => this.toEntry(r));
  }

  listAllInWorkspace(projectDir: AbsPath, repoKey?: string | null): ExperienceEntry[] {
    const ws = this.wsCond('', projectDir, repoKey);
    return this.db
      .all(
        `SELECT * FROM workspace_experiences WHERE ${ws.sql} ORDER BY scope ASC, seat_handle ASC, status ASC, pinned DESC, updated_at DESC`,
        ...ws.params,
      )
      .map((r) => this.toEntry(r));
  }

  insertUndoLog(rec: Omit<ExperienceUndoRecord, 'undone' | 'undoneAt'>): void {
    this.db.run(
      'INSERT INTO experience_undo_log(task_id,seq,entry_id,project_dir,actor_handle,action,before_json,after_json,before_version,after_version,undone,undone_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,NULL,?)',
      rec.taskId,
      rec.seq,
      rec.entryId,
      rec.projectDir,
      rec.actorHandle,
      rec.action,
      rec.before ? j(rec.before) : null,
      j(rec.after),
      rec.beforeVersion,
      rec.afterVersion,
      rec.createdAt,
    );
  }

  getUndoLog(taskId: TaskId, seq: BoardSeq): ExperienceUndoRecord | null {
    const r = this.db.get('SELECT * FROM experience_undo_log WHERE task_id = ? AND seq = ?', taskId, seq);
    return r
      ? {
          taskId: r.task_id as TaskId,
          seq: Number(r.seq) as BoardSeq,
          entryId: r.entry_id as ExperienceId,
          projectDir: r.project_dir as AbsPath,
          actorHandle: String(r.actor_handle),
          action: r.action as ExperienceUndoRecord['action'],
          before: r.before_json ? pj<ExperienceSnapshot | null>(r.before_json, null) : null,
          after: pj<ExperienceSnapshot>(r.after_json, null as unknown as ExperienceSnapshot),
          beforeVersion: Number(r.before_version ?? 0),
          afterVersion: Number(r.after_version ?? 0),
          undone: Boolean(r.undone),
          undoneAt: r.undone_at == null ? null : Number(r.undone_at),
          createdAt: Number(r.created_at),
        }
      : null;
  }

  markUndoLogUndone(taskId: TaskId, seq: BoardSeq, undoneAt: number): void {
    this.db.run('UPDATE experience_undo_log SET undone = 1, undone_at = ? WHERE task_id = ? AND seq = ?', undoneAt, taskId, seq);
  }

  bumpMirrorDirtyGen(projectDir: AbsPath, repoKey?: string | null): number {
    this.db.run(
      'INSERT INTO experience_mirror_state(project_dir, repo_key, dirty_gen, synced_gen) VALUES (?, ?, 1, 0) ON CONFLICT(project_dir) DO UPDATE SET dirty_gen = dirty_gen + 1, repo_key = COALESCE(excluded.repo_key, experience_mirror_state.repo_key)',
      projectDir,
      repoKey ?? null,
    );
    return Number(this.db.get('SELECT dirty_gen FROM experience_mirror_state WHERE project_dir = ?', projectDir)?.dirty_gen ?? 1);
  }

  markMirrorSynced(projectDir: AbsPath, repoKey?: string | null): void {
    this.db.run(
      'INSERT INTO experience_mirror_state(project_dir, repo_key, dirty_gen, synced_gen) VALUES (?, ?, 0, 0) ON CONFLICT(project_dir) DO UPDATE SET synced_gen = dirty_gen, repo_key = COALESCE(excluded.repo_key, experience_mirror_state.repo_key)',
      projectDir,
      repoKey ?? null,
    );
  }

  listMirrorDirsForRepo(projectDir: AbsPath, repoKey?: string | null): AbsPath[] {
    return this.listMirrorDirsForRepos([projectDir], repoKey ? [repoKey] : []);
  }

  listMirrorDirsForRepos(projectDirs: readonly AbsPath[], repoKeys: readonly (string | null | undefined)[]): AbsPath[] {
    const seen = new Set<AbsPath>(projectDirs);
    const uniqueKeys = [...new Set(repoKeys.filter((k): k is string => typeof k === 'string' && k.length > 0))];
    for (const key of uniqueKeys) {
      for (const r of this.db.all('SELECT DISTINCT project_dir FROM workspace_experiences WHERE repo_key = ?', key)) {
        seen.add(String(r.project_dir) as AbsPath);
      }
      for (const r of this.db.all('SELECT DISTINCT project_dir FROM experience_mirror_state WHERE repo_key = ?', key)) {
        seen.add(String(r.project_dir) as AbsPath);
      }
    }
    return [...seen];
  }

  listMirrorDirtyDirs(): AbsPath[] {
    return this.db
      .all('SELECT project_dir FROM experience_mirror_state WHERE synced_gen < dirty_gen')
      .map((r) => String(r.project_dir) as AbsPath);
  }

  listForMember(memberId: MemberId, status: 'active' | 'all'): ExperienceEntry[] {
    return this.db
      .all(
        `SELECT * FROM workspace_experiences WHERE member_id = ? ${status === 'active' ? "AND status = 'active'" : ''}
       ORDER BY pinned DESC, updated_at DESC, hit_count DESC, created_at DESC`,
        memberId,
      )
      .map((row) => this.toEntry(row));
  }

  renameMemberDisplay(memberId: MemberId, handle: string): AbsPath[] {
    const rows = this.db.all(
      'UPDATE workspace_experiences SET seat_handle = ? WHERE member_id = ? RETURNING project_dir',
      handle,
      memberId,
    );
    return [...new Set(rows.map((row) => row.project_dir as AbsPath))];
  }

  private memberHandle(memberId: MemberId | null): string | undefined {
    return memberId ? (this.db.get('SELECT handle FROM members WHERE id = ?', memberId)?.handle as string | undefined) : undefined;
  }

  private syncFts(e: ExperienceEntry): void {
    this.db.run('DELETE FROM experience_fts WHERE entry_id = ?', e.id);
    this.db.run(
      'INSERT INTO experience_fts(entry_id, project_dir, title, detail, paths) VALUES (?,?,?,?,?)',
      e.id,
      e.projectDir,
      e.title,
      e.detail,
      e.paths.join(' '),
    );
  }

  private toEntry(r: Row): ExperienceEntry {
    return {
      id: r.id as ExperienceId,
      projectDir: r.project_dir as AbsPath,
      scope: r.scope as ExperienceScope,
      memberId: r.member_id ?? null,
      seatHandle: r.seat_handle == null ? null : String(r.seat_handle),
      category: r.category as ExperienceCategory,
      title: String(r.title),
      detail: String(r.detail),
      paths: pj<string[]>(r.paths_json, []),
      status: r.status as ExperienceStatus,
      pinned: Boolean(r.pinned),
      sourceTaskId: (r.source_task_id ?? null) as TaskId | null,
      sourceSeatHandle: r.source_seat_handle == null ? null : String(r.source_seat_handle),
      sourceModelId: r.source_model_id == null ? null : String(r.source_model_id),
      sourceBackend: (r.source_backend ?? null) as BackendKind | null,
      hitCount: Number(r.hit_count ?? 0),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
}
