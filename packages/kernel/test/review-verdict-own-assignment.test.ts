import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssignmentId } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

test('review_verdict on a review-style task assigned to the reviewer itself points to report_done', async (t) => {
  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  t.after(async () => {
    await k.close();
  });
  const { task } = await k.orchestrator.createTask({
    title: '审查结论收口',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const lead = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [reviewer] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '审查', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const { assignmentId } = (await k.orchestrator.handleMcpTool(lead, 'assign', {
    seatHandle: '审查',
    title: '审查改动',
    brief: '只读审查并给结论',
  })) as { assignmentId: AssignmentId };
  const me = { taskId: task.id, seatId: reviewer!.id, role: 'member' as const };
  await assert.rejects(
    k.orchestrator.handleMcpTool(me, 'review_verdict', { assignmentId, round: 1, reviewedSha: 'abc', verdict: 'approve' }),
    /普通派工单[\s\S]*report_done/,
  );
  await k.orchestrator.handleMcpTool(me, 'report_done', { assignmentId, summary: '复审通过' });
  assert.equal(k.store.workflow.getAssignment(task.id, assignmentId)?.state, 'accepted');
});

test('an author calling review_verdict on its own working assignment with reviewers is pointed at submit_for_review', async (t) => {
  const adapters = makeFakeAdapters();
  adapters.codex.autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  t.after(async () => {
    await k.close();
  });
  const { task } = await k.orchestrator.createTask({
    title: '作者误用审查结论',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const lead = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [author] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '作者', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
  ]);
  const { assignmentId } = (await k.orchestrator.handleMcpTool(lead, 'assign', {
    seatHandle: '作者',
    title: '写方案',
    brief: '写',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId: task.id, seatId: author!.id, role: 'member' }, 'review_verdict', {
      assignmentId,
      round: 1,
      reviewedSha: 'abc',
      verdict: 'approve',
    }),
    /submit_for_review/,
  );
});
