import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AssignmentId, QueuedMessageId, Seat, SeatId, TaskId } from '@swarmide/shared';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { gitOrThrow } from '../src/worktree/git';
import { waitFor } from './helpers/adapters';
import { flush, hireSeats, makeEnv, newTask, send, type Env } from './helpers/flow';

const specs = (...handles: string[]) => handles.map((handle) => ({
  handle, backend: 'codex' as const, access: 'read' as const, modelId: 'm',
}));

function leadTool(env: Env, taskId: TaskId, seatId: SeatId) {
  return (tool: string, args: Record<string, unknown>) =>
    env.orch.handleMcpTool({ taskId, seatId, role: 'lead' }, tool, args);
}

test('policy errors stop the original turn after a single attempt and suggest switch_model', async (t) => {
  const env = makeEnv();
  t.after(env.cleanup);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [reviewer] = await hireSeats(env.orch, taskId, leadId, specs('审查'));
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  send(env, taskId, '继续审查', 'policy', { focusSeatId: reviewer!.id });
  await waitFor(() => env.codex.sent.length === 1, 'original turn sent');
  const { handle, turnId } = env.codex.sent[0]!;
  const emitError = (message: string) => env.codex.emitNorm({
    type: 'error', sessionId: handle.sessionId, backend: handle.backend, turnId, at: Date.now(),
    kind: 'backend', message, retryable: true,
  });
  emitError('This request was flagged for possible cybersecurity risk');
  emitError('turn failed');
  env.codex.finish(handle, 'error');
  await waitFor(() => env.store.getSeat(taskId, reviewer!.id)?.runtime === 'failed', 'policy failure persisted');
  await flush();
  assert.equal(env.codex.sent.length, 1);
  assert.match(env.store.getSeat(taskId, reviewer!.id)!.statusReason!, /switch_model.*cybersecurity risk/);
  assert.match(env.store.lastSystemEvent(taskId, 'member_failure')!.body, /switch_model/);
  assert.equal(env.store.deliveriesFor(taskId, reviewer!.id, ['failed']).length, 1);
});

function review(env: Env, reviewer: Seat, author: Seat, id: string) {
  const taskId = reviewer.taskId;
  const assignmentId = id as AssignmentId;
  const deliverySha = 'reviewed-sha';
  const now = Date.now();
  env.store.insertAssignment({
    id: assignmentId, taskId, seatId: author.id, brief: '待审', state: 'in_review',
    reviewRound: 2, checkerSeatIds: [reviewer.id], deliverySha, createdAt: now, updatedAt: now,
  });
  const request = env.store.appendEvent({
    kind: 'review_request', taskId, from: { kind: 'seat', seatId: author.id }, body: '第 2 轮提审',
    payload: { assignmentId, round: 2, deliverySha }, createdAt: now,
  });
  env.store.insertDelivery(taskId, request.seq, reviewer.id, 'handoff');
  env.store.setDeliveryState(taskId, reviewer.id, [request.seq], 'consumed', now);
  return { assignmentId, deliverySha, request };
}

test('switch_model wakes an idle reviewer for the outstanding round only', async (t) => {
  const env = makeEnv();
  t.after(env.cleanup);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [reviewer, author] = await hireSeats(env.orch, taskId, leadId, specs('审查', '作者'));
  const pending = review(env, reviewer!, author!, 'asg_pending');
  const reported = review(env, reviewer!, author!, 'asg_reported');
  env.store.insertVerdict('rv_prior', {
    taskId, assignmentId: pending.assignmentId, checkerSeatId: reviewer!.id,
    reviewedSha: pending.deliverySha, round: 1, verdict: 'approve', blockers: [], suggestions: [], createdAt: Date.now(),
  });
  env.store.insertVerdict('rv_reported', {
    taskId, assignmentId: reported.assignmentId, checkerSeatId: reviewer!.id,
    reviewedSha: reported.deliverySha, round: 2, verdict: 'approve', blockers: [], suggestions: [], createdAt: Date.now(),
  });

  await leadTool(env, taskId, leadId)('switch_model', { seatHandle: reviewer!.handle, backend: 'antigravity', modelId: 'other' });
  await waitFor(() => env.agy.sent.length === 1, 'new backend receives the pending review');
  const text = env.agy.sent[0]!.input.text;
  assert.match(text, new RegExp(`#${pending.request.seq}.*assignmentId=${pending.assignmentId}`));
  assert.doesNotMatch(text, /asg_reported/);
  const notice = env.store.page(taskId, undefined, 30).find((e) => (e.payload as { type?: string } | null)?.type === 'review_resume');
  assert.deepEqual(notice?.refs, [pending.request.seq]);
  assert.deepEqual(notice?.to, [reviewer!.id]);
});

