import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AssignmentId, BoardSeq, SeatId, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { KernelError } from '../src/errors';
import { board, hireSeats, makeEnv, newTask } from './helpers/flow';
import { memoryKernel } from './helpers/kernel';

test('review escalation: reopen & waive, idempotency, dismissed author guard, & parallel reviewers combined handoff', async (t) => {
  const k = await memoryKernel(t);
  const snap = await k.orchestrator.createTask({ title: 'Esc', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
  const taskId = snap.task.id, lead = snap.seats[0]!;
  const [dev, r1, r2] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审一', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['开发'] },
    { handle: '审二', access: 'read', backend: 'claude-code', modelId: 'sonnet', checks: ['开发'] },
  ]);

  const asg = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', { title: '测试派活', seatHandle: '开发', brief: '交付 A', checkers: ['审一', '审二'] }) as { assignmentId: string };
  const blocker = [{ file: 'a.ts', line: 1, repro: 'test', why: 'broken' }];

  // Round 1: both reviewers report -> combined handoff to author
  const sub1 = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignmentId, summary: 'r1' }) as { deliverySha: string; reviewRound: number };
  const rv1a = await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignmentId, round: 1, reviewedSha: sub1.deliverySha, verdict: 'changes_requested', blockers: blocker }) as { state: string };
  assert.equal(rv1a.state, 'in_review'); // waiting for r2
  assert.deepEqual((await k.rpc.call('task/metrics', { taskId })).firstReviewByPanel, [
    { reviewers: [{ backend: 'antigravity', modelId: 'gemini-3', effort: null }], missingVerdicts: 1, passed: 0, total: 1 },
  ]);
  const rv1b = await k.orchestrator.handleMcpTool({ taskId, seatId: r2!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignmentId, round: 1, reviewedSha: sub1.deliverySha, verdict: 'approve' }) as { state: string };
  assert.equal(rv1b.state, 'changes_requested');
  assert.deepEqual((await k.rpc.call('task/metrics', { taskId })).firstReviewByPanel, [
    { reviewers: [
      { backend: 'antigravity', modelId: 'gemini-3', effort: null },
      { backend: 'claude-code', modelId: 'sonnet', effort: null },
    ], missingVerdicts: 0, passed: 0, total: 1 },
  ]);

  // Round 2 with stopReview -> escalates immediately
  const sub2 = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignmentId, summary: 'r2' }) as { deliverySha: string; reviewRound: number };
  await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignmentId, round: 2, reviewedSha: sub2.deliverySha, verdict: 'changes_requested', blockers: blocker, stopReview: true });
  const gateSeq = k.store.gates.pendingGates(taskId, ['review_escalation'])[0]!.seq;

  // Reopen gives fresh round budget; author can resubmit
  const reop = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq, decision: 'reopen' });
  assert.equal(reop.assignment.state, 'changes_requested');
  // Changing decision on already-resolved gate conflicts
  await assert.rejects(k.orchestrator.decideReviewEscalation({ taskId, gateSeq, decision: 'waive' }), /已裁决/);

  // Round 3 & 4 -> escalate again, then waive (idempotent)
  for (let r = 3; r <= 4; r++) {
    const s = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignmentId, summary: `r${r}` }) as { deliverySha: string };
    await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignmentId, round: r, reviewedSha: s.deliverySha, verdict: 'changes_requested', blockers: blocker, stopReview: true });
  }
  const gate2 = k.store.gates.pendingGates(taskId, ['review_escalation'])[0]!.seq as BoardSeq;
  const w1 = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq: gate2, decision: 'waive' });
  const w2 = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq: gate2, decision: 'waive' });
  assert.equal(w1.assignment.state, 'accepted');
  assert.equal(w1.receiptSeq, w2.receiptSeq);
});

test('review verdict demotes blockers lacking each evidence field before deciding the round', async (t) => {
  const k = await memoryKernel(t);
  const { task, seats: [lead] } = await k.orchestrator.createTask({
    title: '审查证据', projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
  });
  const [author, reviewer] = await hireSeats(k.orchestrator, task.id, lead!.id, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'claude-code', modelId: 'sonnet', checks: ['开发'] },
  ]);
  const call = (seatId: SeatId, tool: string, args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId: task.id, seatId, role: seatId === lead!.id ? 'lead' : 'member' }, tool, args);
  const { assignmentId } = await call(lead!.id, 'assign', { title: '测试派活',
    seatHandle: '开发', brief: '交付', checkers: ['审查'],
  }) as { assignmentId: string };
  const { deliverySha, reviewRound } = await call(author!.id, 'submit_for_review', {
    assignmentId, summary: '交付摘要',
  }) as { deliverySha: string; reviewRound: number };
  const evidence = { file: 'a.ts', line: 1, repro: 'npm test', why: '回归' };
  const fields = ['file', 'line', 'repro', 'why'] as const;
  const blockers = fields.map((field) => {
    const incomplete: Partial<typeof evidence> = { ...evidence };
    delete incomplete[field];
    return incomplete;
  });
  const result = await call(reviewer!.id, 'review_verdict', {
    assignmentId, round: reviewRound, reviewedSha: deliverySha,
    verdict: 'changes_requested', blockers,
  }) as { state: string; validBlockers: number; demotedBlockers: number };
  assert.equal(result.state, 'accepted');
  assert.equal(result.validBlockers, 0);
  assert.equal(result.demotedBlockers, fields.length);
  const verdict = k.store.board.page(task.id, undefined, 100).find((event) => event.kind === 'review_verdict');
  const { suggestions } = verdict?.payload as { suggestions: string[] };
  assert.equal(suggestions.length, fields.length);
  fields.forEach((field, index) => assert.match(suggestions[index]!, new RegExp(`缺 ${field}\\]`)));
});

