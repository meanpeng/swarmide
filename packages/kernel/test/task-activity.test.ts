import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { SeatId, TaskActivityView, TaskId, TaskSummary } from '@swarmide/shared';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { taskActivityState } from '../src/util/task-activity';
import { openOpts, replayRig, waitFor } from './helpers/adapters';
import { flush, hireSeats, newTask, send, useEnv, type Env } from './helpers/flow';
import type { Frame } from './helpers/replay';
import { createScenario } from './helpers/scenario-dsl';

const pushes = (env: Env, taskId: TaskId, from = 0): TaskActivityView[] =>
  env.emitted
    .slice(from)
    .filter((e) => e.event === 'activity/updated' && (e.payload as { taskId: TaskId }).taskId === taskId)
    .map((e) => (e.payload as { activity: TaskActivityView }).activity);
/** Ends any turn the lead is in (hiring reports back to it), so only the members under test are working. */
async function settleLead(env: Env): Promise<void> {
  await flush();
  for (const { handle } of env.claude.sent) if (env.claude.isTurnActive(handle)) env.claude.finish(handle);
  await flush();
}
const summaryPushes = (env: Env, taskId: TaskId): TaskSummary[] =>
  env.emitted
    .filter((e) => e.event === 'taskSummary/updated' && (e.payload as { taskId: TaskId }).taskId === taskId)
    .map((e) => (e.payload as { summary: TaskSummary }).summary);

/** The last pushes must equal what a client opening the task now would load. */
function assertMatchesSnapshot(env: Env, taskId: TaskId): TaskActivityView {
  const fresh = env.orch.getTaskSnapshot(taskId).activity;
  assert.deepEqual(pushes(env, taskId).at(-1), fresh);
  const listed = env.orch.listTasks().find((t) => t.id === taskId)!;
  assert.deepEqual(summaryPushes(env, taskId).at(-1), listed);
  assert.equal(listed.activityState, fresh.state);
  return fresh;
}

/** A lead whose turn ended with `running` background commands. */
async function leadWithBackground(t: TestContext, running = 2) {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  send(env, taskId, '开工', 'm1');
  await waitFor(() => env.claude.sent.length === 1, 'first turn');
  const { handle } = env.claude.sent[0]!;
  await flush();
  env.claude.emitControl({ type: 'background', sessionId: handle.sessionId, running });
  env.claude.finish(handle);
  await flush();
  return { env, taskId, leadId, handle };
}

test('background commands outlive the turn in the projection, follow each report and disappear at the end', async (t) => {
  const { env, taskId, leadId, handle } = await leadWithBackground(t);
  let now = assertMatchesSnapshot(env, taskId);
  assert.equal(now.state, 'background');
  assert.deepEqual(now.background, { [leadId]: 2 });
  assert.equal(now.leadStopReason, 'end_turn');
  assert.equal(env.orch.listTasks()[0]!.backgroundTaskCount, 2);
  assert.equal(env.orch.listTasks()[0]!.anyRunning, false, 'a background command is not a turn');

  env.claude.emitControl({ type: 'background', sessionId: handle.sessionId, running: 1 });
  await flush();
  assert.deepEqual(assertMatchesSnapshot(env, taskId).background, { [leadId]: 1 });

  const before = env.emitted.length;
  env.claude.emitControl({ type: 'background', sessionId: handle.sessionId, running: 1 });
  await flush();
  assert.equal(pushes(env, taskId, before).length, 0, 'an unchanged count is not pushed again');

  env.claude.emitControl({ type: 'background', sessionId: handle.sessionId, running: 0 });
  await flush();
  now = assertMatchesSnapshot(env, taskId);
  assert.equal(now.state, 'idle');
  assert.deepEqual(now.background, {});
});

for (const how of ['reset', 'crash'] as const)
  test(`a session ${how} drops its background count, and a late report cannot revive it`, async (t) => {
    const { env, taskId, leadId, handle } = await leadWithBackground(t);
    if (how === 'reset') await env.orch.resetSeatSession(taskId, leadId);
    else
      env.claude.emitNorm({
        type: 'session_closed',
        sessionId: handle.sessionId,
        backend: 'claude-code',
        turnId: null,
        at: 5_000,
        exitCode: 1,
        signal: null,
      });
    await flush();
    env.claude.emitControl({ type: 'background', sessionId: handle.sessionId, running: 3 });
    await flush();
    const now = assertMatchesSnapshot(env, taskId);
    assert.deepEqual(now.background, {});
    assert.equal(now.state, 'idle');
    assert.equal(env.orch.sessions.hasBackgroundTasks(handle.sessionId), false);
  });

