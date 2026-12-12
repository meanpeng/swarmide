import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PERMISSION_SETTINGS_KEY } from '../src/orchestrator/permission-settings';
import { kernelPkgDir } from './helpers/replay';

const dir = path.resolve(kernelPkgDir(), '../../scripts/migrate');
const script = path.join(dir, 'plan-c-v8-to-v9.mjs');

test('v8 migration preserves settings and board history and converts live orchestration state', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-v9-fixture-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, 'v8.sqlite'),
    target = path.join(tmp, 'v9.sqlite');
  const db = new DatabaseSync(source);
  const settings = JSON.stringify({ aiAutoApproval: { enabled: true, threshold: 0.8, apiKey: 'fixture-value' } });
  try {
    db.exec(fs.readFileSync(path.join(dir, 'schema-v8.sql'), 'utf8'));
    db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run(PERMISSION_SETTINGS_KEY, settings);
    db.exec(`
      INSERT INTO tasks(id, title, status, created_at, updated_at, contract_json)
        VALUES ('task', 'fixture', 'active', 1, 1, '{"deliveryChecks":["test"],"integrationChecks":["test","build"],"doneCriteria":["ok"],"constraints":[],"outOfScope":[]}');
      INSERT INTO seats(id, task_id, handle, role, role_category, charter_json, backend, model_id, permission, access, lifecycle, proposal_seq, created_at)
        VALUES ('lead', 'task', '主控', 'lead', 'lead', '{}', 'codex', 'fixture', 'ask', 'write', 'active', NULL, 1),
        ('author', 'task', '成员', 'member', 'impl', '{}', 'codex', 'fixture', 'auto_edit', 'write', 'active', NULL, 1),
        ('history', 'task', '历史', 'member', 'impl', '{}', 'codex', 'fixture', 'read_only', 'read', 'active', NULL, 1),
        ('proposed', 'task', '候选', 'member', 'impl', '{}', 'codex', 'fixture', 'auto_edit', 'write', 'proposed', 3, 1);
      UPDATE tasks SET lead_seat_id = 'lead';
      INSERT INTO workspace_experiences(id, project_dir, scope, category, title, detail, created_at, updated_at)
        VALUES ('exp', '/fixture', 'shared', 'convention', 'Fixture', 'searchable history', 1, 1);
      INSERT INTO experience_fts(entry_id, project_dir, title, detail, paths)
        VALUES ('exp', '/fixture', 'Fixture', 'searchable history', '');
      INSERT INTO assignments(id, task_id, seat_id, title, brief, state, created_at, updated_at)
        VALUES ('as-working', 'task', 'author', '旧派工', 'fixture', 'briefed', 1, 1),
        ('as-user', 'task', 'author', '用户仲裁', 'fixture', 'escalated', 1, 1),
        ('as-lead', 'task', 'author', '主控仲裁', 'fixture', 'escalated', 1, 1);
      INSERT INTO board_events(task_id, seq, kind, from_kind, body, created_at)
        VALUES ('task', 1, 'gate', 'kernel', 'old review', 1), ('task', 2, 'gate', 'kernel', 'old lead review', 1),
        ('task', 3, 'gate', 'kernel', 'old staffing', 1), ('task', 4, 'gate', 'kernel', 'old roster change', 1);
      INSERT INTO gates(task_id, seq, kind, status, owner, state_json, created_at, updated_at)
        VALUES ('task', 1, 'review_escalation', 'pending', 'user', '{"assignmentId":"as-user","status":"pending"}', 1, 1),
        ('task', 2, 'review_escalation', 'pending', 'lead', '{"assignmentId":"as-lead","status":"pending"}', 1, 1),
        ('task', 3, 'staffing_proposal', 'pending', 'user', '{"status":"pending"}', 1, 1),
        ('task', 4, 'roster_change', 'pending', 'user', '{"status":"pending"}', 1, 1);
      INSERT INTO deliveries(task_id, seq, seat_id, mode) VALUES ('task', 2, 'lead', 'lead'), ('task', 4, 'history', 'direct');
      UPDATE deliveries SET state = 'consumed' WHERE seat_id = 'history';
      UPDATE seats SET lifecycle = 'dismissed' WHERE id = 'history';
    `);
  } finally {
    db.close();
  }

  const bytes = fs.readFileSync(source);
  const run = (from: string, to: string) => spawnSync(process.execPath, [script, from, to], { encoding: 'utf8' });
  const migrated = run(source, target);
  assert.equal(migrated.status, 0, migrated.stderr);
  assert.deepEqual(fs.readFileSync(source), bytes);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.notEqual(run(source, source).status, 0);
  assert.notEqual(run(source, target).status, 0);
  const wrongSource = path.join(tmp, 'wrong.sqlite');
  assert.notEqual(run(target, wrongSource).status, 0);
  assert.equal(fs.existsSync(wrongSource), false);

  const v9 = new DatabaseSync(target);
  try {
    assert.deepEqual(v9.prepare('PRAGMA foreign_key_check').all(), []);
    const value = (key: string) => v9.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
    assert.equal(value('schema_version'), '9');
    assert.equal(value(PERMISSION_SETTINGS_KEY), settings);
    assert.deepEqual(JSON.parse(String(v9.prepare('SELECT contract_json FROM tasks').get()?.contract_json)), {
      doneCriteria: ['ok'],
      constraints: [],
      outOfScope: [],
      deliveryChecks: ['test', 'build'],
    });
    assert.deepEqual(
      v9
        .prepare('SELECT state FROM assignments ORDER BY id')
        .all()
        .map((row) => row.state),
      ['arbitrating', 'needs_user', 'working'],
    );
    assert.deepEqual(
      v9
        .prepare('SELECT status FROM gates ORDER BY seq')
        .all()
        .map((row) => row.status),
      ['pending', 'resolved', 'resolved', 'resolved'],
    );
    assert.deepEqual(
      v9
        .prepare('SELECT state FROM deliveries ORDER BY seq')
        .all()
        .map((row) => row.state),
      ['failed', 'consumed', 'pending'],
    );
    assert.equal(v9.prepare("SELECT lifecycle FROM seats WHERE id = 'proposed'").get()?.lifecycle, 'dismissed');
    assert.equal(v9.prepare('SELECT count(*) AS n FROM board_events').get()?.n, 5);
    assert.equal(v9.prepare('SELECT seat_id FROM deliveries WHERE seq = 5').get()?.seat_id, 'lead');
    assert.equal(
      v9.prepare("SELECT json_extract(payload_json, '$.type') AS type FROM board_events WHERE seq = 5").get()?.type,
      'arbitration_pending',
    );
    assert.equal(v9.prepare("SELECT entry_id FROM experience_fts WHERE experience_fts MATCH 'searchable'").get()?.entry_id, 'exp');
    assert.throws(() => v9.exec("UPDATE board_events SET body = 'edited'"), /immutable/);
    assert.throws(
      () => v9.exec("INSERT INTO deliveries(task_id, seq, seat_id, mode) VALUES ('task', 1, 'history', 'direct')"),
      /seat not active/,
    );
  } finally {
    v9.close();
  }
});
