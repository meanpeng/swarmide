/**
 * Step 4 edges (docs/ORCHESTRATION_REBUILD.md §4–§5): overdue counting, member reminders, the idle watchdog,
 * arbitration guards, and the member turn that picks up a command result.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AssignmentId, BoardSeq, Seat, SeatId } from '@swarmide/shared';
import { KernelError } from '../src/errors';
import { waitFor } from './helpers/adapters';
import { initExperienceRepo } from './helpers/experience';
import { databaseForTest } from './helpers/kernel';
import { hireSeats, newTask, send, useEnv, type Env } from './helpers/flow';

const BLOCKER = { file: 'a.ts', line: 1, repro: 'npm test', why: '回归' };

async function setup(t: test.TestContext, maxReviewRounds = 1) {
  const env = useEnv(t, { maxReviewRounds });
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [dev, rev, alt] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '作者', access: 'write', backend: 'codex', modelId: 'm' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'm' },
    { handle: '备选', access: 'write', backend: 'codex', modelId: 'm' },
  ]);
  const call = (seat: Seat | SeatId, tool: string, args: Record<string, unknown>) => {
    const id = typeof seat === 'string' ? seat : seat.id;
    return env.orch.handleMcpTool({ taskId, seatId: id, role: id === leadId ? 'lead' : 'member' }, tool, args);
  };
  const toArbitration = async () => {
    const { assignmentId } = (await call(leadId, 'assign', { title: '派活', seatHandle: '作者', brief: '交付', checkers: ['审查'] })) as {
      assignmentId: AssignmentId;
    };
    const s = (await call(dev!, 'submit_for_review', { assignmentId, summary: 'r1' })) as { deliverySha: string; reviewRound: number };
    await call(rev!, 'review_verdict', {
      assignmentId,
      round: s.reviewRound,
      reviewedSha: s.deliverySha,
      verdict: 'changes_requested',
      blockers: [BLOCKER],
    });
    return assignmentId;
  };
  const state = (id: AssignmentId) => env.store.workflow.getAssignment(taskId, id)?.state;
  return { env, taskId, leadId, dev: dev!, rev: rev!, alt: alt!, call, toArbitration, state };
}

const leadTurn = async (env: Env, n: number) => {
  await waitFor(() => env.claude.sent.length >= n, `lead turn ${n}`);
  return env.claude.sent[n - 1]!;
};

test('overdue counting: only lead turns that ended after the assignment entered arbitration count', async (t) => {
  const { env, taskId, toArbitration, state, call, leadId } = await setup(t);
  // A lead turn already running when arbitration starts does not count when it ends.
  send(env, taskId, '主控先忙别的', 'pre');
  const pre = await leadTurn(env, 1);
  const id = await toArbitration();
  assert.equal(state(id), 'arbitrating');
  env.claude.finish(pre.handle);
  const nudges = () => env.store.execution.kernelEventsOfType(taskId, 'arbitration_overdue').map((e) => e.payload.nudge);
  // The arbitration notice wakes the lead; that turn ends without deciding -> reminder (1st).
  const second = await leadTurn(env, 2);
  assert.deepEqual(nudges(), [], 'the turn that was already running is not counted');
  env.claude.finish(second.handle);
  await waitFor(() => nudges().length === 1, 'first overdue reminder');
  assert.equal(state(id), 'arbitrating');
  // The lead decides inside its next turn: nothing more is counted.
  const third = await leadTurn(env, 3);
  await call(leadId, 'arbitrate', { assignmentId: id, decision: 'accept', rationale: '阻断项与验收无关' });
  env.claude.finish(third.handle);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(nudges(), [1]);
  assert.equal(state(id), 'accepted');
});

test('arbitrate guards: state, rationale, own delivery, reopen cap, departed author, read-only reassignment', async (t) => {
  const { env, taskId, leadId, dev, alt, call, toArbitration, state } = await setup(t);
  const id = await toArbitration();
  await assert.rejects(call(leadId, 'arbitrate', { assignmentId: id, decision: 'accept', rationale: '短' }), /理由/);
  await assert.rejects(
    call(leadId, 'arbitrate', { assignmentId: id, decision: 'reassign', seatHandle: '审查', rationale: '交给只读成员' }),
    /只读成员/,
  );
  await assert.rejects(
    call(leadId, 'arbitrate', { assignmentId: id, decision: 'reassign', seatHandle: '不存在', rationale: '找不到的人' }),
    /没有在岗成员/,
  );

  // Reopen twice (each time one extra round), then reopen is refused.
  for (let i = 1; i <= 2; i++) {
    await call(leadId, 'arbitrate', { assignmentId: id, decision: 'reopen', rationale: `第 ${i} 次退回` });
    assert.equal(state(id), 'changes_requested');
    assert.equal(env.store.workflow.getAssignment(taskId, id)?.reopenCount, i);
    const s = (await call(dev, 'submit_for_review', { assignmentId: id, summary: `再修 ${i}` })) as {
      deliverySha: string;
      reviewRound: number;
    };
    await call(env.store.tasks.seatByHandle(taskId, '审查')!, 'review_verdict', {
      assignmentId: id,
      round: s.reviewRound,
      reviewedSha: s.deliverySha,
      verdict: 'changes_requested',
      blockers: [BLOCKER],
    });
    assert.equal(state(id), 'arbitrating', 'one extra round only');
  }
  await assert.rejects(call(leadId, 'arbitrate', { assignmentId: id, decision: 'reopen', rationale: '第三次退回' }), /上限/);

  // Reassign to another writer: the old assignment is cancelled, the new one carries the blockers.
  const res = (await call(leadId, 'arbitrate', { assignmentId: id, decision: 'reassign', seatHandle: '备选', rationale: '换人重做' })) as {
    assignmentId: AssignmentId;
  };
  assert.equal(state(id), 'cancelled');
  const next = env.store.workflow.getAssignment(taskId, res.assignmentId)!;
  assert.deepEqual([next.seatId, next.state], [alt.id, 'working']);
  assert.match(next.brief, /改派说明[\s\S]*a\.ts:1/);
  await assert.rejects(call(leadId, 'arbitrate', { assignmentId: id, decision: 'accept', rationale: '已取消的单' }), /只有 arbitrating/);

  // A departed author can no longer be sent a reopen.
  const id2 = await toArbitration();
  databaseForTest(env.store).run("UPDATE seats SET lifecycle = 'dismissed' WHERE task_id = ? AND id = ?", taskId, dev.id);
  await assert.rejects(call(leadId, 'arbitrate', { assignmentId: id2, decision: 'reopen', rationale: '退回给已离岗的人' }), /不在岗/);
});

test('reassign to the same failed seat revives it before opening the new assignment', async (t) => {
  const { env, taskId, leadId, dev, call, toArbitration, state } = await setup(t);
  const id = await toArbitration();
  for (const turn of env.codex.sent) if (env.codex.isTurnActive(turn.handle)) env.codex.finish(turn.handle, 'error');
  await waitFor(() => env.codex.sent.every((turn) => !env.codex.isTurnActive(turn.handle)), 'author turns over');
  env.store.tasks.updateSeat(taskId, dev.id, { runtime: 'failed', statusReason: '连续失败' });
  const res = (await call(leadId, 'arbitrate', { assignmentId: id, decision: 'reassign', rationale: '同一成员换个思路重试' })) as {
    assignmentId: AssignmentId;
  };
  assert.equal(state(id), 'cancelled');
  assert.notEqual(env.store.tasks.getSeat(taskId, dev.id)?.runtime, 'failed');
  assert.equal(env.store.workflow.getAssignment(taskId, res.assignmentId)?.seatId, dev.id);
});

test('member reminder: not after a delivery, not while mail will wake the member, always for a failed member', async (t) => {
  const { env, taskId, leadId, dev, call } = await setup(t, 3);
  const reminders = () => env.store.execution.kernelEventsOfType(taskId, 'member_stopped');
  const { assignmentId } = (await call(leadId, 'assign', { title: '派活', seatHandle: '作者', brief: '交付', checkers: ['审查'] })) as {
    assignmentId: AssignmentId;
  };
  // Turn 1: the member submits -> no reminder.
  await waitFor(() => env.codex.sent.length === 1, 'member turn 1');
  await call(dev, 'submit_for_review', { assignmentId, summary: '交付' });
  env.codex.finish(env.codex.sent[0]!.handle);
  await waitFor(() => env.store.tasks.getSeat(taskId, dev.id)?.runtime === 'idle', 'idle after submit');
  assert.equal(reminders().length, 0);

  // Back to the author with changes; its turn ends while unprocessed mail is waiting -> no reminder for that turn.
  const rev = env.store.tasks.seatByHandle(taskId, '审查')!;
  const a = env.store.workflow.getAssignment(taskId, assignmentId)!;
  await call(rev, 'review_verdict', {
    assignmentId,
    round: a.reviewRound,
    reviewedSha: a.deliverySha,
    verdict: 'changes_requested',
    blockers: [BLOCKER],
  });
  await waitFor(() => env.codex.sent.length === 2, 'member turn 2');
  const note = env.store.board.appendEvent({
    taskId,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: leadId },
    body: '补充一句',
    createdAt: Date.now(),
  });
  env.store.board.insertDelivery(taskId, note.seq, dev.id, 'direct');
  env.codex.finish(env.codex.sent[1]!.handle);
  await waitFor(() => env.codex.sent.length === 3, 'member woken again by mail');
  assert.equal(reminders().length, 0, 'mail will wake the member: no reminder yet');
  // That turn ends with nothing delivered and nothing pending -> one reminder naming the assignment.
  env.codex.finish(env.codex.sent[2]!.handle);
  await waitFor(() => reminders().length === 1, 'reminder');
  assert.deepEqual(reminders()[0]!.payload.assignmentIds, [assignmentId]);
  assert.ok(env.store.board.deliveriesFor(taskId, leadId, ['pending', 'delivered', 'consumed']).some((d) => d.seq === reminders()[0]!.seq));

  // A member that fails for good is always reported, even with no open assignment.
  const [lone] = await hireSeats(env.orch, taskId, leadId, [{ handle: '闲人', access: 'write', backend: 'codex', modelId: 'm' }]);
  env.store.tasks.updateSeatExt(taskId, lone!.id, { crashCount: 9 });
  send(env, taskId, '随便看看', 'lone', { focusSeatId: lone!.id });
  await waitFor(() => env.codex.sent.length === 4, 'lone turn');
  env.codex.finish(env.codex.sent[3]!.handle, 'error');
  await waitFor(() => reminders().length === 2, 'failure reported');
  assert.deepEqual(
    [reminders()[1]!.payload.seatId, reminders()[1]!.payload.stopReason, reminders()[1]!.payload.assignmentIds],
    [lone!.id, 'error', []],
  );
});

test('idle watchdog reports open work once per distinct state and includes arbitrating assignments', async (t) => {
  const { env, taskId, toArbitration } = await setup(t);
  const id = await toArbitration();
  // Freeze the state "nobody is working": no running seat and no pending mail.
  for (const seat of env.store.tasks.listSeats(taskId)) {
    const pending = env.store.board.deliveriesFor(taskId, seat.id, ['pending', 'delivered']).map((d) => d.seq);
    env.store.board.setDeliveryState(taskId, seat.id, pending, 'delivered', Date.now());
    env.store.board.setDeliveryState(taskId, seat.id, pending, 'consumed', Date.now());
    env.store.tasks.updateSeat(taskId, seat.id, { runtime: 'idle' });
  }
  const stalls = () => env.store.execution.kernelEventsOfType(taskId, 'stall');
  env.orch.mailbox.checkStall(taskId);
  assert.equal(stalls().length, 1);
  assert.match(String(stalls()[0]!.payload.pendingWork), new RegExp(`${id}.*arbitrating`));
  const leadId = env.store.tasks.getTask(taskId)!.leadSeatId;
  assert.ok(
    env.store.board.deliveriesFor(taskId, leadId, ['pending']).some((d) => d.seq === stalls()[0]!.seq),
    'the lead is told',
  );
  env.store.board.setDeliveryState(taskId, leadId, [stalls()[0]!.seq as BoardSeq], 'delivered', Date.now());
  env.store.board.setDeliveryState(taskId, leadId, [stalls()[0]!.seq as BoardSeq], 'consumed', Date.now());
  env.orch.mailbox.checkStall(taskId);
  assert.equal(stalls().length, 1, 'the same open work is not reported twice');
});

test('a command result wakes the requesting member to pick it up', async (t) => {
  const env = useEnv(t, { commandRunner: async () => ({ exitCode: 0, timedOut: false, output: 'installed' }) });
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-command-mail-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  initExperienceRepo(repo, 'README.md', 'command request fixture');
  const { task } = await env.orch.createTask({
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const { id: taskId, leadSeatId: leadId } = task;
  const [dev] = await hireSeats(env.orch, taskId, leadId, [{ handle: '成员', access: 'write', backend: 'codex', modelId: 'm' }]);
  const { assignmentId } = (await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'assign', {
    title: '派活',
    seatHandle: '成员',
    brief: '装依赖',
  })) as { assignmentId: AssignmentId };
  await waitFor(() => env.codex.sent.length === 1, 'member turn');
  // The lead is busy in a turn of its own: the request is not steered into it.
  send(env, taskId, '主控先处理别的', 'lead-busy');
  await waitFor(() => env.claude.sent.some((x) => env.claude.isTurnActive(x.handle)), 'lead turn running');
  const { requestId } = (await env.orch.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'request_command', {
    assignmentId,
    command: 'npm install',
    reason: '缺依赖',
  })) as { requestId: string };
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(!env.claude.steered.some((x) => x.input.text.includes(requestId)), "the request waits for the lead's next turn");
  const busy = env.claude.sent.length;
  env.claude.finish(env.claude.sent.at(-1)!.handle);
  await waitFor(() => env.claude.sent.length === busy + 1, 'next lead turn');
  assert.match(env.claude.sent.at(-1)!.input.text, new RegExp(requestId));
  env.codex.finish(env.codex.sent[0]!.handle);
  await waitFor(() => env.store.tasks.getSeat(taskId, dev!.id)?.runtime === 'idle', 'member idle while waiting');
  const stopped = env.store.execution.kernelEventsOfType(taskId, 'member_stopped').at(-1);
  assert.equal(stopped?.payload.pendingCommandRequests, 1, 'the lead sees that the member is waiting on a request');
  await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'respond_command', {
    requestId,
    decision: 'allow',
    reason: '可以',
  });
  await waitFor(() => env.codex.sent.length === 2, 'member woken to pick up the result');
  assert.match(env.codex.sent[1]!.input.text, /installed/);
});

test('demoting a blocker after stopping review does not waive missing reviewers', async (t) => {
  const { leadId, dev, rev, call, state } = await setup(t);
  const { assignmentId } = (await call(leadId, 'assign', {
    title: '两人审查',
    seatHandle: '作者',
    brief: '交付',
    checkers: ['审查', '备选'],
  })) as { assignmentId: AssignmentId };
  const { reviewRound, deliverySha } = (await call(dev, 'submit_for_review', { assignmentId })) as {
    deliverySha: string;
    reviewRound: number;
  };
  await call(rev, 'review_verdict', {
    assignmentId,
    round: reviewRound,
    reviewedSha: deliverySha,
    verdict: 'changes_requested',
    stopReview: true,
    blockers: [BLOCKER],
  });
  assert.equal(state(assignmentId), 'arbitrating');
  await call(leadId, 'arbitrate', { assignmentId, decision: 'demote', rationale: '这个阻断降为建议', demoteAll: true });
  assert.equal(state(assignmentId), 'arbitrating');
  await call(leadId, 'arbitrate', { assignmentId, decision: 'accept', rationale: '主控审查后显式接受交付' });
  assert.equal(state(assignmentId), 'accepted');
});

test('retrying a checker does not revive a review request the kernel withdrew', async (t) => {
  // One codex slot: the author's held turn keeps the second checker's review request queued (`pending`).
  const env = useEnv(t, { maxReviewRounds: 1, maxPerBackend: 1 });
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [dev, rev, alt] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '作者', access: 'write', backend: 'codex', modelId: 'm' },
    { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'm' },
    { handle: '备选', access: 'read', backend: 'codex', modelId: 'm' },
  ]);
  const call = (seatId: SeatId, tool: string, args: Record<string, unknown>) =>
    env.orch.handleMcpTool({ taskId, seatId, role: seatId === leadId ? 'lead' : 'member' }, tool, args);
  const { assignmentId } = (await call(leadId, 'assign', {
    title: '两人审查',
    seatHandle: '作者',
    brief: '交付',
    checkers: ['审查', '备选'],
  })) as { assignmentId: AssignmentId };
  const { reviewRound, deliverySha } = (await call(dev!.id, 'submit_for_review', { assignmentId })) as {
    deliverySha: string;
    reviewRound: number;
  };
  const request = env.store.board.reviewRoundEvents(taskId, assignmentId, reviewRound).find((e) => e.kind === 'review_request')!;
  const altDelivery = () =>
    env.store.board.deliveriesFor(taskId, alt!.id, ['pending', 'delivered', 'failed']).find((d) => d.seq === request.seq);
  assert.equal(altDelivery()?.state, 'pending');
  await call(rev!.id, 'review_verdict', {
    assignmentId,
    round: reviewRound,
    reviewedSha: deliverySha,
    verdict: 'changes_requested',
    stopReview: true,
    blockers: [BLOCKER],
  });
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'arbitrating');
  assert.equal(altDelivery()?.state, 'failed', 'stopping the review withdraws the queued request');

  await assert.rejects(env.orch.retrySeat(taskId, alt!.id), (e: unknown) => e instanceof KernelError && e.code === 'conflict');
  assert.equal(altDelivery()?.state, 'failed', 'the withdrawn request stays withdrawn');
});
