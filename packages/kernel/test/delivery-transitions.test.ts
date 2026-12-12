import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardSeq, Seat, SeatId, TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { canTransitionDelivery, deliveryStatesBefore, type DeliveryState } from '../src/util/delivery-transitions';

const STATES: DeliveryState[] = ['pending', 'delivered', 'consumed', 'failed', 'unknown_outcome'];
const LEGAL: Record<DeliveryState, DeliveryState[]> = {
  pending: ['delivered', 'failed'],
  delivered: ['consumed', 'pending', 'failed', 'unknown_outcome'],
  unknown_outcome: ['pending', 'failed'],
  failed: ['pending', 'consumed'],
  consumed: [],
};

test('delivery transition table: every edge the kernel writes is legal, everything else is rejected', () => {
  for (const from of STATES)
    for (const to of STATES) assert.equal(canTransitionDelivery(from, to), from === to || LEGAL[from].includes(to), `${from} → ${to}`);
  assert.equal(canTransitionDelivery('consumed', 'pending'), false, 'a consumed delivery never runs again');
  assert.equal(canTransitionDelivery('failed', 'delivered'), false, 'stuck mail goes back through pending');
  assert.equal(canTransitionDelivery('unknown_outcome', 'consumed'), false);
  assert.deepEqual(deliveryStatesBefore('delivered').sort(), ['delivered', 'pending']);
});

function setup(t: test.TestContext) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const taskId = 'tsk_d' as TaskId,
    seatId = 'seat_d' as SeatId;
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
  const seqs: BoardSeq[] = [];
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
    for (let i = 0; i < 3; i++) {
      const ev = store.board.appendEvent({ taskId, kind: 'user_message', from: { kind: 'user' }, body: `m${i}`, refs: [], createdAt: 1 });
      store.board.insertDelivery(taskId, ev.seq, seatId, 'lead');
      seqs.push(ev.seq);
    }
  });
  const states = () => store.board.deliveriesFor(taskId, seatId, STATES).map((d) => d.state);
  return { store, taskId, seatId, seqs, states };
}

test('setDeliveryState walks a turn lifecycle and recovery path', (t) => {
  const { store, taskId, seatId, seqs, states } = setup(t);
  store.board.setDeliveryState(taskId, seatId, seqs, 'delivered', 2);
  store.board.setDeliveryState(taskId, seatId, seqs, 'unknown_outcome', 3);
  store.board.setDeliveryState(taskId, seatId, seqs, 'pending', 4);
  store.board.setDeliveryState(taskId, seatId, seqs, 'delivered', 5);
  store.board.setDeliveryState(taskId, seatId, seqs, 'consumed', 6);
  assert.deepEqual(states(), ['consumed', 'consumed', 'consumed']);
  store.board.setDeliveryState(taskId, seatId, seqs, 'consumed', 7);
  assert.deepEqual(states(), ['consumed', 'consumed', 'consumed'], 're-writing the current state is allowed');
});

test('setDeliveryState rejects an illegal move and writes none of the batch', (t) => {
  const { store, taskId, seatId, seqs, states } = setup(t);
  store.board.setDeliveryState(taskId, seatId, [seqs[2]!], 'delivered', 2);
  store.board.setDeliveryState(taskId, seatId, [seqs[2]!], 'consumed', 3);
  assert.throws(() => store.board.setDeliveryState(taskId, seatId, seqs, 'pending', 4), /不能从 consumed 变为 pending/);
  assert.deepEqual(states(), ['pending', 'pending', 'consumed']);
  assert.throws(() => store.board.setDeliveryState(taskId, seatId, [seqs[0]!], 'consumed', 5), /不能从 pending 变为 consumed/);
  assert.throws(
    () => store.tx(() => store.board.setDeliveryState(taskId, seatId, [seqs[0]!, seqs[2]!], 'failed', 6)),
    /不能从 consumed 变为 failed/,
  );
  assert.deepEqual(states(), ['pending', 'pending', 'consumed'], 'nested in a caller transaction too');
});

test('setDeliveryState ignores rows that no longer exist, as before', (t) => {
  const { store, taskId, seatId, seqs, states } = setup(t);
  store.board.removePendingDelivery(taskId, seqs[0]!, seatId);
  store.board.setDeliveryState(taskId, seatId, seqs, 'delivered', 2);
  assert.deepEqual(states(), ['delivered', 'delivered']);
});
