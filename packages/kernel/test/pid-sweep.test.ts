import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PidRegistry, type ProcessInspector, type ProcRow } from '../src/util/proc';

// Far above any real pid, so even a mistaken signal reaches nothing.
const PID = 99_999_901;

function registryWith(rows: ProcRow[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pid-sweep-'));
  const inspector: ProcessInspector = { list: () => rows, cwdOf: () => new Map(), kill: () => false, isAlive: () => false };
  const reg = new PidRegistry(path.join(dir, 'pids.json'), inspector);
  reg.add({ pid: PID, backend: 'claude-code', marker: 'claude -p', startedAt: 1 });
  return { reg, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('sweep leaves a recorded session alone while its parent kernel is still alive', (t) => {
  const { reg, cleanup } = registryWith([{ pid: PID, ppid: 4242, pgid: PID, command: 'claude -p --input-format stream-json' }]);
  t.after(cleanup);
  assert.deepEqual(reg.sweep(), { killed: [], skipped: [PID] });
  assert.deepEqual(reg.sweep(), { killed: [], skipped: [PID] }, 'the record is kept for a later sweep');
});

test('a record kept while its kernel was alive is swept once launchd adopts the session', (t) => {
  const rows: ProcRow[] = [{ pid: PID, ppid: 4242, pgid: PID, command: 'claude -p --input-format stream-json' }];
  const { reg, cleanup } = registryWith(rows);
  t.after(cleanup);
  assert.deepEqual(reg.sweep().killed, []);
  rows[0] = { ...rows[0]!, ppid: 1 };
  assert.deepEqual(reg.sweep(), { killed: [PID], skipped: [] });
  assert.deepEqual(reg.sweep(), { killed: [], skipped: [] }, 'swept records are dropped');
});

test('sweep terminates a recorded session that was reparented to launchd (its kernel died)', (t) => {
  const { reg, cleanup } = registryWith([{ pid: PID, ppid: 1, pgid: PID, command: 'claude -p --input-format stream-json' }]);
  t.after(cleanup);
  assert.deepEqual(reg.sweep(), { killed: [PID], skipped: [] });
});
