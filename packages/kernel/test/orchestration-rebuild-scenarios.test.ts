/**
 * Scenario replays for the orchestration rebuild (docs/ORCHESTRATION_REBUILD.md §11).
 *
 * Full Git delivery and candidate changes (§11-1/6) are covered in delivery-verification.test.ts.
 * §11-8 quota → gates in session tests;
 * §11-9 merge crash recovery → merge-crash-recovery.test.ts; §11-14 Codex credential reads → replay-codex.test.ts
 * (config) plus the live sandbox probe recorded in the spec.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssignmentId, ReviewBlocker } from '@swarmide/shared';
import { waitFor } from './helpers/adapters';
import { initExperienceRepo } from './helpers/experience';
import { createScenario } from './helpers/scenario-dsl';

const BLOCKER: ReviewBlocker = { file: 'a.ts', line: 1, repro: 'npm test', why: '回归' } as ReviewBlocker;

async function setup(
  t: test.TestContext,
  options: Parameters<typeof createScenario>[1] & { holdLead?: boolean; projectDir?: string } = {},
) {
  const scenario = createScenario(t, options);
  // Tests that play the lead through direct tool calls hold the fake lead's own turns: a fake turn that ends without
  // arbitrating counts as an overdue lead turn (§4) and would race the test.
  if (options.holdLead) scenario.adapters['claude-code'].autoFinish = false;
  const task = await (
    await scenario.createTask({ permission: 'auto_edit', projectDir: options.projectDir ?? null })
  ).hire(
    { handle: '作者', backend: 'codex', modelId: 'm', access: 'write' },
    { handle: '审查', backend: 'claude-code', modelId: 'm', access: 'read' },
    { handle: '备选', backend: 'antigravity', modelId: 'm', access: 'write' },
  );
  // Widened to string: the spec adds states (verifying, arbitrating, needs_user) the current type lacks.
  const state = (id: string): string | undefined => scenario.env.store.workflow.getAssignment(task.task.id, id as AssignmentId)?.state;
  const lead = (tool: string, args: Record<string, unknown>) =>
    scenario.env.orch.handleMcpTool({ taskId: task.task.id, seatId: task.task.leadSeatId, role: 'lead' }, tool, args);
  /** Submit and request changes `rounds` times; returns the assignment id. */
  async function rejectRounds(rounds: number) {
    const asg = await task.assign('作者', '交付 A', ['审查']);
    for (let r = 0; r < rounds; r++) {
      const delivery = await asg.submit(`第 ${r + 1} 轮`);
      await delivery.verdict('审查', 'changes_requested', { blockers: [BLOCKER] });
    }
    return asg.assignmentId;
  }
  return { scenario, task, state, lead, rejectRounds };
}

// §11-1
test('scenario 1: assign → submit → review approve → accepted', async (t) => {
  const { task, state } = await setup(t);
  const asg = await task.assign('作者', '交付 A', ['审查']);
  assert.ok((await task.expectTurn('作者')).input.text.includes(asg.assignmentId), 'the author is woken with the assignment');
  const delivery = await asg.submit('完成');
  assert.equal(state(asg.assignmentId), 'in_review');
  assert.equal(delivery.reviewRound, 1);
  const request = await task.expectEvent('review_request');
  assert.deepEqual(request.to, [task.seat('审查').id], 'the review request goes to the checker only');
  assert.ok((await task.expectTurn('审查')).input.text.includes(asg.assignmentId), 'the checker is woken with the assignment');
  const verdict = await delivery.verdict('审查', 'approve');
  assert.equal(verdict.state, 'accepted');
  const event = await task.expectEvent('review_verdict');
  assert.equal(event.from.kind === 'seat' && event.from.seatId, task.seat('审查').id);
});

// §11-2
test('scenario 2: two rounds of changes, then approval in round 3', async (t) => {
  const { task, state } = await setup(t);
  const asg = await task.assign('作者', '交付 A', ['审查']);
  for (let r = 1; r <= 2; r++) {
    const d = await asg.submit(`第 ${r} 轮`);
    await d.verdict('审查', 'changes_requested', { blockers: [BLOCKER] });
    assert.equal(state(asg.assignmentId), 'changes_requested', `round ${r} stays with the author`);
  }
  const d3 = await asg.submit('第 3 轮');
  assert.equal((await d3.verdict('审查', 'approve')).state, 'accepted');
});

