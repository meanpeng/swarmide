import { projectBoardFeed } from '../src/rpc/board-feed';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AssignmentId, BoardSeq, SeatId, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { KernelError } from '../src/errors';
import { blockerShortId } from '../src/orchestrator/blocker-targets';
import { hireSeats, makeEnv, makeFakeAdapters, newTask } from './helpers/flow';

/** The test plays the lead through tool calls; the fake lead's own turns are held so none ends while arbitrating (§4). */
function heldLead() {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  return adapters;
}
import { memoryKernel } from './helpers/kernel';

test('review escalation: reopen & waive, idempotency, dismissed author guard, & parallel reviewers combined handoff', async (t) => {
  const k = await memoryKernel(t, heldLead(), { orchestrator: { maxReviewRounds: 2 } });
  const snap = await k.orchestrator.createTask({
    title: 'Esc',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const taskId = snap.task.id,
    lead = snap.seats[0]!;
  const [dev, r1, r2] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审一', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['开发'] },
    { handle: '审二', access: 'read', backend: 'claude-code', modelId: 'sonnet', checks: ['开发'] },
  ]);

  const asg = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '开发',
    brief: '交付 A',
    checkers: ['审一', '审二'],
  })) as { assignmentId: string };
  const blocker = [{ file: 'a.ts', line: 1, repro: 'test', why: 'broken' }];

  // Round 1: both reviewers report -> combined handoff to author
  const sub1 = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asg.assignmentId,
    summary: 'r1',
  })) as { deliverySha: string; reviewRound: number };
  const rv1a = (await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', {
    assignmentId: asg.assignmentId,
    round: 1,
    reviewedSha: sub1.deliverySha,
    verdict: 'changes_requested',
    blockers: blocker,
  })) as { state: string };
  assert.equal(rv1a.state, 'in_review'); // waiting for r2
  assert.deepEqual((await k.rpc.call('task/metrics', { taskId })).firstReviewByPanel, [
    { reviewers: [{ backend: 'antigravity', modelId: 'gemini-3', effort: null }], missingVerdicts: 1, passed: 0, total: 1 },
  ]);
  const rv1b = (await k.orchestrator.handleMcpTool({ taskId, seatId: r2!.id, role: 'member' }, 'review_verdict', {
    assignmentId: asg.assignmentId,
    round: 1,
    reviewedSha: sub1.deliverySha,
    verdict: 'approve',
  })) as { state: string };
  assert.equal(rv1b.state, 'changes_requested');
  assert.deepEqual((await k.rpc.call('task/metrics', { taskId })).firstReviewByPanel, [
    {
      reviewers: [
        { backend: 'antigravity', modelId: 'gemini-3', effort: null },
        { backend: 'claude-code', modelId: 'sonnet', effort: null },
      ],
      missingVerdicts: 0,
      passed: 0,
      total: 1,
    },
  ]);

  // Round 2 (the last allowed) with stopReview -> the lead's arbitration, not a user card
  const leadCall = (tool: string, args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, tool, args);
  const sub2 = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asg.assignmentId,
    summary: 'r2',
  })) as { deliverySha: string; reviewRound: number };
  await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', {
    assignmentId: asg.assignmentId,
    round: 2,
    reviewedSha: sub2.deliverySha,
    verdict: 'changes_requested',
    blockers: blocker,
    stopReview: true,
  });
  assert.equal(k.store.workflow.getAssignment(taskId, asg.assignmentId as AssignmentId)?.state, 'arbitrating');
  assert.deepEqual(k.store.gates.pendingGates(taskId, ['review_escalation']), [], "arbitration is the lead's, not a user card");
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: asg.assignmentId,
      summary: 'early',
    }),
    /arbitrating.*不可提交审查/,
  );

  // The lead escalates -> the user reopens: one more round for the author
  await leadCall('arbitrate', { assignmentId: asg.assignmentId, decision: 'escalate', rationale: '需要用户确认验收口径' });
  const gateSeq = k.store.gates.pendingGates(taskId, ['review_escalation'])[0]!.seq;
  const reop = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq, decision: 'reopen' });
  assert.equal(reop.assignment.state, 'changes_requested');
  await assert.rejects(k.orchestrator.decideReviewEscalation({ taskId, gateSeq, decision: 'waive' }), /已处理/);

  // Round 3 -> arbitrating again -> escalate -> waive (idempotent) -> accepted
  const s3 = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asg.assignmentId,
    summary: 'r3',
  })) as { deliverySha: string };
  await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', {
    assignmentId: asg.assignmentId,
    round: 3,
    reviewedSha: s3.deliverySha,
    verdict: 'changes_requested',
    blockers: blocker,
    stopReview: true,
  });
  assert.equal(
    k.store.workflow.getAssignment(taskId, asg.assignmentId as AssignmentId)?.state,
    'arbitrating',
    'a reopen adds exactly one round',
  );
  await leadCall('arbitrate', { assignmentId: asg.assignmentId, decision: 'escalate', rationale: '仍需用户拍板' });
  const gate2 = k.store.gates.pendingGates(taskId, ['review_escalation'])[0]!.seq as BoardSeq;
  const w1 = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq: gate2, decision: 'waive' });
  const w2 = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq: gate2, decision: 'waive' });
  assert.equal(w1.assignment.state, 'accepted');
  assert.equal(w1.receiptSeq, w2.receiptSeq);
  assert.equal(k.store.workflow.hasReviewWaiver(k.store.workflow.getAssignment(taskId, asg.assignmentId as AssignmentId)!), true);
});

