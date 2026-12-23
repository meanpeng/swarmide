import { approvalDetails } from './helpers/attention';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AutoApprovalSummaryPayload, NormEvent, SessionHandle } from '@swarmide/shared';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { waitFor } from './helpers/adapters';
import { board, makeEnv, send } from './helpers/flow';

const approvalEvent = (
  handle: SessionHandle,
  id: string,
  command: string,
  extra: { rawInput?: Record<string, unknown>; title?: string; toolCallId?: string | null } = {},
): NormEvent => ({
  type: 'approval_request',
  sessionId: handle.sessionId,
  backend: handle.backend,
  turnId: null,
  at: Date.now(),
  nativeRequestId: id,
  toolCallId: extra.toolCallId ?? null,
  title: extra.title ?? `Run ${command}`,
  command,
  paths: [],
  rawInput: extra.rawInput ?? { tool: 'Bash', kind: 'command', swarmTool: false, input: { command } },
  options: [],
});

async function setup() {
  const env = makeEnv();
  const rpc = new RpcDispatcher(env.orch);
  const { task } = await env.orch.createTask({
    title: '降噪',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  send(env, task.id, '开工', 'c1');
  await waitFor(() => env.claude.sent.length === 1, 'turn');
  return { env, rpc, taskId: task.id, leadId: task.leadSeatId, handle: env.claude.sent[0]!.handle };
}

test('approval/respondBatch & taskAllowlist: plain commands allowed once, hard/escape/network skipped, allowlist revocable', async () => {
  const { env, rpc, taskId, leadId, handle } = await setup();
  try {
    env.claude.emitNorm(approvalEvent(handle, 'n1', 'npm run build'));
    env.claude.emitNorm(approvalEvent(handle, 'n2', 'make all'));
    env.claude.emitNorm(approvalEvent(handle, 'g1', 'git push origin main'));
    env.claude.emitNorm(
      approvalEvent(handle, 'e1', 'npm run build -- --x', {
        rawInput: {
          tool: 'Bash',
          kind: 'command',
          swarmTool: false,
          sandboxEscape: true,
          input: { command: 'npm run build -- --x', dangerouslyDisableSandbox: true },
        },
      }),
    );
    env.claude.emitNorm(
      approvalEvent(handle, 'w1', '', {
        title: '沙箱请求联网：example.com',
        rawInput: {
          tool: 'SandboxNetworkAccess',
          kind: 'permission_escalation',
          swarmTool: false,
          networkHost: 'example.com',
          input: { host: 'example.com', sandboxNetwork: true },
        },
      }),
    );
    const pending = approvalDetails(env.orch.getTaskSnapshot(taskId));
    const byNative = Object.fromEntries(pending.map((p) => [p.nativeRequestId, p]));
    const { results } = await rpc.call('approval/respondBatch', {
      approvalIds: pending.map((p) => p.id),
      decision: { decision: 'allow', scope: 'session' },
    });
    const by = (k: string) => results.find((r) => r.approvalId === byNative[k]!.id)!;
    assert.equal(by('n1').ok && by('n2').ok, true);
    assert.equal(by('g1').skipped, 'hard_gate');
    assert.equal(by('e1').skipped, 'sandbox_escape');
    assert.equal(by('w1').skipped, 'network');
    assert.deepEqual(env.store.workflow.sessionAllow(taskId, leadId), []);
    const denied = await rpc.call('approval/respondBatch', {
      approvalIds: approvalDetails(env.orch.getTaskSnapshot(taskId)).map((p) => p.id),
      decision: { decision: 'deny', message: 'no' },
    });
    assert.ok(denied.results.every((r) => r.ok));

    // taskAllowlist list + revoke
    env.claude.emitNorm(approvalEvent(handle, 'a1', 'npm run build'));
    env.claude.emitNorm(approvalEvent(handle, 'a2', 'make all'));
    for (const p of approvalDetails(env.orch.getTaskSnapshot(taskId)))
      await rpc.call('approval/respond', { approvalId: p.id, decision: { decision: 'allow', scope: 'session' } });
    assert.deepEqual((await rpc.call('taskAllowlist/list', { taskId })).map((e) => e.pattern).sort(), ['make all *', 'npm run build *']);
    assert.deepEqual(
      (await rpc.call('taskAllowlist/revoke', { taskId, seatId: leadId, pattern: 'make all *' })).map((e) => e.pattern),
      ['npm run build *'],
    );
    env.claude.emitNorm(approvalEvent(handle, 'a3', 'make all'));
    assert.equal(approvalDetails(env.orch.getTaskSnapshot(taskId)).length, 1);
  } finally {
    await env.cleanup();
  }
});

test('failed turn posts its folded auto-approval summary without carrying approvals into the retry', async () => {
  const { env, taskId, handle } = await setup();
  try {
    (env.claude.capabilities as { sandbox?: 'cli' | 'none' }).sandbox = 'cli';
    await env.orch.setPermissionSettings({ sandboxFallback: { 'claude-code': false } });
    env.claude.finish(handle);
    await waitFor(() => env.store.tasks.getSeat(taskId, env.store.tasks.listSeats(taskId)[0]!.id)!.runtime === 'idle', 'idle');
    assert.ok(!board(env, taskId).some((e) => (e.payload as { type?: string } | null)?.type === 'auto_approval_summary'));

    await env.orch.setPermissionSettings({ sandboxFallback: { 'claude-code': true } });
    send(env, taskId, '第二轮', 'c2');
    await waitFor(() => env.claude.sent.length === 2, 'turn 2');
    const h2 = env.claude.sent[1]!.handle;
    const tool = (id: string, command: string): NormEvent => ({
      type: 'tool_call',
      sessionId: h2.sessionId,
      backend: h2.backend,
      turnId: null,
      at: Date.now(),
      toolCallId: id,
      name: 'Bash',
      kind: 'execute',
      title: command,
      input: { command },
      status: 'pending',
    });
    env.claude.emitNorm(tool('t1', 'python3 - <<EOF\nprint(1)\nEOF'));
    env.claude.emitNorm(tool('t2', 'npm test'));
    env.claude.emitNorm(tool('t3', 'curl https://example.com'));
    env.claude.emitNorm(approvalEvent(h2, 'x1', 'curl https://example.com', { toolCallId: 't3' }));
    env.claude.emitNorm(tool('t4', 'git commit -m x'));
    env.claude.emitNorm({
      type: 'tool_update',
      sessionId: h2.sessionId,
      backend: h2.backend,
      turnId: null,
      at: Date.now(),
      toolCallId: 't4',
      status: 'failed',
      error: 'Permission to use Bash with command git commit -m x has been denied.',
    });
    env.claude.emitNorm(approvalEvent(h2, 'p1', 'git status'));
    env.claude.emitNorm(
      approvalEvent(h2, 'p2', 'mcp', { rawInput: { tool: 'mcp__swarm__board_post', kind: 'mcp_tool', swarmTool: true, input: {} } }),
    );
    env.claude.finish(h2, 'error');
    await waitFor(
      () => board(env, taskId).some((e) => (e.payload as { type?: string } | null)?.type === 'auto_approval_summary'),
      'summary',
    );
    const ev = board(env, taskId).find((e) => (e.payload as { type?: string } | null)?.type === 'auto_approval_summary')!;
    const p = ev.payload as AutoApprovalSummaryPayload;
    assert.equal(p.sandboxTotal, 2);
    assert.equal(p.policyTotal, 1);
    assert.match(ev.body, /本轮自动放行 3 条：沙箱内 2 \/ 策略 1/);
    assert.equal(env.store.turnSummaries.get(taskId, ev.kernelTurnId!)?.autoApprovals, 3);
    await waitFor(() => env.claude.sent.length === 3, 'retried turn');
    env.claude.finish(env.claude.sent[2]!.handle);
    assert.deepEqual(
      env.orch.getTaskSnapshot(taskId).turnSummaries?.map((s) => s.autoApprovals),
      [0, 3, 0],
    );
  } finally {
    await env.cleanup();
  }
});

test('attention projection: pending approvals join the single 「需要你」list with one todo rule and push on change', async () => {
  const { env, rpc, taskId, handle } = await setup();
  try {
    env.claude.emitNorm(approvalEvent(handle, 'a1', 'npm run build'));
    await waitFor(() => (env.orch.getTaskSnapshot(taskId).attention ?? []).length === 1, 'attention item');
    const [item] = env.orch.getTaskSnapshot(taskId).attention!;
    assert.equal(item!.source, 'approval');
    assert.equal(item!.summary, 'npm run build');
    assert.equal(item!.countsAsTodo, true);
    assert.equal(
      item!.source === 'approval' && item!.detail.nativeRequestId,
      'a1',
      'the full approval detail is kept for its own decision flow',
    );
    assert.equal(env.orch.listTasks().find((t) => t.id === taskId)?.todoCount, 1);
    await waitFor(
      () => env.emitted.some((e) => e.event === 'attention/updated' && (e.payload as { items: unknown[] }).items.length === 1),
      'push with the item',
    );

    await rpc.call('approval/respond', { approvalId: item!.id as never, decision: { decision: 'deny', message: 'no' } });
    await waitFor(
      () => env.emitted.some((e) => e.event === 'attention/updated' && (e.payload as { items: unknown[] }).items.length === 0),
      'push after resolution',
    );
    assert.deepEqual(env.orch.getTaskSnapshot(taskId).attention, []);
    assert.equal(env.orch.listTasks().find((t) => t.id === taskId)?.todoCount, 0);
  } finally {
    await env.cleanup();
  }
});

for (const backend of ['codex', 'antigravity', 'claude-code'] as const)
  test('deny reason reaches ' + backend, async (t) => {
    const env = makeEnv();
    t.after(env.cleanup);
    const adapter = backend === 'claude-code' ? env.claude : backend === 'codex' ? env.codex : env.agy;
    const { task } = await env.orch.createTask({ projectDir: null, lead: { backend, modelId: 'm', effort: null }, permission: 'ask' });
    send(env, task.id, '开工', 'deny');
    await waitFor(() => adapter.sent.length === 1, 'started');
    adapter.emitNorm(approvalEvent(adapter.sent[0]!.handle, 'denied', 'git push'));
    const approval = approvalDetails(env.orch.getTaskSnapshot(task.id))[0]!;
    const decision = { decision: 'deny' as const, message: '等测试通过' };
    await new RpcDispatcher(env.orch).call('approval/respond', { approvalId: approval.id, decision });
    assert.deepEqual(adapter.approvalAnswers[0]!.decision, decision);
    if (backend !== 'claude-code')
      await waitFor(() => adapter.steered.some((s) => s.input.text.includes(decision.message)), 'reason forwarded');
  });
