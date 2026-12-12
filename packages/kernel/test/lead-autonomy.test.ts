import type { PendingDecisionGate } from '../src/orchestrator/gates';
import { approvalDetails, gatesInLane } from './helpers/attention';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardSeq, Seat, SeatId, SessionHandle } from '@swarmide/shared';
import { waitFor } from './helpers/adapters';
import { useEnv, newTask, send } from './helpers/flow';

const rows = [
  {
    handle: '开发',
    access: 'write',
    permission: 'ask',
    model: { backend: 'antigravity', modelId: 'm' },
    charter: { responsibility: '实现' },
  },
  {
    handle: '审查',
    access: 'read',
    permission: 'read_only',
    model: { backend: 'codex', modelId: 'm' },
    charter: { responsibility: '审查' },
  },
];

test('members keep their own permission whatever the lead runs at; member questions always go to the lead', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const leadCall = (tool: string, args: Record<string, unknown> = {}) =>
    env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, tool, args);
  assert.deepEqual(await leadCall('pending_decisions'), []);
  const {
    seats: [dev, reviewer],
  } = (await leadCall('propose_staffing', { rows })) as { seats: Seat[] };
  assert.equal(dev?.lifecycle, 'active');
  assert.equal(dev?.permission, 'auto_edit', 'writable members are hired as auto_edit');
  assert.equal(reviewer?.permission, 'read_only');
  assert.deepEqual(gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision'), []);

  const request = (handle: SessionHandle, id: string, command = 'npm test') => ({
    type: 'approval_request' as const,
    sessionId: handle.sessionId,
    backend: handle.backend,
    turnId: null,
    at: Date.now(),
    nativeRequestId: id,
    toolCallId: null,
    title: command,
    command,
    paths: [],
    rawInput: null,
    options: [],
  });
  const startDev = (id: string) => send(env, taskId, id, id, { focusSeatId: dev!.id });
  startDev('one');
  await waitFor(() => env.agy.sent.length === 1, 'member receives first message');
  assert.equal(env.agy.opened.at(-1)?.opts.permission, 'auto_edit');
  const question = (await env.orch.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'ask_user', {
    questions: [{ question: '先核对范围？' }],
  })) as { seq: BoardSeq };
  assert.deepEqual(gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision'), []);
  assert.equal(((await leadCall('pending_decisions')) as PendingDecisionGate[])[0]?.seq, question.seq);

  env.agy.emitNorm(request(env.agy.sent[0]!.handle, 'hard-gate', 'git push'));
  await waitFor(() => env.agy.approvalAnswers.length === 1, 'member hard gate answered');
  assert.equal(env.agy.approvalAnswers[0]!.decision.decision, 'deny', 'a member hard gate is denied, not queued for the user');
  assert.match((env.agy.approvalAnswers[0]!.decision as { message?: string }).message ?? '', /不可申请/);
  assert.equal(approvalDetails(env.orch.getTaskSnapshot(taskId)).length, 0);
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  assert.equal(env.agy.approvalAnswers.length, 1, 'the lead switching to full access changes nothing for members');
  assert.equal(env.store.tasks.getSeat(taskId, dev!.id)?.currentSessionId, env.agy.sent[0]!.handle.sessionId, 'member session is kept');

  env.agy.finish(env.agy.sent[0]!.handle);
  startDev('two');
  await waitFor(() => env.agy.sent.length === 2, 'member runs again');
  assert.equal(env.agy.opened.at(-1)?.opts.permission, 'auto_edit');
  const reviewerHandle = (await env.orch.ensureSessionHandle(env.store.tasks.seatByHandle(taskId, '审查')!)).handle;
  assert.equal(env.codex.opened.at(-1)?.opts.permission, 'read_only');
  env.codex.emitNorm(request(reviewerHandle, 'readonly'));
  assert.equal(env.codex.approvalAnswers.at(-1)?.decision.decision, 'deny');
});