test('the user can cancel an assignment that waits on them; a dismissed author makes the card stale', async (t) => {
  const k = await memoryKernel(t, heldLead(), { orchestrator: { maxReviewRounds: 1 } });
  const snap = await k.orchestrator.createTask({
    title: 'Esc2',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const taskId = snap.task.id,
    lead = snap.seats[0]!;
  const [dev, rev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
  ]);
  const call = (seatId: SeatId, role: 'lead' | 'member', tool: string, args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId, seatId, role }, tool, args);
  const toUser = async () => {
    const { assignmentId } = (await call(lead.id, 'lead', 'assign', {
      title: '派活',
      seatHandle: '开发',
      brief: '交付',
      checkers: ['审查'],
    })) as { assignmentId: AssignmentId };
    const s = (await call(dev!.id, 'member', 'submit_for_review', { assignmentId, summary: 'r1' })) as { deliverySha: string };
    await call(rev!.id, 'member', 'review_verdict', {
      assignmentId,
      round: 1,
      reviewedSha: s.deliverySha,
      verdict: 'changes_requested',
      blockers: [{ file: 'a.ts', line: 1, repro: 'x', why: 'y' }],
    });
    await call(lead.id, 'lead', 'arbitrate', { assignmentId, decision: 'escalate', rationale: '交给用户' });
    return { assignmentId, gateSeq: k.store.gates.pendingGates(taskId, ['review_escalation']).at(-1)!.seq };
  };
  const first = await toUser();
  const cancelled = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq: first.gateSeq, decision: 'cancel' });
  assert.equal(cancelled.assignment.state, 'cancelled');

  const second = await toUser();
  await k.orchestrator.dismissSeat(taskId, dev!.id, true);
  assert.equal(k.store.workflow.getAssignment(taskId, second.assignmentId)?.state, 'cancelled');
  assert.equal(
    (k.store.board.getEvent(taskId, second.gateSeq)!.payload as { status: string }).status,
    'resolved',
    'the card closes with the assignment',
  );
  await assert.rejects(k.orchestrator.decideReviewEscalation({ taskId, gateSeq: second.gateSeq, decision: 'reopen' }), /已处理/);
});

test('review verdict demotes blockers lacking each evidence field before deciding the round', async (t) => {
  const k = await memoryKernel(t);
  const {
    task,
    seats: [lead],
  } = await k.orchestrator.createTask({
    title: '审查证据',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const [author, reviewer] = await hireSeats(k.orchestrator, task.id, lead!.id, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'claude-code', modelId: 'sonnet', checks: ['开发'] },
  ]);
  const call = (seatId: SeatId, tool: string, args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId: task.id, seatId, role: seatId === lead!.id ? 'lead' : 'member' }, tool, args);
  const { assignmentId } = (await call(lead!.id, 'assign', {
    title: '测试派活',
    seatHandle: '开发',
    brief: '交付',
    checkers: ['审查'],
  })) as { assignmentId: string };
  const { deliverySha, reviewRound } = (await call(author!.id, 'submit_for_review', {
    assignmentId,
    summary: '交付摘要',
  })) as { deliverySha: string; reviewRound: number };
  const evidence = { file: 'a.ts', line: 1, repro: 'npm test', why: '回归' };
  const fields = ['file', 'line', 'repro', 'why'] as const;
  const blockers = fields.map((field) => {
    const incomplete: Partial<typeof evidence> = { ...evidence };
    delete incomplete[field];
    return incomplete;
  });
  const reject = { assignmentId, round: reviewRound, reviewedSha: deliverySha, verdict: 'changes_requested' };
  await assert.rejects(
    call(reviewer!.id, 'review_verdict', { ...reject, findings: [{ blocking: true, summary: 'draft' }], summary: 'reject' }),
    /未识别的参数：findings.*blockers/,
  );
  for (const invalid of [[], blockers]) {
    await assert.rejects(call(reviewer!.id, 'review_verdict', { ...reject, blockers: invalid }), /blockers.*file.*line.*repro.*why/);
  }
  assert.equal(
    k.store.board.page(task.id, undefined, 100).some((e) => e.kind === 'review_verdict'),
    false,
  );
  const result = (await call(reviewer!.id, 'review_verdict', {
    ...reject,
    blockers: [...blockers, evidence],
  })) as { state: string; validBlockers: number; demotedBlockers: number };
  assert.equal(result.state, 'changes_requested');
  assert.equal(result.validBlockers, 1);
  assert.equal(result.demotedBlockers, fields.length);
  const row = k.store.board.feedPage(task.id, undefined, 100).find((e) => e.kind === 'review_verdict');
  assert.ok(row?.kind === 'review_verdict');
  assert.equal(row.payload.autoDemotedCount, fields.length);
  const stripped = { ...row, payload: { ...row.payload, autoDemotedCount: undefined } };
  const [historical, unrelated] = projectBoardFeed(k.store, task.id, [
    stripped,
    { ...stripped, payload: { ...stripped.payload, round: 2 } },
  ]);
  assert.ok(historical?.kind === 'review_verdict' && unrelated?.kind === 'review_verdict');
  assert.equal(historical.payload.autoDemotedCount, fields.length);
  assert.equal(unrelated.payload.autoDemotedCount, undefined);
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
    access,
    checks,
  };
}