test('a crash that kills background commands lets the stall check run', async (t) => {
  const { env, taskId, leadId, handle } = await leadWithBackground(t);
  const [member] = await hireSeats(env.orch, taskId, leadId, [{ handle: '实现', access: 'read', backend: 'codex', modelId: 'm' }]);
  await settleLead(env);
  env.store.workflow.insertAssignment({
    id: 'asg_x' as never,
    taskId,
    seatId: member!.id,
    title: '未完成',
    brief: 'b',
    state: 'working',
    reviewRound: 0,
    reopenCount: 0,
    checkerSeatIds: [],
    deliverySha: null,
    createdAt: 1,
    updatedAt: 1,
  });
  assert.equal(env.store.board.lastSystemEvent(taskId, 'stall'), null);
  const base = { sessionId: handle.sessionId, backend: 'claude-code' as const, turnId: null, at: 5_000 };
  env.claude.emitNorm({ ...base, type: 'session_closed', exitCode: 1, signal: null });
  assert.ok(env.store.board.lastSystemEvent(taskId, 'stall'));
});

test('a live session on a backend without background reports reads as unknown, not zero', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'codex');
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activity.background, {}, 'no session, nothing can be running');
  send(env, taskId, '开工', 'm1');
  await waitFor(() => env.codex.sent.length === 1, 'first turn');
  await flush();
  env.codex.finish(env.codex.sent[0]!.handle);
  await flush();
  const now = assertMatchesSnapshot(env, taskId);
  assert.deepEqual(now.background, { [leadId]: null });
  assert.equal(now.state, 'idle');
});

test('the projection names whom the lead waits for from the assignment and the seat, never while the lead works', async (t) => {
  const scenario = createScenario(t, { autoFinish: false });
  const { env } = scenario;
  const task = await (
    await scenario.createTask()
  ).hire(
    { handle: '作者', backend: 'codex', modelId: 'm', access: 'read' },
    { handle: '审查', backend: 'antigravity', modelId: 'm', access: 'read' },
  );
  const id = task.task.id;
  const author = task.seat('作者').id;
  const reviewer = task.seat('审查').id;
  const waits = () => assertMatchesSnapshot(env, id).waitingFor.map((w) => [w.seatId, w.reason]);

  const assignment = await task.assign('作者', '做事', ['审查']);
  const work = await task.expectTurn('作者');
  await settleLead(env);
  assert.deepEqual(waits(), [[author, 'work']]);
  assert.equal(env.orch.getTaskSnapshot(id).activity.state, 'running');

  const round = await assignment.submit('第一轮');
  env.codex.finish(work.handle);
  const review = await task.expectTurn('审查');
  await settleLead(env);
  assert.deepEqual(waits(), [[reviewer, 'review']]);

  await round.verdict('审查', 'changes_requested', { blockers: [{ file: 'a.ts', line: 1, repro: 'r', why: 'w' }] });
  env.agy.finish(review.handle);
  await waitFor(() => env.codex.sent.length === 2, 'rework turn');
  await settleLead(env);
  assert.deepEqual(waits(), [[author, 'rework']]);

  send(env, id, '进度如何', 'm-lead');
  await waitFor(() => env.claude.sent.some((s) => env.claude.isTurnActive(s.handle)), 'lead turn');
  await flush();
  assert.deepEqual(waits(), [], 'the lead is working itself');
});

test('a member working without an assignment is waited for as a reply', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [member] = await hireSeats(env.orch, taskId, leadId, [{ handle: '助手', access: 'read', backend: 'codex', modelId: 'm' }]);
  send(env, taskId, '看一下', 'm1', { focusSeatId: member!.id });
  await waitFor(() => env.codex.sent.length === 1, 'member turn');
  await settleLead(env);
  assert.deepEqual(assertMatchesSnapshot(env, taskId).waitingFor, [{ seatId: member!.id, assignmentId: null, reason: 'reply' }]);
});

