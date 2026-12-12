import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { StoredTurnMessage as AgentMessagePayload } from '../src/util/turn-message';
import { memoryKernel } from './helpers/kernel';
import { FlowAdapter, flush, makeFakeAdapters } from './helpers/flow';

test('turn history preserves tool output and confirmed results when another tool has no final update', async (t) => {
  const adapters = makeFakeAdapters(false);
  const codex = adapters.codex;
  const k = await memoryKernel(t, adapters);
  const { task } = await k.orchestrator.createTask({
    title: 'Tool history',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'gpt-test', effort: null },
    permission: 'auto_edit',
  });
  k.orchestrator.sendMessage({ taskId: task.id, text: 'Verify', mentions: [], focusSeatId: null, clientMessageId: 'verify-1' });
  await flush(30);
  const { handle, turnId } = codex.sent[0]!;
  codex.tool(handle, 'confirmed', 'in_progress');
  codex.tool(handle, 'confirmed', 'completed', 'done');
  codex.tool(handle, 'unreported', 'in_progress');
  codex.emitNorm({
    type: 'tool_update',
    sessionId: handle.sessionId,
    turnId,
    backend: 'codex',
    at: codex.clock,
    toolCallId: 'unreported',
    status: 'in_progress',
    outputDelta: 'partial output',
  });
  codex.finish(handle);
  await flush(30);

  const final = k.store.board.page(task.id, undefined, 20).find((e) => e.kind === 'agent_message' && e.turnId === turnId);
  const payload = final?.payload as AgentMessagePayload | undefined;
  assert.equal(payload?.turnEnd?.stopReason, 'end_turn');
  const userSeq = k.store.board.page(task.id, undefined, 20).find((e) => e.kind === 'user_message')!.seq;
  assert.deepEqual(payload?.triggerSeqs, [userSeq], 'the final message records which delivery started the turn');
  assert.deepEqual(
    payload?.steps?.map((step) => step.kind === 'tool' && [step.toolCallId, step.status, step.output]),
    [
      ['confirmed', 'completed', 'done'],
      ['unreported', 'unconfirmed', 'partial output'],
    ],
  );
});

test('events a seat writes through swarm tools during its turn carry that turn id', async (t) => {
  const adapters = makeFakeAdapters(false);
  const codex = adapters.codex;
  const k = await memoryKernel(t, adapters);
  const { task } = await k.orchestrator.createTask({
    title: 'Turn-bound posts',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'gpt-test', effort: null },
    permission: 'auto_edit',
  });
  k.orchestrator.sendMessage({ taskId: task.id, text: 'Go', mentions: [], focusSeatId: null, clientMessageId: 'go-1' });
  await flush(30);
  const { handle, turnId } = codex.sent[0]!;
  const caller = { taskId: task.id, seatId: task.leadSeatId!, role: 'lead' as const };
  await k.orchestrator.handleMcpTool(caller, 'board_post', { text: '进度：已检查工作区' });
  codex.finish(handle);
  await flush(30);
  await k.orchestrator.handleMcpTool(caller, 'board_post', { text: '回合外的补充' });

  const posts = k.store.board
    .page(task.id, undefined, 50)
    .filter((e) => e.kind === 'agent_message' && !(e.payload as AgentMessagePayload | null)?.turnEnd);
  assert.deepEqual(
    posts.map((e) => [e.body, e.turnId]),
    [
      ['进度：已检查工作区', turnId],
      ['回合外的补充', null],
    ],
  );
  const final = k.store.board
    .page(task.id, undefined, 50)
    .find((e) => e.kind === 'agent_message' && (e.payload as AgentMessagePayload | null)?.turnEnd);
  assert.match(final?.kernelTurnId ?? '', /^kt_/, 'the turn record carries the kernel turn id');
  assert.deepEqual(
    posts.map((e) => e.kernelTurnId),
    [final?.kernelTurnId, null],
    'tool writes inside the turn share it; writes after the turn do not',
  );
});