// §11-3
test('scenario 3a: changes in the last round move the assignment to arbitrating, owned by the lead', async (t) => {
  const { scenario, task, state, rejectRounds } = await setup(t);
  const id = await rejectRounds(3);
  assert.equal(state(id), 'arbitrating');
  assert.equal(scenario.env.store.gates.pendingGates(task.task.id, ['review_escalation']).length, 0, 'no user decision card');
});

test('scenario 3b: arbitrate accept waives remaining blockers with a rationale', async (t) => {
  const { state, lead, rejectRounds } = await setup(t, { holdLead: true });
  const id = await rejectRounds(3);
  await assert.rejects(lead('arbitrate', { assignmentId: id, decision: 'accept', rationale: '' }), /rationale|理由/);
  await lead('arbitrate', { assignmentId: id, decision: 'accept', rationale: '阻断项与验收标准无关' });
  assert.equal(state(id), 'accepted');
});

test('scenario 3c: arbitrate reopen returns to the author with exactly one extra round', async (t) => {
  const { task, state, lead, rejectRounds } = await setup(t, { holdLead: true });
  const id = await rejectRounds(3);
  await lead('arbitrate', { assignmentId: id, decision: 'reopen', rationale: '阻断项成立，再修一轮' });
  assert.equal(state(id), 'changes_requested');
  const d = (await task.call('作者', 'submit_for_review', { assignmentId: id, summary: '第 4 轮' })) as {
    reviewRound: number;
    deliverySha: string;
  };
  await task.call('审查', 'review_verdict', {
    assignmentId: id,
    round: d.reviewRound,
    reviewedSha: d.deliverySha,
    verdict: 'changes_requested',
    blockers: [BLOCKER],
  });
  assert.equal(state(id), 'arbitrating', 'the extra round is a single round');
});

test('scenario 3d: arbitrate reassign cancels the assignment and opens a new one for another seat', async (t) => {
  const { scenario, task, state, lead, rejectRounds } = await setup(t, { holdLead: true });
  const id = await rejectRounds(3);
  const res = (await lead('arbitrate', { assignmentId: id, decision: 'reassign', seatHandle: '备选', rationale: '换人重做' })) as {
    assignmentId: string;
  };
  assert.equal(state(id), 'cancelled');
  const next = scenario.env.store.workflow.getAssignment(task.task.id, res.assignmentId as AssignmentId);
  assert.equal(next?.seatId, task.seat('备选').id);
  assert.equal(next?.state, 'working');
});

// §11-4
test('scenario 4: after two reopens, arbitration can no longer reopen', async (t) => {
  const { task, state, lead, rejectRounds } = await setup(t, { holdLead: true });
  const id = await rejectRounds(3);
  for (let i = 0; i < 2; i++) {
    await lead('arbitrate', { assignmentId: id, decision: 'reopen', rationale: `第 ${i + 1} 次退回` });
    const d = (await task.call('作者', 'submit_for_review', { assignmentId: id, summary: '再修' })) as {
      reviewRound: number;
      deliverySha: string;
    };
    await task.call('审查', 'review_verdict', {
      assignmentId: id,
      round: d.reviewRound,
      reviewedSha: d.deliverySha,
      verdict: 'changes_requested',
      blockers: [BLOCKER],
    });
  }
  assert.equal(state(id), 'arbitrating');
  await assert.rejects(lead('arbitrate', { assignmentId: id, decision: 'reopen', rationale: '第 3 次退回' }), /reopen|上限/);
  await lead('arbitrate', { assignmentId: id, decision: 'escalate', rationale: '交给用户' });
  assert.equal(state(id), 'needs_user');
});

// §11-5
test('scenario 5: a lead that leaves arbitration unhandled for two turns hands it to the user', async (t) => {
  const { scenario, task, state, rejectRounds } = await setup(t);
  const id = await rejectRounds(3);
  // Fake lead turns auto-finish without calling arbitrate: first end → reminder, second end → needs_user.
  await waitFor(() => state(id) === 'needs_user', 'arbitration overdue moves to needs_user');
  const overdue = scenario.env.store.execution.kernelEventsOfType(task.task.id, 'arbitration_overdue').map((e) => e.payload.nudge);
  assert.deepEqual(overdue, [1, 2], 'one reminder, then the hand-over');
  const [card] = scenario.env.store.gates.pendingGates(task.task.id, ['review_escalation']);
  assert.ok(card, 'the user has a decision card');
  await scenario.env.orch.decideReviewEscalation({ taskId: task.task.id, gateSeq: card!.seq, decision: 'waive' });
  assert.equal(state(id), 'accepted', 'the user decides and the task continues');
});

