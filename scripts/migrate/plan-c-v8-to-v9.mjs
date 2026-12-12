#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const frozen = (version) => fs.readFileSync(new URL(`./schema-v${version}.sql`, import.meta.url), 'utf8');
const quote = (name) => '"' + name.replaceAll('"', '""') + '"';
const tables = (db) =>
  db
    .prepare('PRAGMA main.table_list')
    .all()
    .filter(({ name, type }) => !name.startsWith('sqlite_') && (type === 'table' || type === 'virtual'))
    .map(({ name }) => name)
    .sort();
const columns = (db, table) =>
  db
    .prepare(`PRAGMA table_info(${quote(table)})`)
    .all()
    .map(({ name }) => name);
const versionOf = (db) => db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;

function checkOffline(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.existsSync(file + suffix)) throw new Error('Use an offline SQLite file with no WAL, SHM, or journal sidecar');
  }
}

function convertContract(raw) {
  if (raw === null) return null;
  const { integrationChecks, deliveryChecks, ...contract } = JSON.parse(raw);
  const checks = [...new Set([...(deliveryChecks ?? []), ...(integrationChecks ?? [])])];
  if (checks.length) contract.deliveryChecks = checks;
  return JSON.stringify(contract);
}

function copyTable(source, target, table, oldColumns) {
  const selected = columns(target, table).filter((name) => oldColumns.includes(name));
  const names = selected.map(quote).join(', ');
  const rows = source.prepare(`SELECT ${names} FROM ${quote(table)}`);
  rows.setReadBigInts(true);
  const insert = target.prepare(`INSERT INTO ${quote(table)} (${names}) VALUES (${selected.map(() => '?').join(', ')})`);
  for (const row of rows.iterate()) {
    if (table === 'meta' && row.key === 'schema_version') continue;
    if (table === 'tasks') row.contract_json = convertContract(row.contract_json);
    if (table === 'assignments' && row.state === 'briefed') row.state = 'working';
    if (table === 'assignments' && row.state === 'escalated') row.state = 'arbitrating';
    insert.run(...Object.values(row));
  }
}

function settleOldDecisions(target) {
  target.exec(`
    UPDATE assignments SET state = 'needs_user'
      WHERE state = 'arbitrating' AND EXISTS (
        SELECT 1 FROM gates g WHERE g.task_id = assignments.task_id
          AND g.kind = 'review_escalation' AND g.status = 'pending' AND g.owner = 'user'
          AND json_extract(g.state_json, '$.assignmentId') = assignments.id
      );
    UPDATE seats SET lifecycle = 'dismissed', runtime = 'idle', dismissed_at = created_at,
      status_reason = 'v9 已取消旧版待批招聘，请主控按当前编制重新招聘。'
      WHERE lifecycle = 'proposed' AND EXISTS (
        SELECT 1 FROM gates g WHERE g.task_id = seats.task_id AND g.seq = seats.proposal_seq
          AND g.kind = 'staffing_proposal' AND g.status = 'pending'
      );
    UPDATE deliveries SET state = 'failed'
      WHERE state IN ('pending', 'delivered') AND EXISTS (
        SELECT 1 FROM gates g WHERE g.task_id = deliveries.task_id AND g.seq = deliveries.seq
          AND g.status = 'pending' AND (
            g.kind IN ('roster_change', 'staffing_proposal') OR (g.kind = 'review_escalation' AND g.owner = 'lead')
          )
      );
    UPDATE gates SET status = 'resolved', version = version + 1,
      state_json = json_set(state_json, '$.status', 'resolved', '$.decision', 'superseded',
        '$.resolution', '旧版决策在 v9 迁移时关闭。')
      WHERE status = 'pending' AND (
        kind IN ('roster_change', 'staffing_proposal') OR (kind = 'review_escalation' AND owner = 'lead')
      );
  `);
}

