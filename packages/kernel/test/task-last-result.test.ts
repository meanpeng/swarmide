import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApprovalId, EngineSessionId, TaskId, TaskSummary, TurnId } from '@swarmide/shared';
import { waitFor } from './helpers/adapters';
import { flush, hireSeats, newTask, send, useEnv, type Env } from './helpers/flow';

const summaryPushes = (env: Env, taskId: TaskId): TaskSummary[] =>
  env.emitted
    .filter((e) => e.event === 'taskSummary/updated' && (e.payload as { taskId: TaskId }).taskId === taskId)
    .map((e) => (e.payload as { summary: TaskSummary }).summary);

function assertLastResultMatchesSnapshot(env: Env, taskId: TaskId): number | null {
  const listed = env.orch.listTasks().find((t) => t.id === taskId)!;
  const pushed = summaryPushes(env, taskId).at(-1);
  assert.ok(pushed, 'expected at least one taskSummary/updated push');
  assert.deepEqual(pushed, listed, 'incremental taskSummary/updated must match fresh task/list snapshot');
  return listed.lastResultAt;
}

test('lastResultAt updates on user-facing lead turn end, ignores progress/silent/member/rename, and matches incremental push', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  assert.equal(env.orch.listTasks().find((x) => x.id === taskId)!.lastResultAt, null, 'new task starts with null lastResultAt');

  // 1. Mid-turn progress output does not update lastResultAt.
  send(env, taskId, '帮我看下代码', 'm1');
  await waitFor(() => env.claude.sent.length === 1, 'lead turn 1 started');
  const firstHandle = env.claude.sent[0]!.handle;
  env.claude.emitNorm({
    type: 'text_delta',
    sessionId: firstHandle.sessionId,
    backend: 'claude-code',
    turnId: 't1' as TurnId,
    messageId: 'i1',
    text: '正在排查...',
    at: 2_000,
  });
  await flush();
  assert.equal(env.orch.listTasks().find((x) => x.id === taskId)!.lastResultAt, null, 'streaming progress must not update lastResultAt');

  // 2. Lead turn finishes with a user-visible reply -> updates lastResultAt.
  env.claude.finish(firstHandle, 'end_turn');
  await flush();
  const afterReply = assertLastResultMatchesSnapshot(env, taskId);
  assert.ok(typeof afterReply === 'number' && afterReply > 0, 'lead reply turn end must set lastResultAt');

  // 3. Task rename updates updatedAt but must NOT update lastResultAt.
  const beforeUpdatedAt = env.orch.listTasks().find((x) => x.id === taskId)!.updatedAt;
  env.orch.renameTask(taskId, '新标题');
  await flush();
  const afterRename = env.orch.listTasks().find((x) => x.id === taskId)!;
  assert.ok(afterRename.updatedAt >= beforeUpdatedAt);
  assert.equal(assertLastResultMatchesSnapshot(env, taskId), afterReply, 'rename must not change lastResultAt');

  // 4. [SILENT] lead scheduling reply must NOT update lastResultAt.
  send(env, taskId, '继续调度', 'm2');
  await waitFor(() => env.claude.sent.length === 2, 'lead turn 2 started');
  const secondHandle = env.claude.sent[1]!.handle;
  env.claude.emitNorm({
    type: 'text_delta',
    sessionId: secondHandle.sessionId,
    backend: 'claude-code',
    turnId: 't2' as TurnId,
    messageId: 'i2',
    text: '[SILENT]',
    at: afterReply + 5_000,
  });
  env.claude.finish(secondHandle, 'end_turn');
  await flush();
  assert.equal(assertLastResultMatchesSnapshot(env, taskId), afterReply, '[SILENT] lead turn must not change lastResultAt');

  // 5. Member internal board_post and member turn end must NOT update lastResultAt.
  const [member] = await hireSeats(env.orch, taskId, leadId, [{ handle: '实现', access: 'read', backend: 'codex', modelId: 'm' }]);
  await flush();
  // Settle any lead turn triggered by hiring with [SILENT] so it doesn't count as a user reply.
  for (const s of env.claude.sent) {
    if (env.claude.isTurnActive(s.handle)) {
      env.claude.emitNorm({
        type: 'text_delta',
        sessionId: s.handle.sessionId,
        backend: 'claude-code',
        turnId: 't-hire' as TurnId,
        messageId: 'i-hire',
        text: '[SILENT]',
        at: afterReply + 6_000,
      });
      env.claude.finish(s.handle, 'end_turn');
    }
  }
  await flush();
  const baseline = env.orch.listTasks().find((x) => x.id === taskId)!.lastResultAt;
  await env.orch.handleMcpTool({ taskId, seatId: member!.id, role: 'member' }, 'board_post', { text: '成员内部进展同步', silent: true });
  await flush();
  assert.equal(assertLastResultMatchesSnapshot(env, taskId), baseline, 'member board_post must not change lastResultAt');

  // Direct message to member + member turn completion must not update lastResultAt.
  await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'board_post', { text: '请检查', to: [member!.handle] });
  await waitFor(() => env.codex.sent.length === 1, 'member turn started');
  const memberHandle = env.codex.sent[0]!.handle;
  env.codex.emitNorm({
    type: 'text_delta',
    sessionId: memberHandle.sessionId,
    backend: 'codex',
    turnId: 'mt1' as TurnId,
    messageId: 'mi1',
    text: '成员已完成检查',
    at: (baseline ?? 0) + 10_000,
  });
  env.codex.finish(memberHandle, 'end_turn');
  await flush();
  assert.equal(assertLastResultMatchesSnapshot(env, taskId), baseline, 'member turn end must not change lastResultAt');
});

test('lastResultAt updates when task stops needing user (ask_user gate, pending approval)', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  assert.equal(env.orch.listTasks().find((x) => x.id === taskId)!.lastResultAt, null);

  // 1. User-owned decision gate (ask_user) updates lastResultAt.
  await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'ask_user', {
    questions: [{ question: '选择方案？', options: ['方案 A', '方案 B'] }],
  });
  await flush();
  const afterGate = assertLastResultMatchesSnapshot(env, taskId);
  assert.ok(typeof afterGate === 'number' && afterGate > 0, 'pending user gate must set lastResultAt');

  // 2. Pending command approval with a newer timestamp advances lastResultAt.
  const sessId = 'sess-approval-1' as EngineSessionId;
  env.store.runtime.insertSession({
    id: sessId,
    taskId,
    seatId: leadId,
    backend: 'claude-code',
    model: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    nativeId: null,
    cwd: '/tmp' as never,
    state: 'ready',
    successionReason: null,
    previousSessionId: null,
    context: null,
    rate: null,
    pid: null,
    createdAt: afterGate + 100,
    closedAt: null,
  });
  const approvalAt = afterGate + 2_000;
  env.store.workflow.insertApproval({
    id: 'apr_test_1' as ApprovalId,
    taskId,
    seatId: leadId,
    sessionId: sessId,
    backend: 'claude-code',
    nativeRequestId: 'req-1',
    kind: 'command',
    title: '执行命令',
    command: 'npm test',
    paths: [],
    cwd: '/tmp' as never,
    rawInput: {},
    hardGate: false,
    state: 'pending',
    decidedBy: null,
    createdAt: approvalAt,
    decidedAt: null,
  });
  await flush();
  const afterApproval = assertLastResultMatchesSnapshot(env, taskId);
  assert.equal(afterApproval, approvalAt, 'pending approval must advance lastResultAt');
});