test('arbitrate demote: partial demotion keeps arbitrating, demoting the rest accepts and the lead can merge', async () => {
  const env = makeEnv({ maxReviewRounds: 2 });
  try {
    const { taskId, leadId } = await newTask(env, 'antigravity');
    const prop = env.orch.proposeStaffing(taskId, leadId, 'hire', [makeRow('内核开发'), makeRow('内核审查')]);
    const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const author = seats.find((s) => s.handle === '内核开发')!;
    const checker = seats.find((s) => s.handle === '内核审查')!;
    const mcp = (seatId: SeatId, role: 'lead' | 'member', tool: string, args: Record<string, unknown>) =>
      env.orch.handleMcpTool({ taskId, seatId, role }, tool, args) as Promise<Record<string, unknown>>;
    const { assignmentId } = (await mcp(leadId, 'lead', 'assign', {
      title: '测试派活',
      seatHandle: '内核开发',
      brief: '实现经验库单进程单连接服务',
      checkers: ['内核审查'],
    })) as { assignmentId: AssignmentId };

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
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)!.state, 'arbitrating');
    assert.deepEqual(env.store.gates.pendingGates(taskId, ['review_escalation']), []);
    const pending = env.store.execution.kernelEventsOfType(taskId, 'arbitration_pending').at(-1)!;
    assert.equal(pending.payload.cause, 'round_limit');

    await assert.rejects(
      mcp(leadId, 'lead', 'arbitrate', {
        assignmentId,
        decision: 'demote',
        demoteIds: [blockerShortId(falseBlockers[0]!)],
        rationale: '短',
      }),
      (err: unknown) => err instanceof KernelError && err.code === 'bad_request',
    );
    const partial = await mcp(leadId, 'lead', 'arbitrate', {
      assignmentId,
      decision: 'demote',
      demoteIds: [blockerShortId(falseBlockers[0]!)],
      rationale: '内核明确是单进程单连接单写者架构，双连接并发假设脱离架构前提',
    });
    assert.deepEqual([partial.demotedCount, partial.remainingBlockers, partial.state], [1, 1, 'arbitrating']);
    const finalRes = await mcp(leadId, 'lead', 'arbitrate', {
      assignmentId,
      decision: 'demote',
      demoteAll: true,
      rationale: 'CRLF 换行归一化属于非阻断建议项',
    });
    assert.deepEqual([finalRes.demotedCount, finalRes.remainingBlockers, finalRes.state], [1, 0, 'accepted']);
    const view = env.orch.getTaskSnapshot(taskId).assignments!.find((a) => a.id === assignmentId)!;
    const latest = view.rounds.at(-1)!;
    assert.deepEqual([latest.verdict, latest.blockers, latest.suggestions], ['approve', 0, 2]);
    const verdicts = env.store.workflow.verdicts(taskId, assignmentId, 2);
    assert.ok(verdicts[0]!.suggestions.some((s) => s.includes('[主控仲裁降级]')));
    const decisions = env.store.execution
      .kernelEventsOfType(taskId, 'arbitration_decision')
      .map((e) => [e.payload.decision, e.payload.nextState]);
    assert.deepEqual(decisions, [
      ['demote', 'arbitrating'],
      ['demote', 'accepted'],
    ]);
    const merged = await mcp(leadId, 'lead', 'accept_and_merge', { assignmentId });
    assert.equal(merged.status, 'accepted_no_worktree');
  } finally {
    env.cleanup();
  }
});