test('a member resumes automatically when its known quota window resets', async (t) => {
  const env = useEnv(t);
  const { task } = await env.orch.createTask({
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const leadCall = (tool: string, args: Record<string, unknown> = {}) =>
    env.orch.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, tool, args);
  const {
    seats: [dev],
  } = (await leadCall('propose_staffing', { rows: [rows[0]] })) as { seats: Seat[] };
  send(env, task.id, '运行检查', 'quota-work', { focusSeatId: dev!.id });
  await waitFor(() => env.agy.sent.length === 1, 'member receives work');
  const now = Date.now();
  env.store.runtime.insertQuota({
    backend: 'antigravity',
    group: null,
    plan: null,
    fetchedAt: now,
    provenance: 'reported',
    windows: [{ name: 'five_hour', windowMinutes: 300, usedFraction: 1, resetsAt: now + 100, status: 'exhausted' }],
  });
  env.agy.finish(env.agy.sent[0]!.handle, 'quota_exhausted');
  const [gate] = (await leadCall('pending_decisions')) as PendingDecisionGate[];
  assert.equal(gate?.kind, 'quota_blocked');
  assert.deepEqual(gatesInLane(env.orch.getTaskSnapshot(task.id), 'decision'), []);
  await waitFor(() => env.agy.sent.length === 2, 'retry after quota reset');
  assert.match(env.agy.sent[1]!.input.text, /运行检查/);
  assert.deepEqual(env.store.gates.scheduledQuotaWaits(task.id), []);
});

test('startup re-arms the lead question countdown and keeps member questions with the lead', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const caller = { taskId, seatId: leadId, role: 'lead' as const };
  const {
    seats: [dev],
  } = (await env.orch.handleMcpTool(caller, 'propose_staffing', { rows: [rows[0]] })) as { seats: Seat[] };
  const memberQ = (await env.orch.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'ask_user', {
    questions: [{ question: '成员的问题' }],
  })) as { seq: BoardSeq };
  const leadQ = (await env.orch.handleMcpTool(caller, 'ask_user', { questions: [{ question: '主控问用户的问题' }] })) as {
    seq: BoardSeq;
    autoResolveAt: number;
  };
  assert.ok(leadQ.autoResolveAt > Date.now(), 'the lead question is timed even when the lead is not at full access');
  await env.orch.reconcileOnStartup();
  assert.deepEqual(
    gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision')?.map((g) => g.id),
    [leadQ.seq],
  );
  assert.equal((env.store.board.getEvent(taskId, leadQ.seq)?.payload as { autoResolveAt?: number }).autoResolveAt, leadQ.autoResolveAt);
  const gates = (await env.orch.handleMcpTool(caller, 'pending_decisions', {})) as PendingDecisionGate[];
  assert.deepEqual(
    gates.map((g) => g.seq),
    [memberQ.seq],
  );
});

