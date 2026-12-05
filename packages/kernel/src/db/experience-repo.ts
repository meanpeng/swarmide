import type {
  AbsPath, BackendKind, BoardSeq, ExperienceCategory, ExperienceEntry, ExperienceId,
  ExperienceScope, ExperienceSnapshot, ExperienceStatus, TaskId,
} from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';

export interface ExperienceUndoRecord {
  taskId: TaskId; seq: BoardSeq; entryId: ExperienceId; projectDir: AbsPath; actorHandle: string;
  action: 'created' | 'updated' | 'expired'; before: ExperienceSnapshot | null; after: ExperienceSnapshot;
  beforeVersion: number; afterVersion: number; undone: boolean; undoneAt: number | null; createdAt: number;
}
export interface ExperienceQueryFilter {
  projectDir: AbsPath; scope?: ExperienceScope; seatHandle?: string | null; status?: ExperienceStatus | 'all';
  category?: ExperienceCategory; query?: string; limit?: number; offset?: number;
}
export interface ScopeActiveCount { scope: ExperienceScope; seatHandle: string | null; activeCount: number; }

const escapeLike = (s: string) => s.replace(/[%_\\]/g, (c) => '\\' + c);

export class ExperienceRepo {
  constructor(private readonly db: KernelDatabase) {}

