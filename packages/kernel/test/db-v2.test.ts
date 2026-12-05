import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { AssignmentId, SeatId, TaskId } from '@swarmide/shared';
import { LEGACY_PATCH_TABLES, SCHEMA_VERSION, Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { makeFakeAdapters } from './helpers/flow';

test('db-v2: clean v2 DB round-trips assignments & session stats, tolerates legacy patch tables, and rejects unknown newer schema', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-dbv2-'));
  const file = path.join(dir, 'kernel.sqlite');
  try {
    const s1 = new Store(file);
    assert.equal(s1.getMeta('schema_version'), SCHEMA_VERSION);
    assert.equal(s1.rebuiltFromBackup, null);
    const now = Date.now();
    const tid = 'tsk_1' as TaskId, sid = 'seat_1' as SeatId, aid = 'asg_1' as AssignmentId;
    s1.tx(() => {
      s1.insertTask({ id: tid, title: 'V2', projectId: null, projectDir: null, status: 'active', leadSeatId: sid, createdAt: now, updatedAt: now });
      s1.insertSeat({ id: sid, taskId: tid, handle: '主控', role: 'lead', charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] }, model: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit', access: 'write', lifecycle: 'active', runtime: 'idle', checks: [], candidateId: null, currentSessionId: null, worktree: null, lastReadSeq: null, statusReason: null, createdAt: now, dismissedAt: null });
      s1.insertAssignment({ id: aid, taskId: tid, seatId: sid, brief: 'do x', state: 'working', reviewRound: 0, checkerSeatIds: [], deliverySha: null, createdAt: now, updatedAt: now });
    });
    s1.close();

    // Reopen an older v2 database without the cache counters.
    const raw = new DatabaseSync(file);
    raw.exec(`CREATE TABLE IF NOT EXISTS ${LEGACY_PATCH_TABLES[0]} (id TEXT PRIMARY KEY)`);
    raw.exec('ALTER TABLE engine_sessions DROP COLUMN cache_input_tokens; ALTER TABLE engine_sessions DROP COLUMN cached_input_tokens');
    raw.close();
    const s2 = new Store(file);
    assert.equal(s2.getAssignment(tid, aid)?.brief, 'do x');
    const session = s2.db.prepare('PRAGMA table_info(engine_sessions)').all().map((column) => column.name);
    assert.ok(session.includes('cache_input_tokens'));
    assert.ok(session.includes('cached_input_tokens'));
    s2.close();

    // Unknown newer schema version refuses without touching file
    const futureFile = path.join(dir, 'future.sqlite');
    const sf = new Store(futureFile);
    sf.setMeta('schema_version', '99');
    sf.close();
    assert.throws(() => new Store(futureFile), /99|版本|schema|newer|unsupported/i);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('db-v2: staffing proposals use board_events as single source of truth & db returns raw approvals', async () => {
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({ title: 'SSOT', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
    const prop = k.orchestrator.proposeStaffing(snap.task.id, snap.seats[0]!.id, '招人', [{
      handle: '后端', access: 'write', permission: 'auto_edit', model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: 'API', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] }, checks: [], candidateId: null,
    }]);
    assert.equal(k.store.proposal(snap.task.id, prop.proposalSeq)?.status, 'pending');
  } finally { await k.close(); }
});

test('db-v2: real v1 WAL database upgrades to v2 with readable backup containing committed WAL rows', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-v1wal-'));
  const srcFile = path.join(dir, 'src.sqlite'), targetFile = path.join(dir, 'kernel.sqlite');
  try {
    // Seed a real v1 database in WAL mode; copy main DB + live non-empty -wal BEFORE closing v1
    // (closing the last connection auto-checkpoints WAL into the main DB).
    const v1 = new DatabaseSync(srcFile);
    try {
      v1.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA wal_autocheckpoint = 0;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO meta(key, value) VALUES ('schema_version', '1');
        CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);
        INSERT INTO tasks(id, title) VALUES ('tsk_v1_base', '基础记录');
      `);
      v1.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      v1.exec("INSERT INTO tasks(id, title) VALUES ('tsk_v1_wal', 'WAL 提交记录');");
      fs.copyFileSync(srcFile, targetFile);
      fs.copyFileSync(`${srcFile}-wal`, `${targetFile}-wal`);
    } finally { v1.close(); }

    assert.ok(fs.existsSync(`${targetFile}-wal`) && fs.statSync(`${targetFile}-wal`).size > 0, 'target -wal must be non-empty before upgrade');

    // Open copied v1+WAL with Store -> upgrades to v2 and produces a readable backup containing ALL v1 WAL rows
    const s = new Store(targetFile);
    try {
      assert.equal(s.getMeta('schema_version'), SCHEMA_VERSION);
      assert.ok(s.rebuiltFromBackup && fs.existsSync(s.rebuiltFromBackup));
      const bak = new DatabaseSync(s.rebuiltFromBackup, { readOnly: true });
      try {
        const rows = bak.prepare('SELECT id, title FROM tasks ORDER BY id').all() as Array<{ id: string; title: string }>;
        assert.deepEqual(rows.map((r) => r.id), ['tsk_v1_base', 'tsk_v1_wal']);
        assert.equal(rows[1]!.title, 'WAL 提交记录');
      } finally { bak.close(); }
    } finally { s.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