function notifyMigratedArbitrations(target) {
  const open = target.prepare(`
    SELECT a.*, t.lead_seat_id FROM assignments a
      JOIN tasks t ON t.id = a.task_id
      JOIN seats s ON s.task_id = t.id AND s.id = t.lead_seat_id AND s.lifecycle = 'active'
      WHERE a.state = 'arbitrating' AND t.status IN ('active', 'paused')
      ORDER BY a.task_id, a.created_at, a.id
  `);
  const nextSeq = target.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM board_events WHERE task_id = ?');
  const event = target.prepare(`
    INSERT INTO board_events(task_id, seq, kind, from_kind, body, payload_json, created_at)
      VALUES (?, ?, 'system', 'kernel', ?, ?, ?)
  `);
  const delivery = target.prepare("INSERT INTO deliveries(task_id, seq, seat_id, mode) VALUES (?, ?, ?, 'lead')");
  for (const a of open.all()) {
    const { seq } = nextSeq.get(a.task_id);
    const payload = {
      type: 'arbitration_pending',
      assignmentId: a.id,
      authorSeatId: a.seat_id,
      round: a.review_round,
      reviewedSha: a.delivery_sha,
      cause: 'round_limit',
      blockers: [],
      suggestions: [],
      anchor: { assignment: a.id },
      links: { assignment: a.id, seat: a.seat_id },
      severity: 'warn',
    };
    const body = `v9 已接续派工单 ${a.id} 的旧审查升级。请核对历史审查记录，并调用 arbitrate 写明仲裁理由。`;
    event.run(a.task_id, seq, body, JSON.stringify(payload), a.updated_at);
    delivery.run(a.task_id, seq, a.lead_seat_id);
  }
}

/** Migrate a checkpointed, offline database to a new file, leaving board history and source bytes intact. */
export function migratePlanC({ from, to }) {
  const sourcePath = path.resolve(from);
  const targetPath = path.resolve(to);
  if (!fs.statSync(sourcePath).isFile()) throw new Error('Source must be a SQLite file');
  checkOffline(sourcePath);
  checkOffline(targetPath);
  fs.closeSync(fs.openSync(targetPath, 'wx', 0o600));

  let source, target;
  let complete = false;
  try {
    source = new DatabaseSync(sourcePath, { readOnly: true });
    source.exec('BEGIN');
    if (versionOf(source) !== '8') throw new Error('Expected a schema v8 source');
    const spec = new DatabaseSync(':memory:');
    const oldColumns = new Map();
    try {
      spec.exec(frozen(8));
      const sourceTables = tables(source);
      const expectedTables = tables(spec);
      if (JSON.stringify(sourceTables) !== JSON.stringify(expectedTables)) throw new Error('Source tables differ from frozen schema v8');
      for (const table of expectedTables) {
        const expected = columns(spec, table);
        if (JSON.stringify(columns(source, table)) !== JSON.stringify(expected)) throw new Error(`Unexpected columns in ${table}`);
        oldColumns.set(table, expected);
      }
    } finally {
      spec.close();
    }

    target = new DatabaseSync(targetPath, { enableForeignKeyConstraints: false });
    target.exec(frozen(9));
    target.exec('PRAGMA foreign_keys = OFF; BEGIN');
    // Historical deliveries and mentions may refer to seats dismissed since they were inserted.
    const triggers = target.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all();
    for (const { name } of triggers) target.exec(`DROP TRIGGER ${quote(name)}`);
    for (const table of tables(target)) copyTable(source, target, table, oldColumns.get(table));
    settleOldDecisions(target);
    for (const { sql } of triggers) target.exec(sql);
    notifyMigratedArbitrations(target);
    if (target.prepare('PRAGMA foreign_key_check').get()) throw new Error('Migrated database failed foreign key validation');
    if (target.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
      throw new Error('Migrated database failed integrity validation');
    target.exec('COMMIT');
    complete = true;
  } finally {
    target?.close();
    source?.close();
    if (!complete) fs.rmSync(targetPath, { force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [, , from, to, ...extra] = process.argv;
  try {
    if (!from || !to || extra.length) throw new Error('Usage: node scripts/migrate/plan-c-v8-to-v9.mjs SOURCE.sqlite TARGET.sqlite');
    migratePlanC({ from, to });
    console.log('Schema v9 copy created. The source database was preserved.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