function makeRow(handle: string, access: 'read' | 'write' = 'read', checks: string[] = []): StaffingRow {
  return {
    handle,
    charter: { ...emptyCharter(), responsibility: handle },
    model: { backend: 'codex', modelId: 'm', effort: null },
    permission: access === 'write' ? 'auto_edit' : 'read_only',
    access,
    checks,
    candidateId: null,
  };
}

test('arbitrate_review demotes premise-violating blockers, accepts delivery, and auto-resolves pending review_escalation', async () => {
  const env = makeEnv();
  try {
    const { taskId, leadId } = await newTask(env, 'antigravity');
    const prop = env.orch.proposeStaffing(taskId, leadId, 'hire', [makeRow('内核开发'), makeRow('内核审查')]);
    const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const author = seats.find((s) => s.handle === '内核开发')!;
    const checker = seats.find((s) => s.handle === '内核审查')!;
    const mcp = (seatId: SeatId, role: 'lead' | 'member', tool: string, args: Record<string, unknown>) =>
      env.orch.handleMcpTool({ taskId, seatId, role }, tool, args) as Promise<Record<string, unknown>>;

    const asg = (await mcp(leadId, 'lead', 'assign', { title: '测试派活',
      seatHandle: '内核开发',
      brief: '实现经验库单进程单连接服务',
      checkers: ['内核审查'],
    })) as { assignmentId: AssignmentId };
    const assignmentId = asg.assignmentId;

    // 2 rounds of false blockers -> triggers escalated + review_escalation card
    const falseBlockers = [
      { file: 'src/service.ts', line: 10, repro: '打开双连接并发写入', why: '跨连接并发竞争' },
      { file: 'src/service.ts', line: 42, repro: '传入 CRLF 换行', why: '未统一 CRLF/LF' },
    ];
    for (const round of [1, 2]) {
      await mcp(author.id, 'member', 'submit_for_review', { summary: `第 ${round} 轮`, checker: '内核审查' });
      await mcp(checker.id, 'member', 'review_verdict', {
        assignmentId,
        round,
        reviewedSha: 'no-git-commit',
        verdict: 'changes_requested',
        blockers: falseBlockers,
      });
    }
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)!.state, 'escalated');
    const gateBefore = board(env, taskId).find((e) => (e.payload as { type?: string } | null)?.type === 'review_escalation')!;
    assert.equal((gateBefore.payload as { status: string }).status, 'pending');

    // Short rationale is rejected
    await assert.rejects(
      mcp(leadId, 'lead', 'arbitrate_review', { assignmentId, round: 2, demoteIndices: [0], rationale: '太短' }),
      (err: unknown) => err instanceof KernelError && err.code === 'bad_request',
    );

    // Partial demotion: demote index 0 -> 1 blocker remains
    const partial = await mcp(leadId, 'lead', 'arbitrate_review', {
      assignmentId,
      round: 2,
      demoteIndices: [0],
      rationale: '内核明确是单进程单连接单写者架构，双连接并发假设脱离架构前提',
    });
    assert.equal(partial.demotedCount, 1);
    assert.equal(partial.remainingBlockers, 1);
    assert.equal(partial.state, 'escalated');

    // Demote remaining blocker -> delivery becomes accepted and pending escalation gate auto-resolves!
    const finalRes = await mcp(leadId, 'lead', 'arbitrate_review', {
      assignmentId,
      round: 2,
      demoteAll: true,
      rationale: 'CRLF 换行归一化属于非阻断建议项，不影响主功能与验收标准',
    });
    assert.equal(finalRes.demotedCount, 1);
    assert.equal(finalRes.remainingBlockers, 0);
    assert.equal(finalRes.state, 'accepted');
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)!.state, 'accepted');
    const view = env.orch.getTaskSnapshot(taskId).assignments!.find((a) => a.id === assignmentId)!;
    const latest = view.rounds.at(-1)!;
    assert.deepEqual([latest.verdict, latest.blockers, latest.suggestions], ['approve', 0, 2]);
    assert.equal(view.totalBlockers, 2);

    const gateAfter = env.store.board.getEvent(taskId, gateBefore.seq)!;
    assert.equal((gateAfter.payload as { status: string }).status, 'resolved');

    // Audited suggestions recorded on the verdict
    const verdicts = env.store.workflow.verdicts(taskId, assignmentId, 2);
    assert.equal(verdicts[0]!.verdict, 'approve');
    assert.equal(verdicts[0]!.blockers.length, 0);
    assert.ok(verdicts[0]!.suggestions.some((s) => s.includes('[主控仲裁降级]')));

    // Lead can now accept_and_merge cleanly!
    const merged = await mcp(leadId, 'lead', 'accept_and_merge', { assignmentId });
    assert.equal(merged.status, 'accepted_no_worktree');
  } finally {
    env.cleanup();
  }
});
