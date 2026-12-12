import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { AssignmentId, SeatId, TaskId } from '@swarmide/shared';
import { SCHEMA_VERSION, Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { hireSeats, makeFakeAdapters } from './helpers/flow';
import { databaseForTest, memoryKernel } from './helpers/kernel';

test('v7 Store round-trips assignments and model segments, and rejects newer schemas', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-dbv4-'));
  const file = path.join(dir, 'kernel.sqlite');
  try {
    const s1 = new Store(file);
    assert.equal(s1.getMeta('schema_version'), SCHEMA_VERSION);
    assert.equal(databaseForTest(s1).rebuiltFromBackup, null);
    const now = Date.now();
    const tid = 'tsk_1' as TaskId,
      sid = 'seat_1' as SeatId,
      aid = 'asg_1' as AssignmentId;
    s1.tx(() => {
      s1.tasks.insertTask({
        id: tid,
        title: 'V3',
        projectId: null,
        projectDir: null,
        status: 'active',
        leadSeatId: sid,
        createdAt: now,
        updatedAt: now,
      });
      s1.tasks.insertSeat({
        id: sid,
        taskId: tid,
        handle: '主控',
        role: 'lead',
        roleCategory: 'lead',
        charter: { responsibility: '', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
        access: 'write',
        lifecycle: 'active',
        runtime: 'idle',
        checks: [],
        currentSessionId: null,
        worktree: null,
        lastReadSeq: null,
        statusReason: null,
        createdAt: now,
        dismissedAt: null,
      });
      s1.workflow.insertAssignment({
        title: '测试交付',
        id: aid,
        taskId: tid,
        seatId: sid,
        brief: 'do x',
        state: 'working',
        reviewRound: 0,
        checkerSeatIds: [],
        deliverySha: null,
        createdAt: now,
        updatedAt: now,
      });
    });
    s1.close();

    const s2 = new Store(file);
    assert.equal(databaseForTest(s2).rebuiltFromBackup, null);
    assert.equal(s2.workflow.getAssignment(tid, aid)?.brief, 'do x');
    assert.equal(s2.execution.openSegment(tid, sid)?.roleCategory, 'lead');
    const session = databaseForTest(s2)
      .db.prepare('PRAGMA table_info(engine_sessions)')
      .all()
      .map((column) => column.name);
    assert.ok(session.includes('cache_input_tokens'));
    assert.ok(session.includes('cached_input_tokens'));
    assert.ok(session.includes('output_reported_turns'));
    const asgCols = databaseForTest(s2)
      .db.prepare('PRAGMA table_info(assignments)')
      .all()
      .map((column) => column.name);
    assert.equal(asgCols.includes('depends_on_json'), false);
    assert.equal(asgCols.includes('auto_integrate'), false);
    assert.equal(asgCols.includes('check_result_json'), false);
    s2.close();

    // Unknown newer schema version refuses without touching file
    const futureFile = path.join(dir, 'future.sqlite');
    const sf = new Store(futureFile);
    sf.setMeta('schema_version', '99');
    sf.close();
    assert.throws(() => new Store(futureFile), /99|版本|schema|newer|unsupported/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('staffing proposals are read back from board events', async (t) => {
  const k = await memoryKernel(t);
  const snap = await k.orchestrator.createTask({
    title: 'SSOT',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  const prop = k.orchestrator.proposeStaffing(snap.task.id, snap.seats[0]!.id, '招人', [
    {
      handle: '后端',
      access: 'write',
      model: { backend: 'codex', modelId: 'gpt-5', effort: null },
      charter: { responsibility: 'API', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      checks: [],
    },
  ]);
  assert.equal(k.store.gates.staffingProposal(snap.task.id, prop.proposalSeq)?.status, 'pending');
});

test('opening a v4 WAL database backs up all assets and starts a clean current schema', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-v4wal-'));
  const srcFile = path.join(dir, 'src.sqlite'),
    targetFile = path.join(dir, 'kernel.sqlite');
  const assets = [
    'members',
    'talent_candidates',
    'field_records',
    'workspace_experiences',
    'model_profile_claims',
    'model_context_windows',
  ] as const;
  try {
    const v4 = new DatabaseSync(srcFile);
    try {
      v4.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      v4.exec(fs.readFileSync(path.resolve('../../scripts/migrate/schema-v4.sql'), 'utf8'));
      v4.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      v4.exec(`
        INSERT INTO meta(key, value) VALUES ('fixture_setting', 'fixture_value');
        INSERT INTO members(id, project_dir, handle, charter_json, backend, model_id, permission, access, created_at, updated_at)
          VALUES ('member', '/fixture', '成员', '{}', 'codex', 'test-model', 'ask', 'read', 1, 1);
        INSERT INTO talent_candidates(id, name, backend, model_id) VALUES ('candidate', '候选', 'codex', 'test-model');
        INSERT INTO field_records(id, candidate_id, seat_handle, summary, status, created_at)
          VALUES ('record', 'candidate', '成员', '旧实测', 'confirmed', 1);
        INSERT INTO workspace_experiences(id, project_dir, scope, category, title, detail, created_at, updated_at)
          VALUES ('experience', '/fixture', 'shared', 'pitfall', '旧经验', '样例', 1, 1);
        INSERT INTO model_profile_claims(id, profile_key, kind, text, status, created_at, updated_at)
          VALUES ('claim', 'codex::test-model', 'observations', '旧结论', 'observation', 1, 1);
        INSERT INTO model_context_windows(backend, model_id, window_tokens, source, observed_at)
          VALUES ('codex', 'test-model', 100, 'usage', 1);
      `);
      // Copy both files while the writer is live, before SQLite can checkpoint on close.
      fs.copyFileSync(srcFile, targetFile);
      fs.copyFileSync(`${srcFile}-wal`, `${targetFile}-wal`);
    } finally {
      v4.close();
    }

    const s = new Store(targetFile);
    try {
      assert.equal(s.getMeta('schema_version'), SCHEMA_VERSION);
      assert.ok(s.getMeta('fixture_setting') == null);
      assert.equal(s.tasks.listTasks(true).length, 0);
      const db = databaseForTest(s);
      const backup = db.rebuiltFromBackup;
      assert.ok(backup);
      assert.match(path.basename(backup), /^kernel\.sqlite\.v4-.*\.bak$/);
      const bak = new DatabaseSync(backup, { readOnly: true });
      try {
        assert.equal(bak.prepare("SELECT value FROM meta WHERE key = 'fixture_setting'").get()?.value, 'fixture_value');
        for (const table of assets) {
          assert.equal(bak.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count, 1, table);
          const retired = table === 'talent_candidates' || table === 'field_records' || table === 'model_profile_claims';
          if (retired) assert.equal(db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?", table), undefined);
          else assert.equal(db.get(`SELECT COUNT(*) AS count FROM ${table}`)?.count, 0, table);
        }
      } finally {
        bak.close();
      }
    } finally {
      s.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('opening a v6 database preserves its segments in the backup and starts a fresh current schema', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-dbv6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'kernel.sqlite');
  const old = new DatabaseSync(file);
  try {
    old.exec(fs.readFileSync(path.resolve('../../scripts/migrate/schema-v6.sql'), 'utf8'));
    assert.equal(old.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value, '6');
    old.exec(`
      INSERT INTO tasks(id, title, status, created_at, updated_at) VALUES ('tsk_1', 'v6 fixture', 'active', 1, 1);
      INSERT INTO seat_model_segments(id, task_id, seat_id, backend, model_id, profile_key, reason, started_at)
        VALUES ('seg_1', 'tsk_1', 'seat_1', 'codex', 'gpt-test', 'codex::gpt-test', 'hire', 1);
    `);
  } finally {
    old.close();
  }

  const store = new Store(file);
  try {
    assert.equal(store.getMeta('schema_version'), SCHEMA_VERSION);
    assert.deepEqual(store.execution.executionSegments({}), []);
    const db = databaseForTest(store);
    const roleColumn = db.all('PRAGMA table_info(seat_model_segments)').find((column) => column.name === 'role_category');
    assert.equal(roleColumn?.type, 'TEXT');
    assert.equal(roleColumn?.notnull, 1);
    const seatRoleColumn = db.all('PRAGMA table_info(seats)').find((column) => column.name === 'role_category');
    assert.equal(seatRoleColumn?.type, 'TEXT');
    assert.equal(seatRoleColumn?.notnull, 1);
    const memberRoleColumn = db.all('PRAGMA table_info(members)').find((column) => column.name === 'role_category');
    assert.equal(memberRoleColumn?.type, 'TEXT');
    assert.equal(memberRoleColumn?.notnull, 1);
    assert.ok(db.rebuiltFromBackup);
    assert.match(path.basename(db.rebuiltFromBackup), /^kernel\.sqlite\.v6-.*\.bak$/);
    const backup = new DatabaseSync(db.rebuiltFromBackup, { readOnly: true });
    try {
      assert.equal(backup.prepare('SELECT id FROM seat_model_segments').get()?.id, 'seg_1');
      assert.ok(
        backup
          .prepare('PRAGMA table_info(seat_model_segments)')
          .all()
          .every(({ name }) => name !== 'role_category'),
      );
    } finally {
      backup.close();
    }
  } finally {
    store.close();
  }
});

test('KernelDatabase.tx() rejects async/thenable callbacks at compile time & runtime and rolls back writes', () => {
  const store = new Store(':memory:');
  try {
    // Compile-time check: TS must reject async callbacks returning Promise
    // @ts-expect-error tx() forbids async/Promise callbacks
    const typeCheckOnly = () => store.tx(async () => 42);
    void typeCheckOnly;

    // Runtime check 1: async callback mutates DB before first await -> must throw and ROLLBACK
    assert.throws(
      () =>
        store.tx((async () => {
          store.setMeta('async_should_rollback', 'bad');
          await Promise.resolve();
          return 'never';
        }) as unknown as () => string),
      /does not allow async\/thenable callbacks/i,
    );
    assert.equal(store.getMeta('async_should_rollback'), null, 'writes before await must be rolled back');
    assert.equal(databaseForTest(store).db.isTransaction, false, 'transaction must be cleanly closed after rollback');

    // Runtime check 2: custom thenable inside nested savepoint -> rolls back inner savepoint only
    store.tx(() => {
      store.setMeta('outer_ok', 'yes');
      assert.throws(
        () =>
          store.tx((() => {
            store.setMeta('inner_thenable', 'bad');
            return { then: (resolve: (v: number) => void) => resolve(1) };
          }) as unknown as () => number),
        /does not allow async\/thenable callbacks/i,
      );
    });
    assert.equal(store.getMeta('outer_ok'), 'yes');
    assert.equal(store.getMeta('inner_thenable'), null, 'nested savepoint writes must be rolled back');
  } finally {
    store.close();
  }
});

test('task/list uses idx_gates_pending partial index and batch-aggregates all summary fields accurately', async () => {
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters: makeFakeAdapters() });
  try {
    // Verify SQLite query planner uses idx_gates_pending
    const plan = (
      databaseForTest(k.store)
        .db.prepare(
          `EXPLAIN QUERY PLAN
       SELECT task_id, COUNT(*) AS cnt FROM gates
       WHERE task_id IN (?, ?) AND status = 'pending' AND kind IN ('ask_user', 'roster_change') AND owner = 'user'
       GROUP BY task_id`,
        )
        .all('t1', 't2') as Array<{ detail?: string }>
    )
      .map((r) => String(r.detail))
      .join(' ');
    assert.match(plan, /idx_gates_pending/i, `expected idx_gates_pending in query plan: ${plan}`);

    const t1 = await k.orchestrator.createTask({
      title: 'Alpha 搜索目标',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const t2 = await k.orchestrator.createTask({
      title: 'Beta 归档测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    await hireSeats(k.orchestrator, t1.task.id, t1.task.leadSeatId, [
      { handle: '开发一', access: 'read', backend: 'codex', modelId: 'gpt-5' },
      { handle: '审查一', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
    ]);
    const seats1 = k.store.tasks.listSeats(t1.task.id);
    const dev1 = seats1.find((s) => s.handle === '开发一')!;
    const rev1 = seats1.find((s) => s.handle === '审查一')!;
    k.store.tasks.updateSeat(t1.task.id, dev1.id, { runtime: 'running' });
    k.store.tasks.updateSeat(t1.task.id, rev1.id, { runtime: 'failed' });

    // Add 1 user-owned pending decision gate + 1 lead-owned pending decision gate (must exclude lead-owned!)
    k.store.gates.appendGate({
      taskId: t1.task.id,
      from: { kind: 'kernel' },
      body: 'user gate',
      payload: { type: 'ask_user', status: 'pending', questions: [{ question: 'q1', options: [] }] },
      createdAt: Date.now(),
    });
    k.store.gates.appendGate({
      taskId: t1.task.id,
      from: { kind: 'kernel' },
      body: 'lead gate',
      payload: { type: 'ask_user', status: 'pending', decisionOwner: 'lead', questions: [{ question: 'q2', options: [] }] },
      createdAt: Date.now(),
    });
    // Archive t2
    await k.orchestrator.archiveTask(t2.task.id);

    const activeList = k.orchestrator.listTasks();
    assert.equal(activeList.length, 1);
    assert.equal(activeList[0]!.id, t1.task.id);
    const expectedHandles = seats1.filter((s) => s.role === 'member').map((s) => s.handle);
    assert.deepEqual(activeList[0]!.memberHandles, expectedHandles);
    assert.deepEqual([...activeList[0]!.memberHandles].sort(), ['开发一', '审查一'].sort());
    assert.equal(activeList[0]!.anyRunning, true);
    assert.equal(activeList[0]!.failedSeatCount, 1);
    assert.equal(activeList[0]!.todoCount, 1, 'lead-owned gate must not inflate user pendingDecisionGates');

    const allList = k.orchestrator.listTasks({ includeArchived: true });
    assert.equal(allList.length, 2);
    const filtered = k.orchestrator.listTasks({ query: 'alpha', includeArchived: true });
    assert.deepEqual(
      filtered.map((t) => t.id),
      [t1.task.id],
    );
  } finally {
    await k.close();
  }
});