  insert(e: ExperienceEntry): ExperienceEntry {
    this.db.tx(() => {
      this.db.run(
        `INSERT INTO workspace_experiences(id,project_dir,scope,seat_handle,category,title,detail,paths_json,status,pinned,source_task_id,source_seat_handle,source_model_id,source_backend,hit_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        e.id, e.projectDir, e.scope, e.scope === 'shared' ? null : e.seatHandle, e.category, e.title, e.detail, j(e.paths),
        e.status, e.pinned ? 1 : 0, e.sourceTaskId, e.sourceSeatHandle, e.sourceModelId, e.sourceBackend, e.hitCount, e.createdAt, e.updatedAt,
      );
      this.db.run('INSERT OR REPLACE INTO experience_versions(entry_id, version) VALUES (?, 1)', e.id);
      this.syncFts(e);
    });
    return this.get(e.id)!;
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
    const where = ['e.project_dir = ?'], params: unknown[] = [filter.projectDir];
    if (filter.scope) { where.push('e.scope = ?'); params.push(filter.scope); }
    if (filter.seatHandle !== undefined) { if (filter.seatHandle === null) where.push('e.seat_handle IS NULL'); else { where.push('e.seat_handle = ?'); params.push(filter.seatHandle); } }
    if (filter.status && filter.status !== 'all') { where.push('e.status = ?'); params.push(filter.status); }
    if (filter.category) { where.push('e.category = ?'); params.push(filter.category); }
    const limit = filter.limit ? Math.min(Math.max(Math.trunc(filter.limit), 1), 500) : 500;
    const offset = filter.offset ? Math.max(Math.trunc(filter.offset), 0) : 0;
    const tokens = (filter.query ?? '').trim().split(/\s+/).filter(Boolean);
    if (tokens.length > 0 && tokens.every((t) => [...t].length >= 3)) {
      const from = `experience_fts f JOIN workspace_experiences e ON e.id = f.entry_id WHERE f.project_dir = ? AND experience_fts MATCH ? AND ${where.join(' AND ')}`;
      const base = [filter.projectDir, tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' '), ...params];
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

  listForPrompt(projectDir: AbsPath, scope: ExperienceScope, seatHandle: string | null, limit: number): { entries: ExperienceEntry[]; total: number } {
    const cond = scope === 'shared' ? "project_dir = ? AND scope = 'shared' AND status = 'active'" : "project_dir = ? AND scope = 'seat' AND seat_handle = ? AND status = 'active'";
    const args = scope === 'shared' ? [projectDir] : [projectDir, seatHandle ?? ''];
    const total = Number(this.db.get(`SELECT COUNT(*) AS cnt FROM workspace_experiences WHERE ${cond}`, ...args)?.cnt ?? 0);
    if (total === 0) return { entries: [], total: 0 };
    return { entries: this.db.all(`SELECT * FROM workspace_experiences WHERE ${cond} ORDER BY pinned DESC, updated_at DESC, hit_count DESC, created_at DESC LIMIT ?`, ...args, limit).map((r) => this.toEntry(r)), total };
  }

  listSeatHandles(projectDir: AbsPath): string[] {
    return this.db.all("SELECT DISTINCT seat_handle FROM workspace_experiences WHERE project_dir = ? AND scope = 'seat' AND seat_handle IS NOT NULL ORDER BY seat_handle ASC", projectDir).map((r) => String(r.seat_handle));
  }

  countActiveByScope(projectDir: AbsPath): ScopeActiveCount[] {
    return this.db.all("SELECT scope, seat_handle, COUNT(*) AS cnt FROM workspace_experiences WHERE project_dir = ? AND status = 'active' GROUP BY scope, seat_handle ORDER BY scope ASC, seat_handle ASC", projectDir)
      .map((r) => ({ scope: r.scope as ExperienceScope, seatHandle: r.seat_handle == null ? null : String(r.seat_handle), activeCount: Number(r.cnt ?? 0) }));
  }

  hasTaskSeatRecorded(taskId: TaskId, seatHandle: string): boolean {
    return Boolean(this.db.get('SELECT 1 FROM experience_undo_log WHERE task_id = ? AND actor_handle = ? AND undone = 0 LIMIT 1', taskId, seatHandle) || this.db.get('SELECT 1 FROM workspace_experiences WHERE source_task_id = ? AND source_seat_handle = ? LIMIT 1', taskId, seatHandle));
  }

  listAllInScope(filter: { projectDir: AbsPath; scope?: ExperienceScope; seatHandle?: string | null; status?: ExperienceStatus | 'all' }): ExperienceEntry[] {
    const where = ['project_dir = ?'], params: unknown[] = [filter.projectDir];
    if (filter.scope) { where.push('scope = ?'); params.push(filter.scope); }
    if (filter.seatHandle !== undefined) { if (filter.seatHandle === null) where.push('seat_handle IS NULL'); else { where.push('seat_handle = ?'); params.push(filter.seatHandle); } }
    if (filter.status && filter.status !== 'all') { where.push('status = ?'); params.push(filter.status); }
    return this.db.all(`SELECT * FROM workspace_experiences WHERE ${where.join(' AND ')} ORDER BY pinned DESC, updated_at DESC, hit_count DESC, created_at DESC`, ...params).map((r) => this.toEntry(r));
  }

  listAllInWorkspace(projectDir: AbsPath): ExperienceEntry[] {
    return this.db.all('SELECT * FROM workspace_experiences WHERE project_dir = ? ORDER BY scope ASC, seat_handle ASC, status ASC, pinned DESC, updated_at DESC', projectDir).map((r) => this.toEntry(r));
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

  bumpMirrorDirtyGen(projectDir: AbsPath): number {
    this.db.run('INSERT INTO experience_mirror_state(project_dir, dirty_gen, synced_gen) VALUES (?, 1, 0) ON CONFLICT(project_dir) DO UPDATE SET dirty_gen = dirty_gen + 1', projectDir);
    return Number(this.db.get('SELECT dirty_gen FROM experience_mirror_state WHERE project_dir = ?', projectDir)?.dirty_gen ?? 1);
  }

  markMirrorSynced(projectDir: AbsPath): void { this.db.run('UPDATE experience_mirror_state SET synced_gen = dirty_gen WHERE project_dir = ?', projectDir); }
  listMirrorDirtyDirs(): AbsPath[] { return this.db.all('SELECT project_dir FROM experience_mirror_state WHERE synced_gen < dirty_gen').map((r) => String(r.project_dir) as AbsPath); }

  migrateSeatHandle(projectDir: AbsPath, oldHandle: string, newHandle: string, updatedAt: number): number {
    if (oldHandle === newHandle) return 0;
    return Number(this.db.run("UPDATE workspace_experiences SET seat_handle = ?, updated_at = ? WHERE project_dir = ? AND scope = 'seat' AND seat_handle = ?", newHandle, updatedAt, projectDir, oldHandle).changes ?? 0);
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
