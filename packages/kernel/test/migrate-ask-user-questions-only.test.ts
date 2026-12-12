import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { parseGatePayload } from '@swarmide/shared';
import { kernelPkgDir } from './helpers/replay';

const migrationDir = path.resolve(kernelPkgDir(), '../../scripts/migrate');
const v7Sql = fs.readFileSync(path.join(migrationDir, 'schema-v7.sql'), 'utf8');
const LEGACY_KEYS = [
  'question',
  'options',
  'multiSelect',
  'answer',
  'selectedOption',
  'selectedOptions',
  'seatHandle',
  'answerSeq',
  'superseded',
];

const states: Record<number, Record<string, unknown>> = {
  // Pending gate written before questions[] existed.
  1: {
    type: 'ask_user',
    status: 'pending',
    question: '部署到哪？',
    options: ['预发', '预发', ' 生产 '],
    multiSelect: true,
    seatHandle: '主控',
  },
  // Single-question answer with only answer/selectedOption.
  2: {
    type: 'ask_user',
    status: 'resolved',
    question: '格式？',
    options: ['JSON', 'YAML'],
    answer: 'JSON\n带注释',
    selectedOption: 'JSON',
    answerSeq: 9,
    decidedAt: 5,
  },
  // Current-writer answered gate: questions + answers already there, legacy mirrors dropped.
  3: {
    type: 'ask_user',
    status: 'resolved',
    question: '范围',
    options: ['全部', '核心'],
    questions: [{ question: '范围', options: ['全部', '核心'] }],
    answers: [{ questionIndex: 0, selectedOptions: ['核心'] }],
    answer: '核心',
    selectedOption: '核心',
    resolvedBy: 'user',
    receiptSeq: 10,
    askerHandle: '主控',
  },
  // Cancelled and superseded gates: closing text becomes resolution, no answers invented.
  4: {
    type: 'ask_user',
    status: 'resolved',
    question: 'q',
    options: ['A'],
    questions: [{ question: 'q', options: ['A'] }],
    resolvedBy: 'cancelled',
    answer: '用户关闭了提问，任务已暂停',
    selectedOption: null,
  },
  5: {
    type: 'ask_user',
    status: 'resolved',
    question: 'q',
    options: ['A'],
    questions: [{ question: 'q', options: ['A'] }],
    answer: '任务已完成，该提问已自动收口。',
    selectedOption: null,
    superseded: true,
  },
  // Already in the new shape.
  6: { type: 'ask_user', status: 'pending', questions: [{ question: '新形态', options: ['A'] }] },
  // Unrecoverable: no question text anywhere.
  7: { type: 'ask_user', status: 'pending', question: ' ', options: [] },
};

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-migrate-ask-user-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source.sqlite');
  const target = path.join(dir, 'target.sqlite');
  const db = new DatabaseSync(source);
  try {
    db.exec(v7Sql);
    db.exec("INSERT INTO tasks(id, title, status, created_at, updated_at) VALUES ('tsk_1', 'fixture', 'active', 1, 1)");
    const event = db.prepare(
      "INSERT INTO board_events(task_id, seq, kind, from_kind, body, payload_json, created_at) VALUES ('tsk_1', ?, 'gate', 'kernel', 'q', ?, 1)",
    );
    const gate = db.prepare(
      "INSERT INTO gates(task_id, seq, kind, status, owner, state_json, created_at, updated_at) VALUES ('tsk_1', ?, 'ask_user', ?, 'user', ?, 1, 1)",
    );
    for (const [seq, state] of Object.entries(states)) {
      event.run(Number(seq), JSON.stringify(state));
      gate.run(Number(seq), String(state.status), JSON.stringify(state));
    }
  } finally {
    db.close();
  }
  return { source, target };
}