// §11-7
test('scenario 7: a member turn that ends without delivering notifies the lead, not the user', async (t) => {
  const { scenario, task } = await setup(t);
  const asg = await task.assign('作者', '交付 A', ['审查']);
  await task.expectTurn('作者');
  const leadSeat = scenario.env.store.tasks.getSeat(task.task.id, task.task.leadSeatId)!;
  await task.expectTurn(leadSeat.handle, (turn) => turn.input.text.includes(asg.assignmentId) && /未交付/.test(turn.input.text));
  assert.equal(scenario.env.store.gates.pendingGates(task.task.id).length, 0, 'nothing waits on the user');
});

// §11-10
test('scenario 10: dismissing the author cancels its open assignment and ends arbitration', async (t) => {
  const { scenario, task, state, rejectRounds } = await setup(t);
  const id = await rejectRounds(3);
  await scenario.env.orch.dismissSeat(task.task.id, task.seat('作者').id, true);
  assert.equal(state(id), 'cancelled');
});

// §11-11
test('scenario 11: an illegal transition is rejected and writes nothing', async (t) => {
  const { scenario, task, state } = await setup(t);
  const asg = await task.assign('作者', '交付 A', ['审查']);
  const d = await asg.submit('完成');
  await d.verdict('审查', 'approve');
  const before = scenario.env.store.board.headSeq(task.task.id);
  await assert.rejects(task.call('作者', 'submit_for_review', { assignmentId: asg.assignmentId, summary: '已验收后再提交' }));
  assert.equal(state(asg.assignmentId), 'accepted');
  assert.equal(scenario.env.store.board.headSeq(task.task.id), before);
});

// §11-12
test(
  'scenario 12: a denied member command can be requested; the lead approves and the kernel runs it once',
  { skip: process.platform !== 'darwin' && 'the kernel command sandbox needs macOS sandbox-exec' },
  async (t) => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-command-scenario-'));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    initExperienceRepo(repo, 'README.md', 'command request fixture');
    const { task, lead } = await setup(t, { projectDir: repo });
    const asg = await task.assign('作者', '交付 A', ['审查']);
    const req = (await task.call('作者', 'request_command', {
      assignmentId: asg.assignmentId,
      command: 'node --version',
      reason: '确认运行时版本',
    })) as { requestId: string };
    const res = (await lead('respond_command', { requestId: req.requestId, decision: 'allow', reason: '仅此一次' })) as {
      outcome: string;
      exitCode: number;
      output: string;
    };
    assert.deepEqual([res.outcome, res.exitCode], ['completed', 0]);
    assert.match(res.output, /^v\d+/m);
    await assert.rejects(lead('respond_command', { requestId: req.requestId, decision: 'allow', reason: '再来一次' }), /已处理/);
    await assert.rejects(
      task.call('作者', 'request_command', { assignmentId: asg.assignmentId, command: 'git push origin main', reason: '推送' }),
      /硬闸门|不能申请执行 git/,
    );
  },
);

// §11-13
const memberOpens = (scenario: Awaited<ReturnType<typeof setup>>['scenario']) =>
  scenario.adapters.codex.opened.filter((o) => o.opts.permission === 'auto_edit');

test('scenario 13a: a writable member opens inside the CLI sandbox when the backend provides one', async (t) => {
  const { scenario, task } = await setup(t);
  scenario.adapters.codex.capabilities.sandbox = 'cli';
  await task.assign('作者', '交付 A', ['审查']);
  await task.expectTurn('作者');
  assert.ok(memberOpens(scenario).length > 0);
  assert.ok(memberOpens(scenario).every((o) => o.opts.sandbox === true));
});

test('scenario 13b: without a CLI sandbox a writable member does not run unsandboxed', async (t) => {
  const { scenario, task } = await setup(t);
  scenario.adapters.codex.capabilities.sandbox = 'none';
  await task.assign('作者', '交付 A', ['审查']);
  await waitFor(() => /沙箱在本机不可用/.test(task.seat('作者').statusReason ?? ''), 'member launch rejected');
  assert.equal(memberOpens(scenario).length, 0);
  assert.equal(scenario.adapters.codex.sent.length, 0);
});
