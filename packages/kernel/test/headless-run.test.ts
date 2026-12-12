import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Seat, TaskSnapshot, TurnSummary } from '@swarmide/shared';
import { parseRunArgs, UsageError } from '../src/headless/args';
import { deadlineSnapshot, judgeSnapshot, withTimeBudget } from '../src/headless/run';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY_RUN = path.join(path.resolve(HERE, '../../..'), 'entry-run.js');

test('parseRunArgs: defaults, lead parsing and usage errors', () => {
  const opts = parseRunArgs(['--prompt', 'hi']);
  assert.ok(opts !== 'help');
  assert.deepEqual(opts.lead, { backend: 'claude-code', modelId: 'sonnet', effort: 'high' });
  assert.equal(opts.permission, 'auto_edit');
  assert.equal(opts.timeoutMs, 900_000);

  const codex = parseRunArgs(['--prompt', 'hi', '--lead', 'codex:gpt-5', '--timeout', '30']);
  assert.ok(codex !== 'help');
  assert.deepEqual(codex.lead, { backend: 'codex', modelId: 'gpt-5', effort: null });
  assert.equal(codex.timeoutMs, 30_000);

  assert.equal(parseRunArgs(['--help']), 'help');
  for (const bad of [
    [],
    ['--bogus'],
    ['--prompt'],
    ['--prompt', 'x', '--lead', 'gemini:x'],
    ['--prompt', 'x', '--permission', 'root'],
    ['--prompt', 'x', '--timeout', '0'],
  ]) {
    assert.throws(() => parseRunArgs(bad), UsageError, JSON.stringify(bad));
  }
});

const seat = (over: Partial<Seat>): Seat =>
  ({ id: 'lead', handle: '主控', role: 'lead', lifecycle: 'active', runtime: 'idle', statusReason: null, ...over }) as Seat;
const turn = (over: Partial<TurnSummary>): TurnSummary =>
  ({ seatId: 'lead', startedAt: 10, endedAt: 20, stopReason: 'end_turn', ...over }) as TurnSummary;
const snap = (over: Partial<TaskSnapshot>): TaskSnapshot =>
  ({
    seats: [seat({})],
    activeTurns: [],
    queue: [],
    attention: [],
    assignments: [],
    turnSummaries: [],
    ...over,
  }) as unknown as TaskSnapshot;
const assignments = (state: string) => [{ id: 'asg_1', state }] as unknown as TaskSnapshot['assignments'];

test('judgeSnapshot decides from state only', () => {
  assert.equal(judgeSnapshot(snap({}), 5).state, 'busy', 'no finished turn since send yet');
  assert.equal(judgeSnapshot(snap({ turnSummaries: [turn({ startedAt: 1 })] }), 5).state, 'busy', 'turns before send do not count');
  assert.equal(judgeSnapshot(snap({ turnSummaries: [turn({})] }), 5).state, 'idle');
  assert.equal(judgeSnapshot(snap({ turnSummaries: [turn({})], seats: [seat({ runtime: 'running' })] }), 5).state, 'busy');
  assert.equal(judgeSnapshot(snap({ turnSummaries: [turn({ stopReason: 'error' })] }), 5).state, 'failed');
  assert.equal(judgeSnapshot(snap({ seats: [seat({ runtime: 'failed' })] }), 5).state, 'failed');
  assert.equal(judgeSnapshot(snap({ seats: [seat({ runtime: 'awaiting_approval' })] }), 5).state, 'busy');
  const todo = { owner: 'user', countsAsTodo: true, title: '提问' };
  assert.equal(judgeSnapshot(snap({ attention: [todo] as unknown as TaskSnapshot['attention'] }), 5).state, 'needs_user');
  for (const open of ['working', 'verifying', 'in_review', 'changes_requested', 'arbitrating']) {
    assert.equal(judgeSnapshot(snap({ turnSummaries: [turn({})], assignments: assignments(open) }), 5).state, 'busy', open);
  }
  for (const done of ['accepted', 'cancelled']) {
    assert.equal(judgeSnapshot(snap({ turnSummaries: [turn({})], assignments: assignments(done) }), 5).state, 'idle', done);
  }
  assert.equal(judgeSnapshot(snap({ assignments: assignments('needs_user') }), 5).state, 'needs_user');
  const leadItem = { ...todo, owner: 'lead', countsAsTodo: false };
  assert.equal(
    judgeSnapshot(snap({ turnSummaries: [turn({})], attention: [leadItem] as unknown as TaskSnapshot['attention'] }), 5).state,
    'busy',
  );
});