test('the lead staffs, answers a member and arbitrates review without user decision cards', async (t) => {
  const env = useEnv(t, { maxReviewRounds: 2 });
  const { task } = await env.orch.createTask({
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const taskId = task.id,
    lead = task.leadSeatId;
  const call = (seatId: SeatId, tool: string, args: Record<string, unknown> = {}) =>
    env.orch.handleMcpTool({ taskId, seatId, role: seatId === lead ? 'lead' : 'member' }, tool, args);
  const {
    seats: [dev, reviewer],
  } = (await call(lead, 'propose_staffing', { rows })) as { seats: Seat[] };
  assert.equal(dev?.lifecycle, 'active');
  assert.equal(reviewer?.lifecycle, 'active');
  // 主控自己的提问面向用户（多题 + 推荐项），带超时自动采纳。
  const leadAsk = (await call(lead, 'ask_user', {
    questions: [
      { question: '侧重点？', options: ['(Recommended) 稳定', '速度'], recommendedIndex: 0 },
      { question: '要哪些交付？', options: ['文档', '代码'], multiSelect: true },
    ],
  })) as { seq: BoardSeq; status: string; autoResolveAt: number };
  assert.equal(leadAsk.status, 'pending');
  assert.ok(leadAsk.autoResolveAt > Date.now());
  const leadGate = env.store.board.getEvent(taskId, leadAsk.seq)!;
  assert.equal((leadGate.payload as { decisionOwner?: string }).decisionOwner, undefined);
  assert.equal((leadGate.payload as { questions: unknown[] }).questions.length, 2);
  assert.deepEqual(
    gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision')?.map((g) => g.id),
    [leadAsk.seq],
  );
  env.orch.answerAskUser({
    taskId,
    gateSeq: leadAsk.seq,
    answers: [
      { questionIndex: 0, selectedOptions: ['速度'] },
      { questionIndex: 1, selectedOptions: [], skipped: true },
    ],
  });
  const question = (await call(dev!.id, 'ask_user', { questions: [{ question: '选哪个？', options: ['一', '二'] }] })) as { seq: BoardSeq };
  assert.deepEqual(gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision'), []);
  assert.deepEqual(env.store.board.getEvent(taskId, question.seq)?.to, [lead]);
  await assert.rejects(
    call(dev!.id, 'resolve_decision', {
      gateSeq: question.seq,
      decision: 'answer',
      answers: [{ questionIndex: 0, selectedOptions: ['一'] }],
    }),
    /lead role required/i,
  );
  const answer = (await call(lead, 'resolve_decision', {
    gateSeq: question.seq,
    decision: 'answer',
    answers: [{ questionIndex: 0, selectedOptions: ['二'] }],
  })) as { receiptSeq: BoardSeq };
  assert.match(env.store.board.getEvent(taskId, answer.receiptSeq)?.body ?? '', /主控回答.*二/);

  const { assignmentId } = (await call(lead, 'assign', { title: '测试派活', seatHandle: '开发', checkers: ['审查'], brief: '交付 A' })) as {
    assignmentId: string;
  };
  for (const round of [1, 2]) {
    const { deliverySha } = (await call(dev!.id, 'submit_for_review', { assignmentId, summary: '交付' })) as { deliverySha: string };
    await call(reviewer!.id, 'review_verdict', {
      assignmentId,
      round,
      reviewedSha: deliverySha,
      verdict: 'changes_requested',
      blockers: [{ file: 'a.ts', line: 1, repro: 'test', why: 'broken' }],
    });
  }
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId as never)?.state, 'arbitrating');
  assert.deepEqual(await call(lead, 'pending_decisions'), [], 'arbitration is an assignment state, not a decision card');
  assert.deepEqual(gatesInLane(env.orch.getTaskSnapshot(taskId), 'decision'), []);
  await assert.rejects(call(lead, 'arbitrate', { assignmentId, decision: 'accept', rationale: '' }), /理由/);
  await call(lead, 'arbitrate', { assignmentId, decision: 'accept', rationale: '该分支功能由外部测试覆盖' });
  const ruling = env.store.execution.kernelEventsOfType(taskId, 'arbitration_decision').at(-1)!;
  assert.match(env.store.board.getEvent(taskId, ruling.seq as BoardSeq)?.body ?? '', /主控仲裁.*理由：该分支功能由外部测试覆盖/s);
  assert.deepEqual(await call(lead, 'accept_and_merge', { assignmentId }), { status: 'accepted_no_worktree' });

  // No pingpong breaker any more: member-to-lead messages never pause the task.
  await call(dev!.id, 'board_post', { to: ['主控'], text: '补充进展' });
  assert.equal(env.store.tasks.getTask(taskId)?.status, 'active');
});

test('a user quota wait is restored on startup and retries automatically', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const seat = env.store.tasks.getSeat(taskId, leadId)!;
  const now = Date.now();
  env.store.tasks.updateSeat(taskId, leadId, { runtime: 'quota_blocked' });
  const gate = env.orch.gates.raiseQuotaBlocked(taskId, seat, now + 150, now)!;
  env.orch.decideQuotaBlocked({ taskId, gateSeq: gate.seq, decision: 'wait' });
  env.orch.gates.shutdown();
  assert.equal(env.store.gates.scheduledQuotaWaits(taskId).length, 1);
  await env.orch.reconcileOnStartup();
  await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'quota retry');
  assert.equal(env.store.gates.scheduledQuotaWaits(taskId).length, 0);
});

test('member quota is escalated when every other backend is known exhausted', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const lead = { taskId, seatId: leadId, role: 'lead' as const };
  const {
    seats: [dev],
  } = (await env.orch.handleMcpTool(lead, 'propose_staffing', { rows: [rows[0]] })) as { seats: Seat[] };
  send(env, taskId, '运行检查', 'quota-no-replacement', { focusSeatId: dev!.id });
  await waitFor(() => env.agy.sent.length === 1, 'member receives work');
  const now = Date.now();
  for (const backend of ['claude-code', 'codex'] as const) {
    env.store.runtime.insertQuota({
      backend,
      group: null,
      plan: null,
      fetchedAt: now,
      provenance: 'reported',
      windows: [{ name: 'window', windowMinutes: 60, usedFraction: 1, resetsAt: now + 60_000, status: 'exhausted' }],
    });
  }
  env.agy.finish(env.agy.sent[0]!.handle, 'quota_exhausted');
  await waitFor(() => env.orch.gates.pending(taskId, 'user').length === 1, 'quota decision reaches the user');
  assert.equal(env.orch.gates.pending(taskId, 'user')[0]?.kind, 'quota_blocked');
  await env.orch.reconcileOnStartup();
  assert.equal(env.orch.gates.pending(taskId, 'user')[0]?.kind, 'quota_blocked');
});
