import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseGatePayload,
  type AskUserGatePayload,
  type EpochMs,
  type QuotaBlockedGatePayload,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { KernelError } from '../src/errors';
import { supersededGatePayload } from '../src/orchestrator/context-helpers';
import { makeSeat } from '../src/orchestrator/roster/roster-shared';
import { databaseForTest } from './helpers/kernel';
import { newTask, useEnv } from './helpers/flow';

const question: AskUserGatePayload = { type: 'ask_user', status: 'pending', questions: [{ question: '继续？', options: ['继续'] }] };
const from = { kind: 'kernel' } as const;

test('GateRepo queries preserve task scope, kind and sequence order', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const other = await newTask(env, 'claude-code');
  const first = store.gates.appendGate({ taskId, from, body: '继续？', payload: question, createdAt: 1 });
  const quota: QuotaBlockedGatePayload = {
    type: 'quota_blocked',
    status: 'pending',
    seatId: leadId,
    seatHandle: '主控',
    backend: 'claude-code',
    modelId: 'm',
    resetsAt: 300,
    reason: '额度耗尽',
    decisionOwner: 'lead',
  };
  const second = store.gates.appendGate({ taskId, from, body: quota.reason, payload: quota, createdAt: 2 });
  const ordinary = store.board.appendEvent({
    taskId,
    from,
    kind: 'system',
    body: '看板记录',
    payload: { type: 'stall', stage: 1, pendingWork: '看板记录' },
    createdAt: 3,
  });
  const preview = store.gates.appendGate({
    taskId,
    from,
    body: '预览合并',
    createdAt: 4,
    payload: {
      type: 'merge_preview',
      status: 'ready',
      targetBranch: 'main',
      targetHead: 'base',
      candidateSha: 'head',
      diffStat: '',
      checks: [],
    },
  });

  assert.deepEqual(store.gates.pendingGates(taskId), [first, second]);
  assert.deepEqual(store.gates.pendingGates(taskId, ['ask_user']), [first]);
  assert.deepEqual(store.gates.pendingGates(taskId, []), []);
  assert.deepEqual(store.gates.pendingGates(other.taskId), []);
  assert.equal(store.gates.getGateEvent(taskId, ordinary.seq), null);
  assert.equal(parseGatePayload(store.gates.getGateEvent(taskId, preview.seq)?.payload)?.type, 'merge_preview');
  assert.equal(store.gates.projectGateView(preview), null);

  const wait = { ...quota, status: 'resolved', decision: 'wait' } satisfies QuotaBlockedGatePayload;
  store.gates.updatePayload(taskId, second.seq, 'pending', wait);
  store.gates.updatePayload(taskId, ordinary.seq, 'pending', wait);
  assert.deepEqual(store.gates.pendingGates(taskId), [first]);
  assert.deepEqual(store.gates.scheduledQuotaWaits(taskId), [{ ...second, payload: wait }]);
  assert.deepEqual(store.board.getEvent(taskId, ordinary.seq), ordinary);

  store.gates.updatePayload(taskId, second.seq, 'resolved', { ...wait, retryAttemptedAt: 300 });
  assert.deepEqual(store.gates.scheduledQuotaWaits(taskId), []);
});

test('GateRepo transitions and receipts roll back with the enclosing domain transaction', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const gate = store.gates.appendGate({ taskId, from, body: '继续？', payload: question, createdAt: 1 });
  const originalHead = store.board.headSeq(taskId);
  const resolve = () => {
    const receipt = store.board.appendEvent({
      taskId,
      from,
      kind: 'system',
      body: '已回答',
      refs: [gate.seq],
      payload: {
        type: 'ask_user_answer',
        gateSeq: gate.seq,
        askerSeatId: leadId,
        answers: [{ questionIndex: 0, selectedOptions: ['继续'] }],
      },
      createdAt: 2,
    });
    store.gates.updatePayload(taskId, gate.seq, 'pending', {
      ...question,
      status: 'resolved',
      answers: [{ questionIndex: 0, selectedOptions: ['继续'] }],
      receiptSeq: receipt.seq,
    });
    store.tasks.updateTask(taskId, { status: 'paused' }, 2);
    assert.deepEqual(store.gates.pendingGates(taskId), []);
    return receipt;
  };

  assert.throws(
    () =>
      store.tx(() => {
        resolve();
        throw new Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.board.headSeq(taskId), originalHead);
  assert.equal(store.tasks.getTask(taskId)?.status, 'active');
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq), gate);
  assert.deepEqual(store.gates.pendingGates(taskId), [gate]);

  const receipt = store.tx(resolve);
  assert.deepEqual(store.board.getEvent(taskId, receipt.seq), receipt);
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq), {
    ...gate,
    payload: { ...question, status: 'resolved', answers: [{ questionIndex: 0, selectedOptions: ['继续'] }], receiptSeq: receipt.seq },
  });
  assert.equal(store.tasks.getTask(taskId)?.status, 'paused');
});

