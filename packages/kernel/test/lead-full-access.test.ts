import assert from 'node:assert/strict';
import test from 'node:test';
import type { BoardSeq, PendingDecisionGate, Seat, SeatId, SessionHandle } from '@swarmide/shared';
import { waitFor } from './helpers/adapters';
import { makeEnv, newTask, send } from './helpers/flow';

const rows = [
  { handle: '开发', access: 'write', permission: 'ask', model: { backend: 'antigravity', modelId: 'm' }, charter: { responsibility: '实现' } },
  { handle: '审查', access: 'read', permission: 'read_only', model: { backend: 'codex', modelId: 'm' }, charter: { responsibility: '审查' } },
];

test('lead full access applies to new and existing member sessions, then restores configured permissions', async () => {
  const env = makeEnv();
  try {
    const { taskId, leadId } = await newTask(env, 'claude-code');
    const leadCall = (tool: string, args: Record<string, unknown> = {}) => env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, tool, args);
    await assert.rejects(leadCall('pending_decisions'), /完全放行/);
    const proposal = await leadCall('propose_staffing', { rows }) as { proposalSeq: BoardSeq };
    assert.equal(env.orch.getTaskSnapshot(taskId).pendingDecisionGates?.[0]?.seq, proposal.proposalSeq);
    const { seats: [dev, reviewer] } = await env.orch.decideStaffing({ taskId, proposalSeq: proposal.proposalSeq, decision: 'approve' });

    const request = (handle: SessionHandle, id: string, command = 'npm test') => ({
      type: 'approval_request' as const, sessionId: handle.sessionId, backend: handle.backend, turnId: null, at: Date.now(),
      nativeRequestId: id, toolCallId: null, title: command, command, paths: [], rawInput: null, options: [],
    });
    const startDev = (id: string) => send(env, taskId, id, id, { focusSeatId: dev!.id });
    startDev('one');
    await waitFor(() => env.agy.sent.length === 1, 'member receives first message');
    const original = env.agy.sent[0]!.handle;
    const question = await env.orch.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'ask_user', { question: '先核对范围？' }) as { seq: BoardSeq };
    assert.equal(env.orch.getTaskSnapshot(taskId).pendingDecisionGates?.[0]?.seq, question.seq);
    env.agy.emitNorm(request(original, 'pending', 'git push'));
    assert.equal(env.orch.getTaskSnapshot(taskId).pendingApprovals.length, 1);
    await assert.rejects(env.orch.setSeatPermission(taskId, leadId, 'full_access'), /二次确认/);
    await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
    assert.deepEqual(env.agy.approvalAnswers, [{ id: 'pending', decision: { decision: 'allow', scope: 'once' } }]);
    assert.equal(env.store.getSeat(taskId, dev!.id)?.runtime, 'running');
    assert.equal(env.orch.getTaskSnapshot(taskId).pendingApprovals.length, 0);
    assert.deepEqual(env.orch.getTaskSnapshot(taskId).pendingDecisionGates, []);
    assert.equal((await leadCall('pending_decisions') as PendingDecisionGate[])[0]?.seq, question.seq);
    assert.equal(env.store.approvalsOfSeat(taskId, dev!.id).at(-1)?.decidedBy, 'policy');

    env.agy.finish(original);
    startDev('two');
    await waitFor(() => env.agy.sent.length === 2, 'member runs with inherited access');
    assert.equal(env.agy.opened.at(-1)?.opts.permission, 'full_access');
    assert.equal(env.store.getSeat(taskId, dev!.id)?.permission, 'ask');
    const reviewerHandle = (await env.orch.ensureSessionHandle(reviewer!)).handle;
    assert.equal(env.codex.opened.at(-1)?.opts.permission, 'read_only');
    env.codex.emitNorm(request(reviewerHandle, 'readonly'));
    env.agy.emitNorm(request(env.agy.sent[1]!.handle, 'hard-gate', 'git push'));
    assert.equal(env.codex.approvalAnswers.at(-1)?.decision.decision, 'deny');
    assert.equal(env.agy.approvalAnswers.at(-1)?.decision.decision, 'allow');
    assert.equal(env.orch.getTaskSnapshot(taskId).pendingApprovals.length, 0);

    await env.orch.setSeatPermission(taskId, leadId, 'ask');
    assert.equal(env.orch.getTaskSnapshot(taskId).pendingDecisionGates?.[0]?.seq, question.seq);
    assert.equal(env.store.getSeat(taskId, dev!.id)?.currentSessionId, null);
    startDev('three');
    await waitFor(() => env.agy.sent.length === 3, 'member returns to its configured mode');
    assert.equal(env.agy.opened.at(-1)?.opts.permission, 'ask');
    env.agy.emitNorm(request(env.agy.sent[2]!.handle, 'back-to-ask'));
    assert.equal(env.orch.getTaskSnapshot(taskId).pendingApprovals[0]?.nativeRequestId, 'back-to-ask');
  } finally {
    await env.cleanup();
  }
});