test('swarmide-run: real kernel, missing lead CLI → exit 1 with report, events and no leftover data dir', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-run-test-'));
  try {
    const r = spawnSync(process.execPath, [ENTRY_RUN, '--prompt', 'hi', '--timeout', '30', '--out', out], {
      encoding: 'utf8',
      env: {
        ...process.env,
        SWARMIDE_CLAUDE_BIN: '/nonexistent/claude',
        SWARMIDE_CODEX_BIN: '/nonexistent/codex',
        SWARMIDE_AGY_BIN: '/nonexistent/agy',
      },
      timeout: 60_000,
    });
    assert.equal(r.status, 1, r.stderr);
    const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
    assert.equal(report.outcome, 'failed');
    assert.equal(report.exitCode, 1);
    assert.match(report.taskId, /^tsk_/);
    assert.ok(fs.readFileSync(path.join(out, 'events.jsonl'), 'utf8').trim().split('\n').length > 0);
    assert.equal(fs.existsSync(path.join(report.runDir, 'data')), false, 'kernel data dir is removed by default');
    fs.rmSync(report.runDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('deadline snapshot names actual card owners and remaining reviewers', () => {
  const author = seat({ id: 'author' as Seat['id'], handle: '作者', role: 'member' });
  const reviewer = seat({ id: 'reviewer' as Seat['id'], handle: '未提交审查人', role: 'member' });
  const state = snap({
    seats: [seat({}), author, reviewer],
    attention: [
      { source: 'gate', id: 6, status: 'pending', owner: 'lead', countsAsTodo: false },
      { source: 'approval', id: 'ap_7', status: 'pending', owner: 'user', countsAsTodo: true },
    ] as TaskSnapshot['attention'],
    assignments: [
      { id: 'work', authorSeatId: author.id, state: 'working' },
      { id: 'verify', state: 'verifying' },
      { id: 'review', state: 'in_review' },
      { id: 'arbitrate', state: 'arbitrating' },
      { id: 'user', state: 'needs_user' },
      { id: 'done', state: 'accepted' },
    ] as TaskSnapshot['assignments'],
  });
  const waiting = deadlineSnapshot(state, () => [reviewer.id], 20);
  assert.deepEqual(
    waiting.attention.map((a) => [a.id, a.status, a.waitingFor[0]?.kind]),
    [
      [6, 'pending', 'seat'],
      ['ap_7', 'pending', 'user'],
    ],
  );
  assert.deepEqual(
    waiting.assignments.map((a) => [a.id, a.waitingFor.map((party) => (party.kind === 'seat' ? party.handle : party.kind))]),
    [
      ['work', ['作者']],
      ['verify', ['kernel']],
      ['review', ['未提交审查人']],
      ['arbitrate', ['主控']],
      ['user', ['user']],
    ],
  );
});

test('swarmide-run timeout keeps exit 3 and emits the exact same pre-interrupt snapshot to terminal and report', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-deadline-test-'));
  let runDir: string | undefined;
  try {
    const r = spawnSync(process.execPath, [ENTRY_RUN, '--prompt', 'timeout fixture', '--timeout', '0.001', '--out', out], {
      encoding: 'utf8',
      env: {
        ...process.env,
        TMPDIR: out,
        SWARMIDE_CLAUDE_BIN: '/nonexistent/claude',
        SWARMIDE_CODEX_BIN: '/nonexistent/codex',
        SWARMIDE_AGY_BIN: '/nonexistent/agy',
      },
      timeout: 60_000,
    });
    assert.equal(r.status, 3, r.stderr);
    const report = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
    runDir = report.runDir;
    assert.equal(report.outcome, 'timeout');
    assert.equal(report.exitCode, 3);
    const logged = r.stderr.match(/截止时状态 (.+)/)?.[1];
    assert.ok(logged);
    assert.deepEqual(JSON.parse(logged), report.deadline);
  } finally {
    if (runDir && path.dirname(runDir) === out) fs.rmSync(runDir, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('withTimeBudget states the wall-clock limit and local deadline to the lead', () => {
  const startedAt = new Date(2026, 11, 9, 10, 0, 0).getTime();
  const text = withTimeBudget('只读：总结 README', 900_000, startedAt);
  assert.ok(text.startsWith('只读：总结 README\n\n[运行时限]'));
  assert.match(text, /限时约 15 分钟，本机时间 10:15 截止/);
  assert.match(text, /未完成的派活不会合入/);
});