const run = (source: string, target: string, ...extra: string[]) =>
  spawnSync(process.execPath, [path.join(migrationDir, 'ask-user-questions-only.mjs'), '--from', source, '--to', target, ...extra], {
    encoding: 'utf8',
  });

function readStates(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare("SELECT seq, state_json, version FROM gates WHERE task_id = 'tsk_1' ORDER BY seq").all();
    return new Map(
      rows.map((row) => [
        Number(row.seq),
        { state: JSON.parse(String(row.state_json)) as Record<string, unknown>, version: Number(row.version) },
      ]),
    );
  } finally {
    db.close();
  }
}

test('ask_user migration rewrites legacy gate state into questions/answers only, on a copy', (t) => {
  const { source, target } = fixture(t);
  const before = fs.readFileSync(source);
  const result = run(source, target);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout) as { scanned: number; converted: number; unchanged: number; failed: Array<{ seq: number }> };
  assert.deepEqual(
    { scanned: report.scanned, converted: report.converted, unchanged: report.unchanged, failed: report.failed.map((f) => f.seq) },
    { scanned: 7, converted: 5, unchanged: 1, failed: [7] },
  );
  assert.deepEqual(fs.readFileSync(source), before, 'source database is left untouched');

  const out = readStates(target);
  for (const seq of [1, 2, 3, 4, 5]) {
    const { state, version } = out.get(seq)!;
    for (const key of LEGACY_KEYS) assert.equal(key in state, false, `#${seq} drops ${key}`);
    assert.equal(version, 2, `#${seq} bumps the optimistic version`);
    assert.ok(parseGatePayload(state), `#${seq} parses under the new contract`);
  }
  assert.deepEqual(out.get(1)!.state, {
    type: 'ask_user',
    status: 'pending',
    askerHandle: '主控',
    questions: [{ question: '部署到哪？', options: ['预发', '生产'], multiSelect: true }],
  });
  assert.deepEqual(out.get(2)!.state, {
    type: 'ask_user',
    status: 'resolved',
    decidedAt: 5,
    receiptSeq: 9,
    questions: [{ question: '格式？', options: ['JSON', 'YAML'] }],
    answers: [{ questionIndex: 0, selectedOptions: ['JSON'], customText: 'JSON\n带注释' }],
  });
  assert.deepEqual(out.get(3)!.state.answers, [{ questionIndex: 0, selectedOptions: ['核心'] }]);
  assert.equal(out.get(3)!.state.receiptSeq, 10);
  assert.deepEqual([out.get(4)!.state.resolution, out.get(4)!.state.answers], ['用户关闭了提问，任务已暂停', undefined]);
  assert.deepEqual([out.get(5)!.state.resolution, out.get(5)!.state.answers], ['任务已完成，该提问已自动收口。', undefined]);
  assert.deepEqual(out.get(6), { state: states[6], version: 1 }, 'new-shape rows are left alone');
  assert.deepEqual(out.get(7), { state: states[7], version: 1 }, 'unrecoverable rows are reported and left alone');

  const again = run(target, `${target}.2`);
  assert.equal(again.status, 0, again.stderr);
  assert.equal((JSON.parse(again.stdout) as { converted: number }).converted, 0, 'migration is idempotent');
});

test('ask_user migration dry run reports without writing, and refuses an existing target or a wrong schema', (t) => {
  const { source, target } = fixture(t);
  const dry = run(source, target, '--dry-run');
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal((JSON.parse(dry.stdout) as { converted: number }).converted, 5);
  assert.equal(fs.existsSync(target), false);

  fs.writeFileSync(target, '');
  const exists = run(source, target);
  assert.equal(exists.status, 1);
  assert.match(exists.stderr, /Target already exists/);
  fs.rmSync(target);

  const db = new DatabaseSync(source);
  try {
    db.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
  } finally {
    db.close();
  }
  const wrong = run(source, target);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /schema_version '7'/);
  assert.equal(fs.existsSync(target), false, 'a failed run removes its partial copy');
});
