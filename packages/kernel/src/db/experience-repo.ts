import type {
  AbsPath, BackendKind, BoardSeq, ExperienceCategory, ExperienceEntry, ExperienceId,
  ExperienceScope, ExperienceSnapshot, ExperienceStatus, TaskId,
} from '@swarmide/shared';
import { resolveRepoKey } from '../experience/repo-key';
import { normalizeProjectDir } from '../experience/similarity';
import { j, pj, type KernelDatabase, type Row } from './database';

export interface ExperienceUndoRecord {
  taskId: TaskId; seq: BoardSeq; entryId: ExperienceId; projectDir: AbsPath; actorHandle: string;
  action: 'created' | 'updated' | 'expired'; before: ExperienceSnapshot | null; after: ExperienceSnapshot;
  beforeVersion: number; afterVersion: number; undone: boolean; undoneAt: number | null; createdAt: number;
}
export interface ExperienceQueryFilter {
  projectDir: AbsPath; repoKey?: string | null; scope?: ExperienceScope; seatHandle?: string | null; status?: ExperienceStatus | 'all';
  category?: ExperienceCategory; sourceTaskId?: TaskId; query?: string; limit?: number; offset?: number;
}
export interface ScopeActiveCount { scope: ExperienceScope; seatHandle: string | null; activeCount: number; }
export interface OverloadedScopeZeroHit { scope: ExperienceScope; seatHandle: string | null; activeCount: number; zeroHitOldCount: number; }

const escapeLike = (s: string) => s.replace(/[%_\\]/g, (c) => '\\' + c);

export class ExperienceRepo {
  constructor(private readonly db: KernelDatabase) {}

  private wsCond(prefix: string, projectDir: AbsPath, repoKey?: string | null): { sql: string; params: unknown[] } {
    if (repoKey) {
      return { sql: `(${prefix}repo_key = ? OR ${prefix}project_dir = ?)`, params: [repoKey, projectDir] };
    }
    return { sql: `${prefix}project_dir = ?`, params: [projectDir] };
  }