test('host shutdown classifies child exit without affecting the member circuit breaker', async (t) => {
  const env = makeEnv();
  t.after(env.cleanup);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [reviewer] = await hireSeats(env.orch, taskId, leadId, specs('审查'));
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  env.store.updateSeatExt(taskId, reviewer!.id, { crashCount: 2 });
  send(env, taskId, '审查', 'shutdown', { focusSeatId: reviewer!.id });
  await waitFor(() => env.codex.sent.length === 1, 'member starts reviewing');

  const { handle, turnId } = env.codex.sent[0]!;
  const closing = env.orch.shutdown();
  env.codex.finish(handle, 'error');
  env.codex.emitNorm({
    type: 'session_closed', sessionId: handle.sessionId, backend: handle.backend, turnId, at: Date.now(),
    exitCode: 143, signal: 'SIGTERM',
  });
  await closing;

  assert.equal(env.store.seatExt(taskId, reviewer!.id).crashCount, 2);
  assert.equal(env.store.getSeat(taskId, reviewer!.id)?.statusReason, 'host_shutdown');
  assert.equal(env.store.getSeat(taskId, reviewer!.id)?.runtime, 'idle');
  assert.equal(env.store.getSession(handle.sessionId)?.state, 'closed');
  assert.equal(env.store.lastSystemEvent(taskId, 'member_failure'), null);
  assert.equal(env.store.deliveriesFor(taskId, reviewer!.id, ['unknown_outcome']).length, 1);
});

test('check_resources identifies assignments, reviews, speaking and brainstorm participation', async (t) => {
  const env = makeEnv();
  t.after(env.cleanup);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [reviewer, author, speaker, brainstormer] = await hireSeats(env.orch, taskId, leadId, specs('审查', '作者', '发言', '脑暴', '闲置'));
  review(env, reviewer!, author!, 'asg_participation');
  await env.orch.handleMcpTool({ taskId, seatId: speaker!.id, role: 'member' }, 'board_post', { text: '项目进展', silent: true });
  env.store.insertBrainstorm({ id: 'bs_current', taskId, topic: '方案', state: 'open', createdAt: Date.now() }, [brainstormer!.id]);
  const result = await leadTool(env, taskId, leadId)('check_resources', { refresh: false, includeProfiles: false }) as {
    activeSeats: Array<{ handle: string; role: string; participatedInTask: boolean }>;
  };
  assert.equal(result.activeSeats.find((s) => s.role === 'lead')?.participatedInTask, true);
  assert.deepEqual(Object.fromEntries(result.activeSeats.filter((s) => s.role === 'member').map((s) => [s.handle, s.participatedInTask])), {
    审查: true, 作者: true, 发言: true, 脑暴: true, 闲置: false,
  });
});

test('seat/dismiss with cascadeWorkspaceRoster=false keeps the roster entry and other task copies', async (t) => {
  const env = makeEnv();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-local-dismiss-'));
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
  const spawnTask = (title: string) => env.orch.createTask({
    title, projectDir, lead: { backend: 'claude-code', modelId: 'm', effort: null }, permission: 'ask',
  });
  const { task: first } = await spawnTask('来源任务');
  const [source] = await hireSeats(env.orch, first.id, first.leadSeatId, specs('历史岗位'));
  const { task: second } = await spawnTask('其他任务');
  const copy = env.store.seatByHandle(second.id, source!.handle)!;
  const rosterEntry = env.store.workspaceMembers(projectDir);
  assert.equal(rosterEntry[0]?.sourceSeatId, source!.id);
  assert.equal(copy.lifecycle, 'active');

  const dismissed = await new RpcDispatcher(env.orch).call('seat/dismiss', {
    taskId: first.id, seatId: source!.id, discardUnmergedWork: true, cascadeWorkspaceRoster: false,
  });
  assert.equal(dismissed.lifecycle, 'dismissed');
  assert.equal(env.store.getSeat(second.id, copy.id)?.lifecycle, 'active');
  assert.deepEqual(env.store.workspaceMembers(projectDir), rosterEntry);
});