test('state precedence covers every reason a task stops', () => {
  const seat = (runtime: Parameters<typeof taskActivityState>[0]['seats'][number]['runtime'], statusReason: string | null = null) => ({
    runtime,
    statusReason,
  });
  const facts = {
    status: 'active' as const,
    seats: [seat('idle')],
    todoCount: 0,
    backgroundTaskCount: 0,
    openAssignments: 0,
    verifyingAssignments: 0,
  };
  const of = (over: Partial<Parameters<typeof taskActivityState>[0]>) => taskActivityState({ ...facts, ...over });
  assert.equal(of({}), 'idle');
  assert.equal(of({ openAssignments: 1 }), 'stalled');
  assert.equal(of({ status: 'completed', openAssignments: 1 }), 'completed');
  assert.equal(of({ status: 'paused', openAssignments: 1 }), 'paused');
  assert.equal(of({ seats: [seat('idle', 'host_crash')], status: 'paused' }), 'host_interrupted');
  assert.equal(of({ seats: [seat('idle', 'host_shutdown')] }), 'host_interrupted');
  assert.equal(of({ seats: [seat('failed'), seat('idle', 'host_crash')] }), 'failed');
  assert.equal(of({ seats: [seat('failed'), seat('quota_blocked')] }), 'quota_blocked');
  assert.equal(of({ seats: [seat('awaiting_approval'), seat('failed')] }), 'running', 'approval handled without the user');
  assert.equal(of({ seats: [seat('awaiting_approval')], todoCount: 1 }), 'needs_user');
  assert.equal(of({ seats: [seat('quota_blocked')], todoCount: 1 }), 'needs_user');
  assert.equal(of({ backgroundTaskCount: 1, todoCount: 1 }), 'background');
  assert.equal(of({ backgroundTaskCount: 1, verifyingAssignments: 1 }), 'checking');
  assert.equal(of({ seats: [seat('queued')], verifyingAssignments: 1 }), 'running');
});

test('a rolled-back change is not pushed', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  await flush();
  const before = env.emitted.length;
  const state = env.orch.getTaskSnapshot(taskId).activity;
  assert.throws(() =>
    env.store.tx(() => {
      env.store.tasks.updateSeat(taskId, leadId, { runtime: 'failed' });
      (env.orch as unknown as { ctx: { emit: (e: 'seat/updated', p: unknown) => void } }).ctx.emit('seat/updated', {
        seat: env.store.tasks.getSeat(taskId, leadId as SeatId)!,
      });
      throw new Error('rollback');
    }),
  );
  await flush();
  assert.equal(env.emitted.length, before);
  assert.deepEqual(env.orch.getTaskSnapshot(taskId).activity, state);
});

test('Claude adapter counts background commands from nested patches, then from the full list once the CLI sends it', async () => {
  const frame = (subtype: string, extra: Record<string, unknown>): Frame =>
    ({ dir: 'in', msg: { type: 'system', subtype, ...extra } }) as never;
  const { deps } = replayRig([], 'claude');
  const adapter = new ClaudeCodeAdapter(deps);
  const counts: number[] = [];
  adapter.onControl((c) => c.type === 'background' && counts.push(c.running));
  const handle = await adapter.open(openOpts());
  const session = (adapter as unknown as { sessions: Map<string, never> }).sessions.get(handle.sessionId)!;
  const feed = (f: Frame) =>
    (adapter as unknown as { onFrame(s: never, m: unknown): void }).onFrame(session, (f as unknown as { msg: unknown }).msg);

  feed(frame('task_started', { task_id: 'a' }));
  assert.deepEqual(counts, [], 'a foreground command is part of the turn');
  feed(frame('task_updated', { task_id: 'a', patch: { is_backgrounded: true } }));
  feed(frame('task_started', { task_id: 'b', is_backgrounded: true }));
  feed(frame('task_updated', { task_id: 'a', patch: { status: 'killed' } }));
  feed(frame('task_notification', { task_id: 'b', status: 'completed' }));
  assert.deepEqual(counts, [1, 2, 1, 0]);

  feed(frame('background_tasks_changed', { tasks: [{ task_id: 'c' }, { task_id: 'd', ambient: true }] }));
  feed(frame('task_started', { task_id: 'e', is_backgrounded: true }));
  assert.deepEqual(counts.slice(4), [1], 'housekeeping is left out and the full list decides');
  feed(frame('background_tasks_changed', { tasks: [] }));
  assert.deepEqual(counts.slice(4), [1, 0]);
});

test('running delivery checks read as checking and name the author, though no seat is active', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [author] = await hireSeats(env.orch, taskId, leadId, [{ handle: '作者', access: 'read', backend: 'codex', modelId: 'm' }]);
  await settleLead(env);
  const base = {
    taskId,
    seatId: author!.id,
    title: '交付',
    brief: 'b',
    reviewRound: 0,
    reopenCount: 0,
    checkerSeatIds: [],
    deliverySha: null,
  };
  env.store.workflow.insertAssignment({ ...base, id: 'asg_v' as never, state: 'verifying', createdAt: 1, updatedAt: 1 });
  await flush();
  const now = assertMatchesSnapshot(env, taskId);
  assert.equal(now.state, 'checking');
  assert.deepEqual(now.waitingFor, [{ seatId: author!.id, assignmentId: 'asg_v', reason: 'check' }]);
  assert.equal(env.orch.listTasks()[0]!.anyRunning, false);
});