test('follow-up timeline: native steer flushes prefix segment BEFORE interjection; rejected steer falls back to next turn', async (t) => {
  const adapters = makeFakeAdapters();
  const claude = adapters['claude-code'] as FlowAdapter;
  claude.autoFinish = false;
  const k = await memoryKernel(t, adapters);
  const snap = await k.orchestrator.createTask({
    title: 'Steer',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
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

  const events = k.store.board.page(taskId, undefined, 20);
  const pre = events.find((e) => e.body.includes('前半段输出'));
  const interj = events.find((e) => e.body === '补充一下');
  const post = events.find((e) => e.body.includes('后半段输出'));
  assert.ok(pre && interj && post && pre.seq < interj.seq && interj.seq < post.seq);
  assert.ok(pre.kernelTurnId && pre.kernelTurnId === post.kernelTurnId, 'flushed segment and final record belong to the same kernel turn');
  assert.equal(interj.kernelTurnId, pre.kernelTurnId, 'the user interjection belongs to the turn it steers');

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
});

test('follow-up timeline: agy uses the same queue, edit, and send-now steer flow', async (t) => {
  const adapters = makeFakeAdapters();
  const agy = adapters.antigravity as FlowAdapter;
  agy.autoFinish = false;
  const k = await memoryKernel(t, adapters);
  const snap = await k.orchestrator.createTask({
    title: 'Queue',
    projectDir: null,
    lead: { backend: 'antigravity', modelId: 'gemini-3', effort: null },
    permission: 'auto_edit',
  });
  const taskId = snap.task.id;
  k.orchestrator.sendMessage({ taskId, text: '第一轮', mentions: [], focusSeatId: null, clientMessageId: 'q1' });
  await flush(30);

  const r2 = k.orchestrator.sendMessage({
    taskId,
    text: '排队消息 A',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'q2',
    followUpMode: 'queue',
  });
  assert.equal(r2.ok, true);
  if (r2.ok) assert.equal(r2.delivery, 'queued');
  const { queue: q } = await k.rpc.call('task/get', { taskId });
  assert.equal(q.length, 1);

  // Edit queued message
  const upd = k.orchestrator.updateQueued({ taskId, queueId: q[0]!.id, text: '排队消息 A-改', mentions: [] });
  assert.equal(upd.ok, true);
  // Add second & remove it
  const r3 = k.orchestrator.sendMessage({
    taskId,
    text: '排队消息 B',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'q3',
    followUpMode: 'queue',
  });
  assert.equal(r3.ok && r3.delivery === 'queued', true);
  const { queue: q2 } = await k.rpc.call('task/get', { taskId });
  assert.equal(q2.length, 2);
  assert.equal(k.orchestrator.removeQueued(taskId, q2[1]!.id).removed, true);

  const sn = await k.orchestrator.sendQueuedNow(taskId, q[0]!.id);
  assert.equal(sn.outcome, 'steered');
  const steerEvent = sn.seq === null ? null : k.store.board.getEvent(taskId, sn.seq);
  assert.ok(steerEvent?.kernelTurnId);
  assert.equal(steerEvent.kernelTurnId, k.orchestrator.getTaskSnapshot(taskId).activeTurns[0]?.kernelTurnId);
  await flush(40);
  assert.deepEqual((await k.rpc.call('task/get', { taskId })).queue, []);
  assert.ok(agy.steered.at(-1)!.input.text.includes('排队消息 A-改'));
  assert.equal(agy.interrupts.length, 0);
  assert.equal(agy.sent.length, 1);

  const frames: unknown[] = [];
  const conn = k.rpc.attach((f) => frames.push(f));
  await conn.handleFrame({ id: 1, kind: 'req', method: 'queue/list', params: { taskId } });
  assert.deepEqual(frames, [
    {
      id: 1,
      kind: 'res',
      ok: false,
      error: { code: 'bad_request', message: 'unknown RPC method: queue/list' },
    },
  ]);
  conn.detach();
});
