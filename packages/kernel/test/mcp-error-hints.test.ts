/**
 * A rejected swarm tool call must carry its own fix (valid names, the tool's signature, what to wait for), so an
 * agent corrects itself in the next step instead of guessing or starting another round trip.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssignmentId } from '@swarmide/shared';
import { describeToolArgs } from '../src/mcp/schema-normalize';
import { resolveActiveSeat } from '../src/orchestrator/context';
import { hireSeats, newTask, useEnv } from './helpers/flow';

async function setup(t: test.TestContext) {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [coder, other] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '实现', access: 'write', backend: 'codex', modelId: 'gpt-x' },
    { handle: '旁观', access: 'read', backend: 'antigravity', modelId: 'gemini-y' },
  ]);
  const call = (seatId: string, tool: string, args: Record<string, unknown>) =>
    env.orch.handleMcpTool({ taskId, seatId: seatId as never, role: seatId === leadId ? 'lead' : 'member' }, tool, args);
  return { env, taskId, leadId, coder: coder!, other: other!, call };
}

test('seat names resolve from the mail-header label or a unique model id; a miss lists who is on duty', async (t) => {
  const { env, taskId, coder, other } = await setup(t);
  assert.equal(resolveActiveSeat(env.store, taskId, '@实现 · gpt-x').id, coder.id, 'the whole "handle · model" label');
  assert.equal(resolveActiveSeat(env.store, taskId, 'gemini-y').id, other.id, 'a model id used by exactly one seat');
  assert.throws(
    () => resolveActiveSeat(env.store, taskId, '设计'),
    (e: Error) =>
      /is not active in task/.test(e.message) && /没有名为 '设计'/.test(e.message) && /@实现/.test(e.message) && /@旁观/.test(e.message),
  );
  await env.orch.dismissSeat(taskId, other.id, true);
  assert.throws(() => resolveActiveSeat(env.store, taskId, '旁观'), /@旁观 已离岗.*当前在岗：.*@实现/);
});

test('a schema rejection names unknown arguments and shows the signature', async (t) => {
  const { leadId, call } = await setup(t);
  await assert.rejects(
    call(leadId, 'board_post', { message: 'hi', to: ['实现'] }),
    (e: Error) => /未识别的参数：message/.test(e.message) && /参数签名：\{ to\?: array, text: string/.test(e.message),
  );
  await assert.rejects(call(leadId, 'board_read', { sinceSeq: 13, limit: 15 }), /未识别的参数：sinceSeq.*since\?: integer/);
  await assert.rejects(call(leadId, 'board_read', { fromSeq: 13 }), /未识别的参数：fromSeq/);
  assert.equal(describeToolArgs({ type: 'object', properties: {} }, { a: 1 }), '', 'no signature, no hint');
});

test('state and ownership rejections say what to do next', async (t) => {
  const { leadId, coder, other, call } = await setup(t);
  await assert.rejects(call(other.id, 'report_done', { summary: '完成', assignmentId: 'asg_nope' }), /你名下没有未结束的派工单/);
  const { assignmentId } = (await call(leadId, 'assign', { title: '实现 A', seatHandle: '实现', brief: '做 A', checkers: ['旁观'] })) as {
    assignmentId: AssignmentId;
  };
  await assert.rejects(
    call(coder.id, 'report_done', { summary: '完成', assignmentId: 'asg_nope' }),
    new RegExp(`你名下未结束的派工单：${assignmentId}（working · 实现 A）`),
  );
  await assert.rejects(
    call(other.id, 'review_verdict', { assignmentId, round: 1, reviewedSha: 'a'.repeat(40), verdict: 'approve' }),
    /收到提审消息后再出具结论，现在不用重试/,
  );
  await assert.rejects(
    call(leadId, 'propose_staffing', {
      rows: [{ handle: '实现', access: 'write', model: { backend: 'codex', modelId: 'gpt-x' }, charter: { responsibility: 'x' } }],
    }),
    /@实现 已在岗，直接用 assign 派活即可/,
  );
});
