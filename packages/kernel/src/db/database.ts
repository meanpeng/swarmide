import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export type Row = Record<string, any>;
export const SCHEMA_VERSION = '2' as const;
const KNOWN_LEGACY = new Set(['1']);
export const LEGACY_PATCH_TABLES = [
  'task_ext', 'seat_ext', 'staffing_proposals', 'session_stats', 'assignment_ext', 'nongit_write_lock', 'seat_roster_origin',
] as const;

export interface DatabaseOptions {
  sqlDir?: string;
  busyTimeoutMs?: number;
}

export const j = (v: unknown): string => JSON.stringify(v ?? null);
export const pj = <T>(s: unknown, fallback: T): T => {
  if (typeof s !== 'string') return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};
export const defaultSqlDir = (): string => path.dirname(fileURLToPath(import.meta.url));

const hasNonEmpty = (p: string) => { try { return fs.existsSync(p) && fs.statSync(p).size > 0; } catch { return false; } };

function backupTimestamp(d: Date): string {
  const p = (n: number, l = 2) => String(n).padStart(l, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

type SchemaInspection = { kind: 'empty' } | { kind: 'v2' } | { kind: 'legacy'; versionTag: string };

function inspectSchema(db: DatabaseSync): SchemaInspection {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Row[]).map((r) => String(r.name));
  if (tables.length === 0) return { kind: 'empty' };
  const set = new Set(tables);
  const raw = set.has('meta')
    ? ((db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as Row | undefined)?.value ?? null)
    : null;
  const ver = typeof raw === 'string' ? raw : null;
  if (ver !== null && ver !== SCHEMA_VERSION && !KNOWN_LEGACY.has(ver)) {
    throw new Error(`Unsupported database schema_version '${ver}' (expected '${SCHEMA_VERSION}'); original database preserved untouched.`);
  }
  if (ver === SCHEMA_VERSION) return { kind: 'v2' };
  if (ver === null && !LEGACY_PATCH_TABLES.some((t) => set.has(t))) {
    throw new Error('Unrecognized database schema (missing meta.schema_version); original database preserved untouched.');
  }
  const clean = (ver ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  return { kind: 'legacy', versionTag: clean ? (clean.startsWith('v') ? clean : `v${clean}`) : 'legacy' };
}

function backupAndResetIfLegacy(file: string, schemaSql: string, busyTimeoutMs: number): string | null {
  if (!fs.existsSync(file) || (!hasNonEmpty(file) && !hasNonEmpty(`${file}-wal`))) return null;
  const probe = new DatabaseSync(file);
  let initial: SchemaInspection;
  try {
    probe.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))};`);
    initial = inspectSchema(probe);
  } finally { probe.close(); }
  if (initial.kind !== 'legacy') return null;

  const lockPath = `${file}.v2-upgrade.lock`;
  let lockFd: number;
  try { lockFd = fs.openSync(lockPath, 'wx'); }
  catch (err) { throw new Error(`Cannot upgrade legacy database: another upgrade is already in progress (${lockPath}); original database preserved.`, { cause: err }); }

  const backupsDir = path.join(path.dirname(file), 'backups');
  const base = path.basename(file);
  const staging = path.join(path.dirname(file), `.${base}.v2-staging-${process.pid}-${Date.now()}.tmp`);
  let backupTmp: string | null = null;
  let exclusive: DatabaseSync | null = null;
  let replaced = false;

  try {
    exclusive = new DatabaseSync(file);
    exclusive.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    const confirmed = inspectSchema(exclusive);
    exclusive.exec('COMMIT;');
    if (confirmed.kind !== 'legacy') return null;

    const cp = exclusive.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as Row | undefined;
    if (cp && (Number(cp.busy ?? 0) !== 0 || (Number(cp.log ?? -1) !== -1 && Number(cp.checkpointed ?? -1) < Number(cp.log)))) {
      throw new Error(`Cannot upgrade legacy database while another connection is active (wal_checkpoint busy=${cp.busy}); original database preserved.`);
    }
    const mode = String((exclusive.prepare('PRAGMA journal_mode = DELETE').get() as Row | undefined)?.journal_mode ?? '').toLowerCase();
    if (mode !== 'delete') throw new Error(`Cannot obtain exclusive DELETE journal mode (got '${mode}'); original database preserved.`);

    const staged = new DatabaseSync(staging, { enableForeignKeyConstraints: true });
    try { staged.exec('PRAGMA journal_mode = DELETE; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;'); staged.exec(schemaSql); }
    finally { staged.close(); }

    fs.mkdirSync(backupsDir, { recursive: true });
    const ts = backupTimestamp(new Date());
    let backupPath = path.join(backupsDir, `${base}.${confirmed.versionTag}-${ts}.bak`);
    for (let i = 1; fs.existsSync(backupPath); i++) backupPath = path.join(backupsDir, `${base}.${confirmed.versionTag}-${ts}-${i}.bak`);
    backupTmp = `${backupPath}.tmp`;
    fs.copyFileSync(file, backupTmp);
    const check = new DatabaseSync(backupTmp, { readOnly: true });
    try {
      const status = String(Object.values((check.prepare('PRAGMA quick_check(1)').get() as Row | undefined) ?? {})[0] ?? '');
      if (status.toLowerCase() !== 'ok') throw new Error(`Backup verification failed (${status || 'unknown'}); original database preserved untouched.`);
    } finally { check.close(); }
    fs.renameSync(backupTmp, backupPath);
    backupTmp = null;

    for (const sfx of ['-wal', '-shm']) {
      if (hasNonEmpty(`${file}${sfx}`)) throw new Error(`Cannot publish v2 database while non-empty legacy sidecar ${base}${sfx} remains; original database preserved.`);
      fs.rmSync(`${file}${sfx}`, { force: true });
    }
    fs.renameSync(staging, file);
    replaced = true;
    return backupPath;
  } finally {
    try { exclusive?.close(); } catch { /* ignore */ }
    if (!replaced) fs.rmSync(staging, { force: true });
    if (backupTmp) fs.rmSync(backupTmp, { force: true });
    try { fs.closeSync(lockFd); } catch { /* ignore */ }
    fs.rmSync(lockPath, { force: true });
  }
}

export class KernelDatabase {
  readonly db: DatabaseSync;
  readonly file: string;
  readonly rebuiltFromBackup: string | null;
  private depth = 0;
  private readonly stmts = new Map<string, StatementSync>();

  constructor(file: string, sqlDirOrOpts: string | DatabaseOptions = defaultSqlDir()) {
    const opts: DatabaseOptions = typeof sqlDirOrOpts === 'string' ? { sqlDir: sqlDirOrOpts } : sqlDirOrOpts;
    const sqlDir = opts.sqlDir ?? defaultSqlDir();
    const busyTimeoutMs = opts.busyTimeoutMs ?? 5000;
    const schemaSql = fs.readFileSync(path.join(sqlDir, 'schema.sql'), 'utf8');
    this.file = file;
    if (file !== ':memory:') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      this.rebuiltFromBackup = backupAndResetIfLegacy(file, schemaSql, busyTimeoutMs);
    } else {
      this.rebuiltFromBackup = null;
    }
    this.db = new DatabaseSync(file, { enableForeignKeyConstraints: true });
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}; PRAGMA synchronous = NORMAL;`);
    this.db.exec(schemaSql);
    this.tx(() => {
      const columns = new Set(this.all('PRAGMA table_info(engine_sessions)').map((row) => row.name));
      for (const column of ['cache_input_tokens', 'cached_input_tokens']) {
        if (!columns.has(column)) this.run(`ALTER TABLE engine_sessions ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
      }
      if (!columns.has('output_reported_turns')) {
        this.run('ALTER TABLE engine_sessions ADD COLUMN output_reported_turns INTEGER NOT NULL DEFAULT 0');
        // Historical sessions with non-zero output_tokens clearly reported output; zero-token rows may be unreported.
        this.run('UPDATE engine_sessions SET output_reported_turns = turns WHERE output_tokens > 0');
      }
      const expCols = new Set(this.all('PRAGMA table_info(workspace_experiences)').map((row) => row.name));
      if (!expCols.has('repo_key')) {
        this.run('ALTER TABLE workspace_experiences ADD COLUMN repo_key TEXT');
      }
      this.run('CREATE INDEX IF NOT EXISTS workspace_exp_repo_key ON workspace_experiences(repo_key, scope, seat_handle, status, pinned DESC, updated_at DESC) WHERE repo_key IS NOT NULL');
      const mirrorCols = new Set(this.all('PRAGMA table_info(experience_mirror_state)').map((row) => row.name));
      if (!mirrorCols.has('repo_key')) {
        this.run('ALTER TABLE experience_mirror_state ADD COLUMN repo_key TEXT');
      }
      this.migrateTalentColumns();
    });
  }

  /** Additive, idempotent model-résumé columns; legacy rows keep working and are backfilled losslessly. */
  private migrateTalentColumns(): void {
    const addColumns = (table: string, defs: [string, string][]) => {
      const have = new Set(this.all(`PRAGMA table_info(${table})`).map((row) => row.name));
      for (const [name, def] of defs) if (!have.has(name)) this.run(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
    };
    addColumns('field_records', [
      ['status', 'TEXT'], ['profile_key', 'TEXT'], ['backend', 'TEXT'], ['model_id', 'TEXT'], ['effort', 'TEXT'],
      ['role_category', 'TEXT'], ['seat_id', 'TEXT'], ['segment_id', 'TEXT'], ['evaluator', 'TEXT'],
      ['attribution_quality', 'TEXT'], ['confounders_json', "TEXT NOT NULL DEFAULT '[]'"], ['task_label', 'TEXT'],
      ['project_hash', 'TEXT'], ['dedupe_key', 'TEXT'], ['batch_seq', 'INTEGER'], ['decided_at', 'INTEGER'],
      ['revoked_at', 'INTEGER'], ['revoke_reason', 'TEXT'], ['legacy_source_key', 'TEXT'],
    ]);
    this.run("UPDATE field_records SET status = CASE WHEN confirmed_by_user = 1 THEN 'confirmed' ELSE 'draft' END WHERE status IS NULL");
    this.run("UPDATE field_records SET attribution_quality = 'legacy' WHERE attribution_quality IS NULL");
    // Pin immutable legacy source fingerprints for all pre-existing records on open/migration so later task/rename or summary edits cannot break roster.md dedup.
    this.run(`UPDATE field_records SET legacy_source_key = json_object(
      'seatHandle', seat_handle,
      'summary', summary,
      'createdAt', created_at,
      'modelId', COALESCE(model_id, (SELECT model_id FROM talent_candidates WHERE id = field_records.candidate_id)),
      'effort', COALESCE(effort, (SELECT effort FROM talent_candidates WHERE id = field_records.candidate_id)),
      'taskTitle', (SELECT title FROM tasks WHERE id = field_records.task_id)
    ) WHERE legacy_source_key IS NULL`);
    this.run('CREATE UNIQUE INDEX IF NOT EXISTS field_records_dedupe ON field_records(dedupe_key) WHERE dedupe_key IS NOT NULL');
    this.run('CREATE INDEX IF NOT EXISTS field_records_profile ON field_records(profile_key, status)');
    this.run('CREATE INDEX IF NOT EXISTS field_records_task ON field_records(task_id, status)');

    addColumns('seat_model_segments', [
      ['output_tokens', 'INTEGER NOT NULL DEFAULT 0'],
      ['output_turns', 'INTEGER NOT NULL DEFAULT 0'],
    ]);

    addColumns('review_verdicts', [['raw_blockers_count', 'INTEGER'], ['auto_demoted_count', 'INTEGER NOT NULL DEFAULT 0'], ['segment_id', 'TEXT']]);
    addColumns('brainstorm_entries', [['segment_id', 'TEXT']]);
    // Legacy verdicts: raw = surviving blockers + blockers demoted by arbitration or by the missing-field sanitizer
    // (both were recorded as tagged suggestions), so the backfill loses nothing that the old rows still carry.
    this.run(`UPDATE review_verdicts SET
      auto_demoted_count = (SELECT COUNT(*) FROM json_each(review_verdicts.suggestions_json) WHERE json_each.value LIKE '[降级为建议·缺%'),
      raw_blockers_count = json_array_length(blockers_json) + (
        SELECT COUNT(*) FROM json_each(review_verdicts.suggestions_json)
        WHERE json_each.value LIKE '[主控仲裁降级]%' OR json_each.value LIKE '[降级为建议·缺%'
      ) WHERE raw_blockers_count IS NULL`);
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      if (this.stmts.size > 512) this.stmts.clear();
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  close(): void { this.stmts.clear(); this.db.close(); }

  pragma(name: string): unknown {
    const row = this.db.prepare(`PRAGMA ${name}`).get() as Row | undefined;
    return row ? Object.values(row)[0] : undefined;
  }

  tx<T>(fn: () => T): T {
    const level = this.depth;
    const sp = `sp_${level}`;
    this.db.exec(level === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
    this.depth = level + 1;
    try {
      const out = fn();
      this.db.exec(level === 0 ? 'COMMIT' : `RELEASE ${sp}`);
      this.depth = level;
      return out;
    } catch (err) {
      try {
        if (level === 0) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); }
        else this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
      } finally { this.depth = level; }
      throw err;
    }
  }

  run(sql: string, ...params: any[]): { changes: number | bigint } { return this.stmt(sql).run(...params); }
  get(sql: string, ...params: any[]): Row | undefined { return this.stmt(sql).get(...params) as Row | undefined; }
  all(sql: string, ...params: any[]): Row[] { return this.stmt(sql).all(...params) as Row[]; }

  getMeta(key: string): string | null {
    const r = this.get('SELECT value FROM meta WHERE key = ?', key);
    return r && typeof r.value === 'string' ? r.value : null;
  }

  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }
}