test('clearIdleRoster rechecks synchronized copies and keeps the shared Git workspace roster intact', async (t) => {
  const env = makeEnv();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-clear-roster-'));
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
  await gitOrThrow(projectDir, ['init', '-b', 'main']);
  await gitOrThrow(projectDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init']);
  const spawnTask = (title: string) => env.orch.createTask({
    title, projectDir, lead: { backend: 'claude-code', modelId: 'm', effort: null }, permission: 'ask',
  });
  const { task: source } = await spawnTask('来源任务');
  const { task: current } = await spawnTask('当前任务');
  const handles = ['可清理', '新派活', '新排队', '看板引用'];
  const originals = await hireSeats(env.orch, source.id, source.leadSeatId, specs(...handles));
  const [clearable, assigned, queued, referenced] = handles.map((handle) => env.store.seatByHandle(current.id, handle)!);
  const rpc = new RpcDispatcher(env.orch);
  assert.deepEqual((await rpc.call('task/get', { taskId: source.id })).idleRosterSeatIds, []);
  const selected = (await rpc.call('task/get', { taskId: current.id })).idleRosterSeatIds!;
  assert.deepEqual(new Set(selected), new Set([clearable!.id, assigned!.id, queued!.id, referenced!.id]));

  await leadTool(env, current.id, current.leadSeatId)('assign', { seatHandle: assigned!.handle, brief: '核对交付范围' });
  env.store.insertQueued({
    id: 'q_late' as QueuedMessageId, taskId: current.id, seatId: queued!.id,
    route: { mode: 'focus', seatId: queued!.id }, clientMessageId: 'late', text: '有新工作',
    mentions: [], focusSeatId: queued!.id, attachments: [], reason: 'requested', rejections: [],
    sendNowAt: null, createdAt: Date.now(), updatedAt: Date.now(),
  });
  env.store.appendEvent({
    taskId: current.id, kind: 'system', from: { kind: 'kernel' }, body: '为岗位添加记录',
    payload: { nested: [{ owner: referenced!.id }] }, createdAt: Date.now(),
  });

  const rosterBefore = env.store.workspaceMembers(projectDir);
  const result = await rpc.call('seat/clearIdleRoster', { taskId: current.id, seatIds: selected });
  assert.deepEqual(result.removed.map((s) => s.id), [clearable!.id]);
  const skipped = new Map(result.skipped.map((s) => [s.handle, s.reason]));
  assert.match(skipped.get(assigned!.handle)!, /派活|工作/);
  assert.match(skipped.get(queued!.handle)!, /排队|投递|工作/);
  assert.match(skipped.get(referenced!.handle)!, /看板/);
  assert.equal(env.store.getSeat(current.id, clearable!.id)?.lifecycle, 'dismissed');
  assert.ok(originals.every((seat) => env.store.getSeat(source.id, seat.id)?.lifecycle === 'active'));
  assert.deepEqual(env.store.workspaceMembers(projectDir), rosterBefore);

  await hireSeats(env.orch, current.id, current.leadSeatId, specs('新招聘'));
  assert.equal(env.store.seatByHandle(current.id, clearable!.handle), null, 'later roster synchronization keeps the local dismissal');
});

test('quota_blocked includes worktree dirty summary and switch_model auto-delivers work_resume handoff', async (t) => {
  const env = makeEnv();
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-switch-handoff-'));
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(projectDir, { recursive: true, force: true });
  });
  await gitOrThrow(projectDir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(projectDir, 'a.txt'), 'init\n');
  await gitOrThrow(projectDir, ['add', '.']);
  await gitOrThrow(projectDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);

  const { task } = await env.orch.createTask({
    title: '切模接力测试', projectDir, lead: { backend: 'codex', modelId: 'm', effort: null }, permission: 'full_access',
  });
  const [dev] = await hireSeats(env.orch, task.id, task.leadSeatId, [{
    handle: '开发岗', access: 'write', backend: 'claude-code', modelId: 'claude-opus-5-5',
  }]);
  const callLead = leadTool(env, task.id, task.leadSeatId);
  await callLead('assign', { seatHandle: '开发岗', brief: '修改 a.txt 并补充 b.txt' });
  await waitFor(() => env.claude.sent.length === 1, 'dev turn sent');

  const wt = env.store.worktree(task.id, dev!.id)!;
  assert.ok(wt?.path);
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'edited\n');
  fs.writeFileSync(path.join(wt.path, 'b.txt'), 'new file\n');

  // Trigger real quota_blocked via adapter quota_exhausted turn finish
  env.claude.finish(env.claude.sent[0]!.handle, 'quota_exhausted');
  await waitFor(() => env.store.pendingGates(task.id, ['quota_blocked']).length === 1, 'quota_blocked gate raised');

  const gate = env.store.pendingGates(task.id, ['quota_blocked']).find((e) => (e.payload as { seatId?: string }).seatId === dev!.id);
  assert.ok(gate, 'expected pending quota_blocked gate');
  assert.match(gate.body, /工作树有 2 个未提交改动/);
  assert.match(gate.body, /a\.txt/);
  assert.match(gate.body, /b\.txt/);

  // Switch model via switch_model and verify work_resume handoff is auto-delivered
  await callLead('switch_model', { seatHandle: '开发岗', backend: 'antigravity', modelId: 'gemini-4-neon', effort: 'high' });
  await waitFor(() => env.agy.sent.length === 1, 'resumed turn sent to new model');

  const board = env.store.page(task.id, undefined, 50);
  const resumeEv = board.find((e) => e.kind === 'handoff' && (e.payload as { type?: string } | null)?.type === 'work_resume');
  assert.ok(resumeEv, 'expected kernel work_resume handoff event after switch_model');
  assert.match(resumeEv.body, /模型已切换接力/);
  assert.match(resumeEv.body, /工作树有 2 个未提交改动/);
  assert.ok(resumeEv.refs.length >= 1, 'work_resume should reference assignment seq');
});