test('GateRepo: a decision racing a supersede conflicts instead of overwriting it', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId } = await newTask(env, 'claude-code');
  const gate = store.gates.appendGate({ taskId, from, body: '继续？', payload: question, createdAt: 1 });
  // Both writers read the card while it is pending.
  const seenByUser = store.gates.getGateEvent(taskId, gate.seq)!.payload as AskUserGatePayload;
  const seenBySweep = store.gates.getGateEvent(taskId, gate.seq)!.payload as AskUserGatePayload;
  const superseded = supersededGatePayload({ ...seenBySweep }, '任务已完成，该提问已自动收口。', 2);
  store.gates.updatePayload(taskId, gate.seq, seenBySweep.status, superseded);
  const answer = { ...seenByUser, status: 'resolved', answers: [{ questionIndex: 0, selectedOptions: ['继续'] }], decidedAt: 3 } as const;
  assert.throws(
    () => store.tx(() => store.gates.updatePayload(taskId, gate.seq, seenByUser.status, answer)),
    (error: unknown) => error instanceof KernelError && error.code === 'conflict' && /状态已变化/.test(error.message),
  );
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq)?.payload, superseded);
});

test('GateRepo: a second decision on the same gate conflicts and keeps the first outcome', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId } = await newTask(env, 'claude-code');
  const quota: QuotaBlockedGatePayload = {
    type: 'quota_blocked',
    status: 'pending',
    seatId: 'seat_x' as SeatId,
    seatHandle: 'x',
    backend: 'codex',
    modelId: 'm',
    resetsAt: null,
    reason: '额度耗尽',
  };
  const gate = store.gates.appendGate({ taskId, from, body: quota.reason, payload: quota, createdAt: 1 });
  const seenByLead = store.gates.getGateEvent(taskId, gate.seq)!.payload as QuotaBlockedGatePayload;
  const seenByUser = store.gates.getGateEvent(taskId, gate.seq)!.payload as QuotaBlockedGatePayload;
  const first = { ...seenByLead, status: 'resolved', decision: 'wait', resolution: '主控选择等待', decidedAt: 2 } as const;
  store.gates.updatePayload(taskId, gate.seq, seenByLead.status, first);
  const second = { ...seenByUser, status: 'resolved', decision: 'switched', resolution: '用户换模型', decidedAt: 3 } as const;
  assert.throws(
    () => store.gates.updatePayload(taskId, gate.seq, seenByUser.status, second),
    (error: unknown) => error instanceof KernelError && error.code === 'conflict',
  );
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq)?.payload, first);
  // A field-only update on the decided card still works when it names the status it read.
  store.gates.updatePayload(taskId, gate.seq, 'resolved', { ...first, retryAttemptedAt: 4 });
  assert.equal((store.gates.getGateEvent(taskId, gate.seq)?.payload as QuotaBlockedGatePayload).retryAttemptedAt, 4);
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
      id: taskId,
      title: 'Projection',
      projectId: null,
      projectDir: null,
      status: 'active',
      leadSeatId: leadId,
      createdAt: 1,
      updatedAt: 1,
    });
    store.tasks.insertSeat(
      makeSeat({
        id: leadId,
        taskId,
        handle: '主控',
        role: 'lead',
        charter: emptyCharter(),
        model: { backend: 'codex', modelId: 'm', effort: null },
        access: 'write',
        permission: 'ask',
        lifecycle: 'active',
        createdAt: 1 as EpochMs,
      }),
    );
  });
  const gate = store.gates.appendGate({ taskId, from, body: '继续？', payload: question, createdAt: 1 });
  const steer = store.board.appendEvent({
    taskId,
    from: { kind: 'user' },
    kind: 'user_message',
    body: '插话',
    payload: { deliveryMode: 'steer' },
    createdAt: 2,
  });
  const db = databaseForTest(store);
  assert.throws(
    () => db.run('UPDATE board_events SET body = ? WHERE task_id = ? AND seq = ?', 'changed', taskId, gate.seq),
    /append-only and immutable/,
  );
  assert.throws(
    () =>
      store.gates.updatePayload(taskId, gate.seq, 'pending', { ...question, questions: [{ question: '你'.repeat(30_000), options: [] }] }),
    /over its .* budget/,
  );
  assert.deepEqual(store.gates.getGateEvent(taskId, gate.seq)?.payload, question);
  const resolved = { ...question, status: 'resolved', answers: [{ questionIndex: 0, selectedOptions: ['继续'] }], decidedAt: 3 } as const;
  store.gates.updatePayload(taskId, gate.seq, 'pending', resolved);
  assert.throws(() => store.gates.updatePayload(taskId, gate.seq, 'pending', question), /状态已变化/);
  store.board.markSteerFallback(taskId, steer.seq);
  assert.deepEqual(
    db.all('SELECT payload_json FROM board_events WHERE task_id = ? ORDER BY seq', taskId).map((row) => JSON.parse(row.payload_json)),
    [question, { deliveryMode: 'steer' }],
  );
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