test('lead can wait for a member quota reset and the member resumes without a user retry', async () => {
  const env = makeEnv();
  try {
    const { task } = await env.orch.createTask({ projectDir: null, lead: { backend: 'claude-code', modelId: 'm', effort: null }, permission: 'full_access' });
    const leadCall = (tool: string, args: Record<string, unknown> = {}) => env.orch.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, tool, args);
    const { seats: [dev] } = await leadCall('propose_staffing', { rows: [rows[0]] }) as { seats: Seat[] };
    send(env, task.id, '运行检查', 'quota-work', { focusSeatId: dev!.id });
    await waitFor(() => env.agy.sent.length === 1, 'member receives work');
    const now = Date.now();
    env.store.insertQuota({ backend: 'antigravity', group: null, plan: null, fetchedAt: now, provenance: 'reported', windows: [
      { name: 'five_hour', windowMinutes: 300, usedFraction: 1, resetsAt: now + 100, status: 'exhausted' },
    ] });
    env.agy.finish(env.agy.sent[0]!.handle, 'quota_exhausted');
    const [gate] = await leadCall('pending_decisions') as PendingDecisionGate[];
    assert.equal(gate?.kind, 'quota_blocked');
    assert.deepEqual(env.orch.getTaskSnapshot(task.id).pendingDecisionGates, []);
    await leadCall('resolve_decision', { gateSeq: gate!.seq, decision: 'wait' });
    await waitFor(() => env.agy.sent.length === 2, 'retry after quota reset');
    assert.match(env.agy.sent[1]!.input.text, /运行检查/);
    assert.deepEqual(env.store.scheduledQuotaWaits(task.id), []);
  } finally {
    await env.cleanup();
  }
});

test('startup hands a member’s previously user-owned questions to the lead but keeps the lead’s own question with the user', async () => {
  const env = makeEnv();
  try {
    const { taskId, leadId } = await newTask(env, 'claude-code');
    const caller = { taskId, seatId: leadId, role: 'lead' as const };
    const proposal = await env.orch.handleMcpTool(caller, 'propose_staffing', { rows: [rows[0]] }) as { proposalSeq: BoardSeq };
    const { seats: [dev] } = await env.orch.decideStaffing({ taskId, proposalSeq: proposal.proposalSeq, decision: 'approve' });
    const memberQ = await env.orch.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'ask_user', { question: '旧版本留下的问题' }) as { seq: BoardSeq };
    const leadQ = await env.orch.handleMcpTool(caller, 'ask_user', { question: '主控问用户的问题' }) as { seq: BoardSeq };
    env.store.updateSeat(taskId, leadId, { permission: 'full_access' });
    await env.orch.reconcileOnStartup();
    assert.deepEqual(env.orch.getTaskSnapshot(taskId).pendingDecisionGates?.map((g) => g.seq), [leadQ.seq]);
    assert.equal((env.store.getEvent(taskId, leadQ.seq)?.payload as { decisionOwner?: string }).decisionOwner, undefined);
    const gates = await env.orch.handleMcpTool(caller, 'pending_decisions', {}) as PendingDecisionGate[];
    assert.deepEqual(gates.map((g) => g.seq), [memberQ.seq]);
    const leadInputs = () => [...env.claude.sent, ...env.claude.steered].map((s) => s.input.text);
    await waitFor(() => leadInputs().some((text) => /resolve_decision/.test(text)), 'lead receives recovered decision');
    assert.ok(!leadInputs().some((text) => text.includes(`gateSeq=${leadQ.seq}`)), 'lead question is not delegated back to the lead');
  } finally {
    await env.cleanup();
  }
});

