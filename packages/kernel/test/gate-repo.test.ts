import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGatePayload, type AskUserGatePayload, type EpochMs, type QuotaBlockedGatePayload, type SeatId, type TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { makeSeat } from '../src/orchestrator/roster/roster-shared';
import { databaseForTest } from './helpers/kernel';
import { newTask, useEnv } from './helpers/flow';

const question: AskUserGatePayload = { type: 'ask_user', status: 'pending', question: '继续？', options: ['继续'] };
const from = { kind: 'kernel' } as const;

test('GateRepo queries preserve task scope, kind and sequence order', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const other = await newTask(env, 'claude-code');
  const first = store.gates.appendGate({ taskId, from, body: '继续？', payload: question, createdAt: 1 });
  const quota: QuotaBlockedGatePayload = {
    type: 'quota_blocked', status: 'pending', seatId: leadId, seatHandle: '主控', backend: 'claude-code', modelId: 'm',
    resetsAt: 300, reason: '额度耗尽', decisionOwner: 'lead',
  };
  const second = store.gates.appendGate({ taskId, from, body: quota.reason, payload: quota, createdAt: 2 });
  const ordinary = store.board.appendEvent({ taskId, from, kind: 'system', body: '看板记录', payload: { type: 'request_staff', reason: '看板记录', suggestedRole: null }, createdAt: 3 });
  const preview = store.gates.appendGate({
    taskId, from, body: '预览合并', createdAt: 4,
    payload: { type: 'merge_preview', status: 'ready', targetBranch: 'main', targetHead: 'base', candidateSha: 'head', diffStat: '', checks: [] },
  });

  assert.deepEqual(store.gates.pendingGates(taskId), [first, second]);
  assert.deepEqual(store.gates.pendingGates(taskId, ['ask_user']), [first]);
  assert.deepEqual(store.gates.pendingGates(taskId, []), []);
  assert.deepEqual(store.gates.pendingGates(other.taskId), []);
  assert.equal(store.gates.getGateEvent(taskId, ordinary.seq), null);
  assert.equal(parseGatePayload(store.gates.getGateEvent(taskId, preview.seq)?.payload)?.type, 'merge_preview');
  assert.equal(store.gates.projectGateView(preview), null);

  const wait = { ...quota, status: 'resolved', decision: 'wait' } satisfies QuotaBlockedGatePayload;
  store.gates.updatePayload(taskId, second.seq, wait);
  store.gates.updatePayload(taskId, ordinary.seq, wait);
  assert.deepEqual(store.gates.pendingGates(taskId), [first]);
  assert.deepEqual(store.gates.scheduledQuotaWaits(taskId), [{ ...second, payload: wait }]);
  assert.deepEqual(store.board.getEvent(taskId, ordinary.seq), ordinary);

  store.gates.updatePayload(taskId, second.seq, { ...wait, retryAttemptedAt: 300 });
  assert.deepEqual(store.gates.scheduledQuotaWaits(taskId), []);
});

test('GateRepo transitions and receipts roll back with the enclosing domain transaction', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const gate = store.gates.appendGate({ taskId, from, body: '继续？', payload: question, createdAt: 1 });
  const originalHead = store.board.headSeq(taskId);
  const resolve = () => {
    const receipt = store.board.appendEvent({ taskId, from, kind: 'system', body: '已回答', refs: [gate.seq], payload: { type: 'ask_user_answer', gateSeq: gate.seq, answer: '继续', selectedOption: null, askerSeatId: leadId }, createdAt: 2 });
    store.gates.updatePayload(taskId, gate.seq, { ...question, status: 'resolved', answer: '继续', receiptSeq: receipt.seq });
    store.tasks.updateTask(taskId, { status: 'paused' }, 2);
    assert.deepEqual(store.gates.pendingGates(taskId), []);
    return receipt;
  };

  assert.throws(() => store.tx(() => {
    resolve();
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.board.headSeq(taskId), originalHead);
  assert.equal(store.tasks.getTask(taskId)?.status, 'active');
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq), gate);
  assert.deepEqual(store.gates.pendingGates(taskId), [gate]);

  const receipt = store.tx(resolve);
  assert.deepEqual(store.board.getEvent(taskId, receipt.seq), receipt);
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq), {
    ...gate, payload: { ...question, status: 'resolved', answer: '继续', receiptSeq: receipt.seq },
  });
  assert.equal(store.tasks.getTask(taskId)?.status, 'paused');
});

test('board audit rows are immutable and domain projections survive reopening', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-gates-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'kernel.sqlite');
  let store = new Store(file);
  t.after(() => store.close());
  const taskId = 'tsk_projection' as TaskId;
  const leadId = 'seat_lead' as SeatId;
  store.tx(() => {
    store.tasks.insertTask({
      id: taskId, title: 'Projection', projectId: null, projectDir: null, status: 'active',
      leadSeatId: leadId, createdAt: 1, updatedAt: 1,
    });
    store.tasks.insertSeat(makeSeat({
      id: leadId, taskId, handle: '主控', role: 'lead', charter: emptyCharter(),
      model: { backend: 'codex', modelId: 'm', effort: null }, access: 'write',
      permission: 'ask', lifecycle: 'active', createdAt: 1 as EpochMs,
    }));
  });
  const gate = store.gates.appendGate({ taskId, from, body: '继续？', payload: question, createdAt: 1 });
  const steer = store.board.appendEvent({ taskId, from: { kind: 'user' }, kind: 'user_message', body: '插话', payload: { deliveryMode: 'steer' }, createdAt: 2 });
  const db = databaseForTest(store);
  assert.throws(() => db.run('UPDATE board_events SET body = ? WHERE task_id = ? AND seq = ?', 'changed', taskId, gate.seq), /append-only and immutable/);
  assert.throws(() => store.gates.updatePayload(taskId, gate.seq, { ...question, question: '你'.repeat(30_000) }, 1), /over its .* budget/);
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq)?.payload, question);
  const resolved = { ...question, status: 'resolved', answer: '继续', decidedAt: 3 } as const;
  store.gates.updatePayload(taskId, gate.seq, resolved, 1);
  assert.throws(() => store.gates.updatePayload(taskId, gate.seq, question, 1), /状态已变化/);
  store.board.markSteerFallback(taskId, steer.seq);
  assert.deepEqual(db.all('SELECT payload_json FROM board_events WHERE task_id = ? ORDER BY seq', taskId).map((row) => JSON.parse(row.payload_json)),
    [question, { deliveryMode: 'steer' }]);
  assert.equal(db.get('SELECT version FROM gates WHERE task_id = ? AND seq = ?', taskId, gate.seq)?.version, 2);
  store.close();

  store = new Store(file);
  const projected = [
    { ...gate, payload: resolved },
    { ...steer, payload: { deliveryMode: 'steer', steerFallback: true } },
  ];
  assert.deepEqual(store.board.page(taskId, undefined, 10), projected);
  assert.deepEqual(store.board.eventsBySeqs(taskId, [gate.seq, steer.seq]), projected);
  assert.deepEqual(store.board.getEvent(taskId, gate.seq), projected[0]);
  assert.deepEqual(store.gates.pendingGates(taskId), []);
  assert.equal(store.gates.projectGateView(store.gates.getGateEvent(taskId, gate.seq)!)?.status, 'resolved');
});
