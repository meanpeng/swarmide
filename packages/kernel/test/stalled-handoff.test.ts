/**
 * A member that asks the lead for something and then stops must never leave the task silently idle
 * (2026-12-10 live session: the request was posted without `to`, reached nobody, and the stop reminder was
 * suppressed by a question asked and answered earlier in the same long turn).
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssignmentId, BoardSeq } from '@swarmide/shared';
import type { StoredTurnMessage as AgentMessagePayload } from '../src/util/turn-message';
import { waitFor } from './helpers/adapters';
import { flush, hireSeats, makeFakeAdapters, newTask, useEnv } from './helpers/flow';
import { memoryKernel } from './helpers/kernel';

async function setup(t: test.TestContext) {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [dev, peer] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '动画工坊', access: 'write', backend: 'codex', modelId: 'm' },
    { handle: '动画', access: 'read', backend: 'antigravity', modelId: 'm2' },
  ]);
  const call = (seatId: string, tool: string, args: Record<string, unknown>) =>
    env.orch.handleMcpTool({ taskId, seatId: seatId as never, role: seatId === leadId ? 'lead' : 'member' }, tool, args);
  const delivered = (seatId: string, seq: number) =>
    env.store.board.deliveriesFor(taskId, seatId as never, ['pending', 'delivered', 'consumed']).some((d) => d.seq === seq);
  return { env, taskId, leadId, dev: dev!, peer: peer!, call, delivered };
}

test('board_post without `to` reaches the seats @mentioned in the text, and says so when it reaches nobody', async (t) => {
  const { leadId, dev, peer, call, delivered } = await setup(t);
  const asked = (await call(dev.id, 'board_post', { text: '【动画工坊→@主控】请代跑静帧' })) as {
    seq: number;
    deliveredTo: string[];
    note?: string;
  };
  assert.deepEqual(asked.deliveredTo, ['主控']);
  assert.equal(asked.note, undefined);
  assert.ok(delivered(leadId, asked.seq));
  const longest = (await call(leadId, 'board_post', { text: '@动画工坊 先修 act3，@动画 不用动' })) as { deliveredTo: string[] };
  assert.deepEqual(longest.deliveredTo.sort(), ['动画', '动画工坊'].sort(), 'a handle that prefixes another does not swallow it');
  const self = (await call(dev.id, 'board_post', { text: '我是 @动画工坊，记录一下' })) as { deliveredTo: string[]; note?: string };
  assert.deepEqual(self.deliveredTo, [], 'never routed to the author');
  assert.match(self.note ?? '', /没有投递给任何人/);
  const explicit = (await call(dev.id, 'board_post', { text: '@主控 看一下', to: ['动画'] })) as { deliveredTo: string[] };
  assert.deepEqual(explicit.deliveredTo, ['动画'], 'an explicit `to` wins over mentions');
  const silent = (await call(dev.id, 'board_post', { text: '@主控 仅记录', silent: true })) as { deliveredTo: string[]; note?: string };
  assert.deepEqual([silent.deliveredTo, silent.note], [[], undefined]);
  void peer;
});

test('a question answered earlier in the same turn does not hide that the member stopped without delivering', async (t) => {
  const { env, taskId, leadId, dev, call } = await setup(t);
  const reminders = () => env.store.execution.kernelEventsOfType(taskId, 'member_stopped');
  (await call(leadId, 'assign', { title: '做动画', seatHandle: '动画工坊', brief: '交付' })) as { assignmentId: AssignmentId };
  await waitFor(() => env.codex.sent.length === 1, 'member turn');
  const q = (await call(dev.id, 'ask_user', { questions: [{ question: '用哪组数字？', options: ['A', 'B'] }] })) as { seq: BoardSeq };
  await call(leadId, 'resolve_decision', { gateSeq: q.seq, decision: 'answer', answers: [{ questionIndex: 0, selectedOptions: ['A'] }] });
  // The answer reached the running turn; nothing is left to wake the member afterwards.
  const pending = env.store.board.deliveriesFor(taskId, dev.id, ['pending', 'delivered']).map((d) => d.seq);
  env.store.board.setDeliveryState(taskId, dev.id, pending, 'delivered', Date.now());
  env.store.board.setDeliveryState(taskId, dev.id, pending, 'consumed', Date.now());
  env.codex.finish(env.codex.sent[0]!.handle);
  await waitFor(() => reminders().length === 1, 'the lead is told the member stopped');
});

test('an approval mark for a call the turn never announced does not become a stuck "待审批" step', async (t) => {
  const adapters = makeFakeAdapters(false);
  const codex = adapters.codex;
  const k = await memoryKernel(t, adapters);
  const { task } = await k.orchestrator.createTask({
    title: 'ghost',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'gpt-test', effort: null },
    permission: 'auto_edit',
  });
  k.orchestrator.sendMessage({ taskId: task.id, text: 'Go', mentions: [], focusSeatId: null, clientMessageId: 'g-1' });
  await flush(30);
  const { handle, turnId } = codex.sent[0]!;
  codex.tool(handle, 'known', 'in_progress');
  for (const [id, status] of [
    ['known', 'awaiting_approval'],
    ['83507ca5-53f0-4505-9e3f-bb4056536847', 'awaiting_approval'],
  ] as const) {
    codex.emitNorm({ type: 'tool_update', sessionId: handle.sessionId, turnId, backend: 'codex', at: codex.clock, toolCallId: id, status });
  }
  codex.tool(handle, 'known', 'completed', 'ok');
  codex.finish(handle);
  await flush(30);
  const final = k.store.board.page(task.id, undefined, 20).find((e) => e.kind === 'agent_message' && e.turnId === turnId);
  const steps = (final?.payload as AgentMessagePayload | undefined)?.steps ?? [];
  assert.deepEqual(
    steps.map((s) => s.kind === 'tool' && [s.toolCallId, s.status]),
    [['known', 'completed']],
  );
});
