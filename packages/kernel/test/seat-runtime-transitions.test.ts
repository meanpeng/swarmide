import assert from 'node:assert/strict';
import test from 'node:test';
import type { Seat, SeatId, SeatRuntime, TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { canTransitionSeatRuntime } from '../src/util/seat-runtime-transitions';

const RUNTIMES: SeatRuntime[] = ['idle', 'queued', 'running', 'awaiting_approval', 'quota_blocked', 'interrupted', 'failed'];
const ILLEGAL = new Set([
  'failed→running',
  'failed→queued',
  'quota_blocked→running',
  'quota_blocked→queued',
  'awaiting_approval→queued',
  ...RUNTIMES.filter((r) => r !== 'interrupted').map((r) => `${r}→interrupted`),
]);

test('seat runtime transition table: only the drain guards and the unwritten `interrupted` restrict moves', () => {
  for (const from of RUNTIMES)
    for (const to of RUNTIMES) assert.equal(canTransitionSeatRuntime(from, to), !ILLEGAL.has(`${from}→${to}`), `${from} → ${to}`);
  assert.equal(canTransitionSeatRuntime('interrupted', 'interrupted'), true, 'same-state writes are not transitions');
  for (const from of RUNTIMES) assert.equal(canTransitionSeatRuntime(from, 'idle'), true, `${from} → idle (recovery, turn end, dismissal)`);
});

test('updateSeat rejects an illegal runtime move and leaves the row untouched', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const taskId = 'tsk_r' as TaskId,
    seatId = 'seat_r' as SeatId;
  const seat: Seat = {
    id: seatId,
    taskId,
    handle: '主控',
    role: 'lead',
    roleCategory: 'lead',
    charter: emptyCharter(),
    model: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
    access: 'write',
    lifecycle: 'active',
    runtime: 'idle',
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: 1,
    dismissedAt: null,
  };
  store.tx(() => {
    store.tasks.insertTask({
      id: taskId,
      title: 't',
      projectId: null,
      projectDir: null,
      status: 'active',
      leadSeatId: seatId,
      createdAt: 1,
      updatedAt: 1,
    });
    store.tasks.insertSeat(seat);
  });
  store.tasks.updateSeat(taskId, seatId, { runtime: 'running' });
  store.tasks.updateSeat(taskId, seatId, { runtime: 'failed', statusReason: 'boom' });
  assert.throws(() => store.tasks.updateSeat(taskId, seatId, { runtime: 'running', statusReason: null }), /不能从 failed 变为 running/);
  const after = store.tasks.getSeat(taskId, seatId)!;
  assert.equal(after.runtime, 'failed');
  assert.equal(after.statusReason, 'boom', 'no column of the rejected patch is written');
  store.tasks.updateSeat(taskId, seatId, { statusReason: 'still failed' });
  assert.equal(store.tasks.getSeat(taskId, seatId)?.statusReason, 'still failed', 'patches without a runtime are not guarded');
  store.tasks.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: null });
  assert.equal(store.tasks.getSeat(taskId, seatId)?.runtime, 'idle');
  store.tasks.updateSeat('tsk_missing' as TaskId, seatId, { runtime: 'running' });
});