  insert(e: ExperienceEntry, repoKey: string | null = null): ExperienceEntry {
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO workspace_experiences(id,project_dir,repo_key,scope,seat_handle,category,title,detail,paths_json,status,pinned,source_task_id,source_seat_handle,source_model_id,source_backend,hit_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        e.id, e.projectDir, repoKey, e.scope, e.scope === 'shared' ? null : e.seatHandle, e.category, e.title, e.detail, j(e.paths),
        e.status, e.pinned ? 1 : 0, e.sourceTaskId, e.sourceSeatHandle, e.sourceModelId, e.sourceBackend, e.hitCount, e.createdAt, e.updatedAt,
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

  backfillRepoKey(projectDir: AbsPath, repoKey: string): number {
    if (!repoKey) return 0;
    return Number(this.db.run('UPDATE workspace_experiences SET repo_key = ? WHERE project_dir = ? AND repo_key IS NULL', repoKey, projectDir).changes ?? 0);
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
    const byId = new Map(this.db.all(`SELECT * FROM workspace_experiences WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids).map((r) => [String(r.id), this.toEntry(r)]));
    return ids.map((id) => byId.get(id)).filter((e): e is ExperienceEntry => Boolean(e));
  }

  update(id: ExperienceId, patch: Partial<Pick<ExperienceEntry, 'scope' | 'seatHandle' | 'category' | 'title' | 'detail' | 'paths' | 'status' | 'pinned'>>, updatedAt: number, setVersion?: number): ExperienceEntry | null {
    return this.db.tx(() => {
      const cur = this.get(id);
      if (!cur) return null;
      const scope = patch.scope ?? cur.scope;
      const next: ExperienceEntry = {
        ...cur, scope, seatHandle: scope === 'shared' ? null : (patch.seatHandle !== undefined ? patch.seatHandle : cur.seatHandle),
        category: patch.category ?? cur.category, title: patch.title ?? cur.title, detail: patch.detail ?? cur.detail,
        paths: patch.paths ?? cur.paths, status: patch.status ?? cur.status, pinned: patch.pinned ?? cur.pinned, updatedAt,
      };
      this.db.run(
        'UPDATE workspace_experiences SET scope=?, seat_handle=?, category=?, title=?, detail=?, paths_json=?, status=?, pinned=?, updated_at=? WHERE id=?',
        next.scope, next.seatHandle, next.category, next.title, next.detail, j(next.paths), next.status, next.pinned ? 1 : 0, next.updatedAt, id,
      );
      if (setVersion !== undefined) this.db.run('INSERT OR REPLACE INTO experience_versions(entry_id, version) VALUES (?, ?)', id, setVersion);
      else this.db.run('INSERT INTO experience_versions(entry_id, version) VALUES (?, 2) ON CONFLICT(entry_id) DO UPDATE SET version = version + 1', id);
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
    if (ids.length > 0) this.db.run(`UPDATE workspace_experiences SET hit_count = hit_count + 1 WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids);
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
    const ws = this.wsCond('e.', filter.projectDir, filter.repoKey);
    const where = [ws.sql], params: unknown[] = [...ws.params];
    if (filter.scope) { where.push('e.scope = ?'); params.push(filter.scope); }
    if (filter.seatHandle !== undefined) { if (filter.seatHandle === null) where.push('e.seat_handle IS NULL'); else { where.push('e.seat_handle = ?'); params.push(filter.seatHandle); } }
    if (filter.status && filter.status !== 'all') { where.push('e.status = ?'); params.push(filter.status); }
    if (filter.category) { where.push('e.category = ?'); params.push(filter.category); }
    if (filter.sourceTaskId) {
      where.push("(e.source_task_id = ? OR EXISTS (SELECT 1 FROM experience_undo_log u WHERE u.task_id = ? AND u.entry_id = e.id AND u.undone = 0 AND u.action IN ('created', 'updated')))");
      params.push(filter.sourceTaskId, filter.sourceTaskId);
    }
    const limit = filter.limit ? Math.min(Math.max(Math.trunc(filter.limit), 1), 500) : 500;
    const offset = filter.offset ? Math.max(Math.trunc(filter.offset), 0) : 0;
    const tokens = (filter.query ?? '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((t) => [...t].length >= 3)) {
      const from = `experience_fts f JOIN workspace_experiences e ON e.id = f.entry_id WHERE experience_fts MATCH ? AND ${where.join(' AND ')}`;
      const base = [tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' '), ...params];
      return { countSql: `SELECT COUNT(*) AS cnt FROM ${from}`, countParams: base, selectSql: `SELECT e.* FROM ${from} ORDER BY e.pinned DESC, bm25(experience_fts), e.updated_at DESC, e.id ASC LIMIT ? OFFSET ?`, selectParams: [...base, limit, offset], offset };
    }
    for (const token of tokens) {
      const like = `%${escapeLike(token)}%`;
      where.push("(e.title LIKE ? ESCAPE '\\' OR e.detail LIKE ? ESCAPE '\\' OR e.paths_json LIKE ? ESCAPE '\\')");
      params.push(like, like, like);
    }
    const clause = where.join(' AND ');
    return { countSql: `SELECT COUNT(*) AS cnt FROM workspace_experiences e WHERE ${clause}`, countParams: [...params], selectSql: `SELECT e.* FROM workspace_experiences e WHERE ${clause} ORDER BY e.pinned DESC, e.updated_at DESC, e.created_at DESC, e.id ASC LIMIT ? OFFSET ?`, selectParams: [...params, limit, offset], offset };
  }

  listForPrompt(projectDir: AbsPath, scope: ExperienceScope, seatHandle: string | null, limit: number, repoKey?: string | null): { entries: ExperienceEntry[]; total: number } {
    const ws = this.wsCond('', projectDir, repoKey);
    const cond = scope === 'shared' ? `${ws.sql} AND scope = 'shared' AND status = 'active'` : `${ws.sql} AND scope = 'seat' AND seat_handle = ? AND status = 'active'`;
    const args = scope === 'shared' ? [...ws.params] : [...ws.params, seatHandle ?? ''];
    const total = Number(this.db.get(`SELECT COUNT(*) AS cnt FROM workspace_experiences WHERE ${cond}`, ...args)?.cnt ?? 0);
    if (total === 0) return { entries: [], total: 0 };
    return { entries: this.db.all(`SELECT * FROM workspace_experiences WHERE ${cond} ORDER BY pinned DESC, updated_at DESC, hit_count DESC, created_at DESC LIMIT ?`, ...args, limit).map((r) => this.toEntry(r)), total };
  }

  listActiveVisibleWithPaths(projectDir: AbsPath, seatHandle: string, excludeIds: readonly ExperienceId[] = [], repoKey?: string | null): ExperienceEntry[] {
    const ws = this.wsCond('', projectDir, repoKey);
    const excludeClause = excludeIds.length > 0 ? ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})` : '';
    return this.db.all(
      `SELECT * FROM workspace_experiences
       WHERE ${ws.sql} AND status = 'active' AND paths_json != '[]'
         AND (scope = 'shared' OR (scope = 'seat' AND seat_handle = ?))${excludeClause}
       ORDER BY pinned DESC, hit_count DESC, updated_at DESC, id ASC`,
      ...ws.params, seatHandle, ...excludeIds,
    ).map((r) => this.toEntry(r));
  }

  searchRecallFts(params: {
    projectDir: AbsPath;
    repoKey?: string | null;
    seatHandle: string;
    keywords: readonly string[];
    excludeIds?: readonly ExperienceId[];
    limit: number;
  }): ExperienceEntry[] {
    const tokens = params.keywords.map((k) => k.trim()).filter((k) => [...k].length >= 3);
    if (tokens.length === 0 || params.limit <= 0) return [];
    const matchExpr = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
    const ws = this.wsCond('e.', params.projectDir, params.repoKey);
    const excludeIds = params.excludeIds ?? [];
    const excludeClause = excludeIds.length > 0 ? ` AND e.id NOT IN (${excludeIds.map(() => '?').join(',')})` : '';
    try {
      return this.db.all(
        `SELECT e.* FROM experience_fts f
         JOIN workspace_experiences e ON e.id = f.entry_id
         WHERE experience_fts MATCH ?
           AND ${ws.sql} AND e.status = 'active'
           AND (e.scope = 'shared' OR (e.scope = 'seat' AND e.seat_handle = ?))${excludeClause}
         ORDER BY bm25(experience_fts) ASC, e.pinned DESC, e.hit_count DESC, e.updated_at DESC, e.id ASC
         LIMIT ?`,
        matchExpr, ...ws.params, params.seatHandle, ...excludeIds, Math.trunc(params.limit),
      ).map((r) => this.toEntry(r));
    } catch {
      return [];
    }
  }

  listSeatHandles(projectDir: AbsPath, repoKey?: string | null): string[] {
    const ws = this.wsCond('', projectDir, repoKey);
    return this.db.all(`SELECT DISTINCT seat_handle FROM workspace_experiences WHERE ${ws.sql} AND scope = 'seat' AND seat_handle IS NOT NULL ORDER BY seat_handle ASC`, ...ws.params).map((r) => String(r.seat_handle));
  }

  countActiveByScope(projectDir: AbsPath, repoKey?: string | null): ScopeActiveCount[] {
    const ws = this.wsCond('', projectDir, repoKey);
    return this.db.all(`SELECT scope, seat_handle, COUNT(*) AS cnt FROM workspace_experiences WHERE ${ws.sql} AND status = 'active' GROUP BY scope, seat_handle ORDER BY scope ASC, seat_handle ASC`, ...ws.params)
      .map((r) => ({ scope: r.scope as ExperienceScope, seatHandle: r.seat_handle == null ? null : String(r.seat_handle), activeCount: Number(r.cnt ?? 0) }));
  }

  hasActiveForTask(projectDir: AbsPath, taskId: TaskId, repoKey?: string | null): boolean {
    const ws = this.wsCond('', projectDir, repoKey);
    if (this.db.get(`SELECT 1 FROM workspace_experiences WHERE source_task_id = ? AND status = 'active' AND ${ws.sql} LIMIT 1`, taskId, ...ws.params)) return true;
    const wsE = this.wsCond('e.', projectDir, repoKey);
    return Boolean(this.db.get(
      `SELECT 1 FROM experience_undo_log u
       JOIN workspace_experiences e ON e.id = u.entry_id
       WHERE u.task_id = ? AND u.undone = 0 AND u.action IN ('created', 'updated')
         AND ${wsE.sql} AND e.status = 'active'
       LIMIT 1`,
      taskId, ...wsE.params,
    ));
  }

  listActiveForTask(projectDir: AbsPath, taskId: TaskId, repoKey?: string | null): ExperienceEntry[] {
    const idSet = new Set<ExperienceId>();
    for (const r of this.db.all(
      "SELECT DISTINCT entry_id FROM experience_undo_log WHERE task_id = ? AND undone = 0 AND action IN ('created', 'updated')",
      taskId,
    )) idSet.add(String(r.entry_id) as ExperienceId);
    for (const r of this.db.all(
      "SELECT id FROM workspace_experiences WHERE source_task_id = ? AND status = 'active'",
      taskId,
    )) idSet.add(String(r.id) as ExperienceId);
    if (idSet.size === 0) return [];
    const ids = [...idSet];
    const ws = this.wsCond('', projectDir, repoKey);
    return this.db.all(
      `SELECT * FROM workspace_experiences
       WHERE id IN (${ids.map(() => '?').join(',')}) AND ${ws.sql} AND status = 'active'
       ORDER BY scope ASC, seat_handle ASC, updated_at DESC, id ASC`,
      ...ids, ...ws.params,
    ).map((r) => this.toEntry(r));
  }

  listOverloadedScopesWithZeroHit(projectDir: AbsPath, excludeIds: ExperienceId[], threshold: number, repoKey?: string | null): OverloadedScopeZeroHit[] {
    const ws = this.wsCond('', projectDir, repoKey);
    const excludeClause = excludeIds.length > 0 ? ` AND id NOT IN (${excludeIds.map(() => '?').join(',')})` : '';
    return this.db.all(
      `SELECT scope, seat_handle,
              COUNT(*) AS active_cnt,
              SUM(CASE WHEN hit_count = 0 AND pinned = 0${excludeClause} THEN 1 ELSE 0 END) AS zero_hit_old_cnt
       FROM workspace_experiences
       WHERE ${ws.sql} AND status = 'active'
       GROUP BY scope, seat_handle
       HAVING COUNT(*) > ? AND zero_hit_old_cnt > 0
       ORDER BY scope ASC, seat_handle ASC`,
      ...excludeIds, ...ws.params, threshold,
    ).map((r) => ({
      scope: r.scope as ExperienceScope,
      seatHandle: r.seat_handle == null ? null : String(r.seat_handle),
      activeCount: Number(r.active_cnt ?? 0),
      zeroHitOldCount: Number(r.zero_hit_old_cnt ?? 0),
    }));
  }

  hasTaskSeatRecorded(taskId: TaskId, seatHandle: string): boolean {
    return Boolean(this.db.get('SELECT 1 FROM experience_undo_log WHERE task_id = ? AND actor_handle = ? AND undone = 0 LIMIT 1', taskId, seatHandle) || this.db.get('SELECT 1 FROM workspace_experiences WHERE source_task_id = ? AND source_seat_handle = ? LIMIT 1', taskId, seatHandle));
  }

  listAllInScope(filter: { projectDir: AbsPath; repoKey?: string | null; scope?: ExperienceScope; seatHandle?: string | null; status?: ExperienceStatus | 'all' }): ExperienceEntry[] {
    const ws = this.wsCond('', filter.projectDir, filter.repoKey);
    const where = [ws.sql], params: unknown[] = [...ws.params];
    if (filter.scope) { where.push('scope = ?'); params.push(filter.scope); }
    if (filter.seatHandle !== undefined) { if (filter.seatHandle === null) where.push('seat_handle IS NULL'); else { where.push('seat_handle = ?'); params.push(filter.seatHandle); } }
    if (filter.status && filter.status !== 'all') { where.push('status = ?'); params.push(filter.status); }
    return this.db.all(`SELECT * FROM workspace_experiences WHERE ${where.join(' AND ')} ORDER BY pinned DESC, updated_at DESC, hit_count DESC, created_at DESC`, ...params).map((r) => this.toEntry(r));
  }

  listAllInWorkspace(projectDir: AbsPath, repoKey?: string | null): ExperienceEntry[] {
    const ws = this.wsCond('', projectDir, repoKey);
    return this.db.all(`SELECT * FROM workspace_experiences WHERE ${ws.sql} ORDER BY scope ASC, seat_handle ASC, status ASC, pinned DESC, updated_at DESC`, ...ws.params).map((r) => this.toEntry(r));
  }

  insertUndoLog(rec: Omit<ExperienceUndoRecord, 'undone' | 'undoneAt'>): void {
    this.db.run(
      'INSERT INTO experience_undo_log(task_id,seq,entry_id,project_dir,actor_handle,action,before_json,after_json,before_version,after_version,undone,undone_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,0,NULL,?)',
      rec.taskId, rec.seq, rec.entryId, rec.projectDir, rec.actorHandle, rec.action, rec.before ? j(rec.before) : null, j(rec.after), rec.beforeVersion, rec.afterVersion, rec.createdAt,
    );
  }

  getUndoLog(taskId: TaskId, seq: BoardSeq): ExperienceUndoRecord | null {
    const r = this.db.get('SELECT * FROM experience_undo_log WHERE task_id = ? AND seq = ?', taskId, seq);
    return r ? {
      taskId: r.task_id as TaskId, seq: Number(r.seq) as BoardSeq, entryId: r.entry_id as ExperienceId, projectDir: r.project_dir as AbsPath,
      actorHandle: String(r.actor_handle), action: r.action as ExperienceUndoRecord['action'],
      before: r.before_json ? pj<ExperienceSnapshot | null>(r.before_json, null) : null,
      after: pj<ExperienceSnapshot>(r.after_json, null as unknown as ExperienceSnapshot),
      beforeVersion: Number(r.before_version ?? 0), afterVersion: Number(r.after_version ?? 0),
      undone: Boolean(r.undone), undoneAt: r.undone_at == null ? null : Number(r.undone_at), createdAt: Number(r.created_at),
    } : null;
  }

  markUndoLogUndone(taskId: TaskId, seq: BoardSeq, undoneAt: number): void {
    this.db.run('UPDATE experience_undo_log SET undone = 1, undone_at = ? WHERE task_id = ? AND seq = ?', undoneAt, taskId, seq);
  }

  bumpMirrorDirtyGen(projectDir: AbsPath, repoKey?: string | null): number {
    this.db.run(
      'INSERT INTO experience_mirror_state(project_dir, repo_key, dirty_gen, synced_gen) VALUES (?, ?, 1, 0) ON CONFLICT(project_dir) DO UPDATE SET dirty_gen = dirty_gen + 1, repo_key = COALESCE(excluded.repo_key, experience_mirror_state.repo_key)',
      projectDir, repoKey ?? null,
    );
    return Number(this.db.get('SELECT dirty_gen FROM experience_mirror_state WHERE project_dir = ?', projectDir)?.dirty_gen ?? 1);
  }

  markMirrorSynced(projectDir: AbsPath, repoKey?: string | null): void {
    this.db.run(
      'INSERT INTO experience_mirror_state(project_dir, repo_key, dirty_gen, synced_gen) VALUES (?, ?, 0, 0) ON CONFLICT(project_dir) DO UPDATE SET synced_gen = dirty_gen, repo_key = COALESCE(excluded.repo_key, experience_mirror_state.repo_key)',
      projectDir, repoKey ?? null,
    );
  }

  backfillMirrorRepoKey(projectDir: AbsPath, repoKey: string): boolean {
    if (!repoKey) return false;
    return Number(
      this.db.run(
        'UPDATE experience_mirror_state SET repo_key = ?, dirty_gen = dirty_gen + 1 WHERE project_dir = ? AND repo_key IS NULL',
        repoKey, projectDir,
      ).changes ?? 0,
    ) > 0;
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

  listMirrorDirtyDirs(): AbsPath[] { return this.db.all('SELECT project_dir FROM experience_mirror_state WHERE synced_gen < dirty_gen').map((r) => String(r.project_dir) as AbsPath); }

  migrateSeatHandle(projectDir: AbsPath, oldHandle: string, newHandle: string, updatedAt: number, repoKey?: string | null): number {
    if (oldHandle === newHandle) return 0;
    const normDir = normalizeProjectDir(projectDir);
    const effectiveRepoKey = repoKey === undefined ? resolveRepoKey(normDir) : repoKey;
    if (effectiveRepoKey) this.backfillRepoKey(normDir, effectiveRepoKey);
    const ws = this.wsCond('', normDir, effectiveRepoKey);

    // Protect sibling clones that still have live/roster seats using oldHandle or newHandle
    // (normalize both sides via normalizeProjectDir to handle macOS /var -> /private/var symlinks).
    const protectedDirs: AbsPath[] = [];
    if (effectiveRepoKey) {
      const busyDirs = new Set<string>();
      for (const r of this.db.all('SELECT DISTINCT project_dir FROM workspace_members WHERE handle IN (?, ?)', oldHandle, newHandle)) {
        if (typeof r.project_dir === 'string' && r.project_dir) busyDirs.add(normalizeProjectDir(r.project_dir));
      }
      for (const r of this.db.all(
        "SELECT DISTINCT t.project_dir FROM seats s JOIN tasks t ON t.id = s.task_id WHERE t.project_dir IS NOT NULL AND t.status <> 'archived' AND s.lifecycle <> 'dismissed' AND s.handle IN (?, ?)",
        oldHandle, newHandle,
      )) {
        if (typeof r.project_dir === 'string' && r.project_dir) busyDirs.add(normalizeProjectDir(r.project_dir));
      }
      busyDirs.delete(normDir);
      for (const d of busyDirs) protectedDirs.push(d as AbsPath);
    }

    const protectClause = protectedDirs.length > 0 ? ` AND project_dir NOT IN (${protectedDirs.map(() => '?').join(',')})` : '';
    return Number(
      this.db.run(
        `UPDATE workspace_experiences
         SET seat_handle = ?, updated_at = ?
         WHERE ${ws.sql}
           AND scope = 'seat'
           AND seat_handle = ?${protectClause}`,
        newHandle, updatedAt, ...ws.params, oldHandle, ...protectedDirs,
      ).changes ?? 0,
    );
  }

  private syncFts(e: ExperienceEntry): void {
    this.db.run('DELETE FROM experience_fts WHERE entry_id = ?', e.id);
    this.db.run('INSERT INTO experience_fts(entry_id, project_dir, title, detail, paths) VALUES (?,?,?,?,?)', e.id, e.projectDir, e.title, e.detail, e.paths.join(' '));
  }

  private toEntry(r: Row): ExperienceEntry {
    return {
      id: r.id as ExperienceId, projectDir: r.project_dir as AbsPath, scope: r.scope as ExperienceScope,
      seatHandle: r.seat_handle == null ? null : String(r.seat_handle), category: r.category as ExperienceCategory,
      title: String(r.title), detail: String(r.detail), paths: pj<string[]>(r.paths_json, []),
      status: r.status as ExperienceStatus, pinned: Boolean(r.pinned),
      sourceTaskId: (r.source_task_id ?? null) as TaskId | null, sourceSeatHandle: r.source_seat_handle == null ? null : String(r.source_seat_handle),
      sourceModelId: r.source_model_id == null ? null : String(r.source_model_id), sourceBackend: (r.source_backend ?? null) as BackendKind | null,
      hitCount: Number(r.hit_count ?? 0), createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
    };
  }
}