test('full-access lead can staff, answer a member and arbitrate review without user decision cards', async () => {
  const env = makeEnv({ pingpongLimit: 1 });
  try {
    const { task } = await env.orch.createTask({ projectDir: null, lead: { backend: 'claude-code', modelId: 'm', effort: null }, permission: 'full_access' });
    const taskId = task.id, lead = task.leadSeatId;
    const call = (seatId: SeatId, tool: string, args: Record<string, unknown> = {}) => env.orch.handleMcpTool({ taskId, seatId, role: seatId === lead ? 'lead' : 'member' }, tool, args);
    const { seats: [dev, reviewer] } = await call(lead, 'propose_staffing', { rows }) as { seats: Seat[] };
    assert.equal(dev?.lifecycle, 'active');
    assert.equal(reviewer?.lifecycle, 'active');
    // 完全放行下主控自己的提问面向用户（多题 + 推荐项），不再返回 decide_as_lead，也不会被 syncDecisionOwnership 误抢。
    const leadAsk = await call(lead, 'ask_user', {
      questions: [
        { question: '侧重点？', options: ['(Recommended) 稳定', '速度'], recommendedIndex: 0 },
        { question: '要哪些交付？', options: ['文档', '代码'], multiSelect: true },
      ],
    }) as { seq: BoardSeq; status: string; autoResolveAt: number };
    assert.equal(leadAsk.status, 'pending');
    assert.ok(leadAsk.autoResolveAt > Date.now());
    const leadGate = env.store.getEvent(taskId, leadAsk.seq)!;
    assert.equal((leadGate.payload as { decisionOwner?: string }).decisionOwner, undefined);
    assert.equal((leadGate.payload as { questions: unknown[] }).questions.length, 2);
    assert.deepEqual(env.orch.getTaskSnapshot(taskId).pendingDecisionGates?.map((g) => g.seq), [leadAsk.seq]);
    await env.orch.setSeatPermission(taskId, lead, 'ask');
    assert.equal((env.store.getEvent(taskId, leadAsk.seq)?.payload as { autoResolveAt: number | null }).autoResolveAt, null, 'leaving full access clears the countdown');
    await env.orch.setSeatPermission(taskId, lead, 'full_access', true);
    assert.equal((env.store.getEvent(taskId, leadAsk.seq)?.payload as { decisionOwner?: string }).decisionOwner, undefined, 'sync keeps the lead question user-owned');
    env.orch.answerAskUser({ taskId, gateSeq: leadAsk.seq, answers: [{ questionIndex: 0, selectedOptions: ['速度'] }, { questionIndex: 1, selectedOptions: [], skipped: true }] });
    const question = await call(dev!.id, 'ask_user', { question: '选哪个？', options: ['一', '二'] }) as { seq: BoardSeq };
    assert.deepEqual(env.orch.getTaskSnapshot(taskId).pendingDecisionGates, []);
    assert.deepEqual(env.store.getEvent(taskId, question.seq)?.to, [lead]);
    await assert.rejects(call(dev!.id, 'resolve_decision', { gateSeq: question.seq, decision: 'answer', selectedOption: '一' }), /只有/);
    const answer = await call(lead, 'resolve_decision', { gateSeq: question.seq, decision: 'answer', selectedOption: '二' }) as { receiptSeq: BoardSeq };
    assert.match(env.store.getEvent(taskId, answer.receiptSeq)?.body ?? '', /主控回答.*二/);

    const { assignment } = await call(lead, 'assign', { seatHandle: '开发', checkers: ['审查'], brief: '交付 A' }) as { assignment: { id: string } };
    for (const round of [1, 2]) {
      const { deliverySha } = await call(dev!.id, 'submit_for_review', { assignmentId: assignment.id, summary: '交付' }) as { deliverySha: string };
      await call(reviewer!.id, 'review_verdict', {
        assignmentId: assignment.id, round, reviewedSha: deliverySha, verdict: 'changes_requested',
        blockers: [{ file: 'a.ts', line: 1, repro: 'test', why: 'broken' }],
      });
    }
    const [gate] = await call(lead, 'pending_decisions') as PendingDecisionGate[];
    assert.equal(gate?.kind, 'review_escalation');
    assert.deepEqual(env.orch.getTaskSnapshot(taskId).pendingDecisionGates, []);
    await assert.rejects(call(lead, 'resolve_decision', { gateSeq: gate!.seq, decision: 'waive' }), /写明.*理由/);
    const ruling = await call(lead, 'resolve_decision', { gateSeq: gate!.seq, decision: 'waive', rationale: '该分支功能由外部测试覆盖' }) as { receiptSeq: BoardSeq };
    assert.match(env.store.getEvent(taskId, ruling.receiptSeq)?.body ?? '', /主控裁决.*理由：该分支功能由外部测试覆盖/);
    assert.deepEqual(await call(lead, 'accept_and_merge', { assignmentId: assignment.id }), { status: 'accepted_no_worktree' });

    await call(dev!.id, 'board_post', { to: ['主控'], text: '补充进展' });
    assert.equal(env.store.getTask(taskId)?.status, 'paused');
    await call(lead, 'resume_collaboration');
    assert.equal(env.store.getTask(taskId)?.status, 'active');
  } finally {
    await env.cleanup();
  }
});
