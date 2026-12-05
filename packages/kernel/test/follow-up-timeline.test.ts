import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKernel } from '../src/kernel';
import { FlowAdapter, flush, makeFakeAdapters } from './helpers/flow';

test('follow-up timeline: native steer flushes prefix segment BEFORE interjection; rejected steer falls back to next turn', async () => {
  const adapters = makeFakeAdapters();
  const claude = adapters['claude-code'] as FlowAdapter;
  claude.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({ title: 'Steer', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const taskId = snap.task.id;
    k.orchestrator.sendMessage({ taskId, text: '任务一', mentions: [], focusSeatId: null, clientMessageId: 'u1' });
    await flush(30);
    const { handle } = claude.sent[0]!;
    claude.text(handle, '前半段输出');

    const rSteer = k.orchestrator.sendMessage({ taskId, text: '补充一下', mentions: [], focusSeatId: null, clientMessageId: 'u2' });
    assert.equal(rSteer.ok, true);
    if (rSteer.ok) assert.equal(rSteer.delivery, 'steer');
    await flush(30);
    assert.equal(claude.steered.length, 1);

    claude.text(handle, '后半段输出');
    claude.finish(handle);
    await flush(30);

    const events = k.store.page(taskId, undefined, 20);
    const pre = events.find((e) => e.body.includes('前半段输出'));
    const interj = events.find((e) => e.body === '补充一下');
    const post = events.find((e) => e.body.includes('后半段输出'));
    assert.ok(pre && interj && post && pre.seq < interj.seq && interj.seq < post.seq);

    // Rejected steer -> flagged steerFallback and delivered on next turn
    claude.failSteer = true;
    k.orchestrator.sendMessage({ taskId, text: '任务二', mentions: [], focusSeatId: null, clientMessageId: 'u3' });
    await flush(30);
    const t2 = claude.sent.at(-1)!;
    k.orchestrator.sendMessage({ taskId, text: '会被回退的插话', mentions: [], focusSeatId: null, clientMessageId: 'u4' });
    await flush(30);
    claude.finish(t2.handle);
    await flush(30);
    assert.ok(claude.sent.at(-1)!.input.text.includes('会被回退的插话'));
  } finally { await k.close(); }
});

test('follow-up timeline: queue (no native steer), edit/remove/sendNow & RPC queue/*', async () => {
  const adapters = makeFakeAdapters();
  const agy = adapters.antigravity as FlowAdapter;
  agy.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({ title: 'Queue', projectDir: null, lead: { backend: 'antigravity', modelId: 'gemini-3', effort: null }, permission: 'auto_edit' });
    const taskId = snap.task.id;
    k.orchestrator.sendMessage({ taskId, text: '第一轮', mentions: [], focusSeatId: null, clientMessageId: 'q1' });
    await flush(30);

    // Agy has no native steer -> queued without hitting board
    const r2 = k.orchestrator.sendMessage({ taskId, text: '排队消息 A', mentions: [], focusSeatId: null, clientMessageId: 'q2' });
    assert.equal(r2.ok, true);
    if (r2.ok) assert.equal(r2.delivery, 'queued');
    const q = k.orchestrator.listQueue(taskId);
    assert.equal(q.length, 1);

    // Edit queued message
    const upd = k.orchestrator.updateQueued({ taskId, queueId: q[0]!.id, text: '排队消息 A-改', mentions: [] });
    assert.equal(upd.ok, true);
    // Add second & remove it
    const r3 = k.orchestrator.sendMessage({ taskId, text: '排队消息 B', mentions: [], focusSeatId: null, clientMessageId: 'q3' });
    assert.equal(r3.ok && r3.delivery === 'queued', true);
    const q2 = k.orchestrator.listQueue(taskId);
    assert.equal(q2.length, 2);
    assert.equal(k.orchestrator.removeQueued(taskId, q2[1]!.id).removed, true);

    // sendQueuedNow with interrupt triggers adapter interrupt and drains on turn end
    const sn = await k.orchestrator.sendQueuedNow(taskId, q[0]!.id, 'interrupt');
    assert.equal(sn.ok, true);
    await flush(40);
    assert.equal(k.orchestrator.listQueue(taskId).length, 0);
    assert.ok(agy.sent.at(-1)!.input.text.includes('排队消息 A-改'));

    // RPC dispatcher wires task/get + queue/list
    const frames: unknown[] = [];
    const conn = k.rpc.attach((f) => frames.push(f));
    await conn.handleFrame({ id: 1, kind: 'req', method: 'queue/list', params: { taskId } });
    assert.ok(frames.length >= 1);
    conn.detach();
  } finally { await k.close(); }
});
