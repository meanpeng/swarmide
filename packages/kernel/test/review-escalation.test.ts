import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BoardSeq, SeatId } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

test('review escalation: reopen & waive, idempotency, dismissed author guard, & parallel reviewers combined handoff', async () => {
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters: makeFakeAdapters() });
  try {
    const snap = await k.orchestrator.createTask({ title: 'Esc', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const taskId = snap.task.id, lead = snap.seats[0]!;
    const [dev, r1, r2] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '审一', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['开发'] },
      { handle: '审二', access: 'read', backend: 'claude-code', modelId: 'sonnet', checks: ['开发'] },
    ]);

    const asg = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', { seatHandle: '开发', brief: '交付 A', checkers: ['审一', '审二'] }) as { assignment: { id: string } };
    const blocker = [{ file: 'a.ts', line: 1, repro: 'test', why: 'broken' }];

    // Round 1: both reviewers report -> combined handoff to author
    const sub1 = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignment.id, summary: 'r1' }) as { deliverySha: string; reviewRound: number };
    const rv1a = await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignment.id, round: 1, reviewedSha: sub1.deliverySha, verdict: 'changes_requested', blockers: blocker }) as { state: string };
    assert.equal(rv1a.state, 'in_review'); // waiting for r2
    const rv1b = await k.orchestrator.handleMcpTool({ taskId, seatId: r2!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignment.id, round: 1, reviewedSha: sub1.deliverySha, verdict: 'approve' }) as { state: string };
    assert.equal(rv1b.state, 'changes_requested');

    // Round 2 with stopReview -> escalates immediately
    const sub2 = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignment.id, summary: 'r2' }) as { deliverySha: string; reviewRound: number };
    await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignment.id, round: 2, reviewedSha: sub2.deliverySha, verdict: 'changes_requested', blockers: blocker, stopReview: true });
    const gateSeq = k.store.pendingGates(taskId, ['review_escalation'])[0]!.seq;

    // Reopen gives fresh round budget; author can resubmit
    const reop = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq, decision: 'reopen' });
    assert.equal(reop.assignment.state, 'changes_requested');
    // Changing decision on already-resolved gate conflicts
    await assert.rejects(k.orchestrator.decideReviewEscalation({ taskId, gateSeq, decision: 'waive' }), /已裁决/);

    // Round 3 & 4 -> escalate again, then waive (idempotent)
    for (let r = 3; r <= 4; r++) {
      const s = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', { assignmentId: asg.assignment.id, summary: `r${r}` }) as { deliverySha: string };
      await k.orchestrator.handleMcpTool({ taskId, seatId: r1!.id, role: 'member' }, 'review_verdict', { assignmentId: asg.assignment.id, round: r, reviewedSha: s.deliverySha, verdict: 'changes_requested', blockers: blocker, stopReview: true });
    }
    const gate2 = k.store.pendingGates(taskId, ['review_escalation'])[0]!.seq as BoardSeq;
    const w1 = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq: gate2, decision: 'waive' });
    const w2 = await k.orchestrator.decideReviewEscalation({ taskId, gateSeq: gate2, decision: 'waive' });
    assert.equal(w1.assignment.state, 'accepted');
    assert.equal(w1.receiptSeq, w2.receiptSeq);
  } finally { await k.close(); }
});

test('review verdict demotes blockers lacking each evidence field before deciding the round', async () => {
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters: makeFakeAdapters() });
  try {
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
    const { assignment } = await call(lead!.id, 'assign', {
      seatHandle: '开发', brief: '交付', checkers: ['审查'],
    }) as { assignment: { id: string } };
    const { deliverySha, reviewRound } = await call(author!.id, 'submit_for_review', {
      assignmentId: assignment.id, summary: '交付摘要',
    }) as { deliverySha: string; reviewRound: number };
    const evidence = { file: 'a.ts', line: 1, repro: 'npm test', why: '回归' };
    const fields = ['file', 'line', 'repro', 'why'] as const;
    const blockers = fields.map((field) => {
      const incomplete: Partial<typeof evidence> = { ...evidence };
      delete incomplete[field];
      return incomplete;
    });
    const result = await call(reviewer!.id, 'review_verdict', {
      assignmentId: assignment.id, round: reviewRound, reviewedSha: deliverySha,
      verdict: 'changes_requested', blockers,
    }) as { state: string; validBlockers: number; demotedBlockers: number };
    assert.equal(result.state, 'accepted');
    assert.equal(result.validBlockers, 0);
    assert.equal(result.demotedBlockers, fields.length);
    const verdict = k.store.page(task.id, undefined, 100).find((event) => event.kind === 'review_verdict');
    const { suggestions } = verdict?.payload as { suggestions: string[] };
    assert.equal(suggestions.length, fields.length);
    fields.forEach((field, index) => assert.match(suggestions[index]!, new RegExp(`缺 ${field}\\]`)));
  } finally {
    await k.close();
  }
});
