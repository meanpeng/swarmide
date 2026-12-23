import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TaskId } from '@swarmide/shared';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { createKernel } from '../src/kernel';
import { classifyFailure } from '../src/orchestrator/turns/failures';
import { collect, ofType, openOpts, replayRig, waitFor } from './helpers/adapters';
import { board, flush, newTask, send, useEnv, type Env } from './helpers/flow';
import { loadFixture } from './helpers/replay';

/** A recorded two-turn session whose second prompt was never sent by the kernel: the CLI woke itself up. */
const selfResumedFrames = () => {
  const frames = loadFixture('claude', 'claude-stream');
  const second = frames.map((f) => f.dir).lastIndexOf('out');
  return frames.filter((_, i) => i !== second);
};
const replies = (env: Env, taskId: TaskId) =>
  board(env, taskId)
    .filter((e) => e.kind === 'agent_message')
    .map((e) => e.body);

test('Claude adapter gives a self-resumed run its own turn', async () => {
  const { deps, transport } = replayRig(selfResumedFrames(), 'claude');
  const a = new ClaudeCodeAdapter(deps);
  const evs = collect(a);
  const selfTurns: string[] = [];
  a.onControl((c) => c.type === 'self_turn' && selfTurns.push(c.turnId));
  const h = await a.open(openOpts());
  const first = await a.send(h, { text: 'hi' });
  await transport.idle();
  const ends = ofType(evs, 'turn_end').map((e) => e.turnId);
  assert.deepEqual(ends, [first, selfTurns[0]]);
  assert.equal(selfTurns.length, 1);
  assert.equal(ofType(evs, 'message').at(-1)!.turnId, selfTurns[0]);
  assert.equal(a.isTurnActive(h), false);
});

test('the report of a self-resumed Claude run reaches the board', async (t) => {
  const { deps } = replayRig(selfResumedFrames(), 'claude');
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters: { 'claude-code': new ClaudeCodeAdapter(deps) } });
  t.after(() => k.close());
  const { task } = await k.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  k.orchestrator.sendMessage({ taskId: task.id, text: '开始', mentions: [], focusSeatId: null, clientMessageId: 'self-1' });
  const bodies = () =>
    k.store.board
      .page(task.id, undefined, 50)
      .filter((e) => e.kind === 'agent_message')
      .map((e) => e.body);
  await waitFor(() => bodies().length === 2, 'both replies on the board');
  assert.deepEqual(bodies(), ['OK', 'PLUM-42']);
  assert.equal(k.orchestrator.getTaskSnapshot(task.id).turnSummaries!.length, 2);
  assert.equal(k.store.tasks.getSeat(task.id, task.leadSeatId)!.runtime, 'idle');
});

test('a self-started turn shows as running and takes new user messages', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  send(env, taskId, '开工', 'm1');
  await waitFor(() => env.claude.sent.length === 1, 'first turn');
  const { handle } = env.claude.sent[0]!;
  await flush();
  env.claude.finish(handle);
  await flush();
  env.claude.selfStart(handle);
  assert.equal(env.store.tasks.getSeat(taskId, leadId)!.runtime, 'running');
  send(env, taskId, '顺便看下日志', 'm2');
  await waitFor(() => env.claude.steered.length === 1, 'message joins the running turn');
  env.claude.text(handle, '全部做完了');
  env.claude.finish(handle);
  await flush();
  assert.equal(replies(env, taskId).at(-1), '全部做完了');
  assert.equal(env.claude.sent.length, 1);
  assert.equal(env.store.tasks.getSeat(taskId, leadId)!.runtime, 'idle');
  assert.equal(env.store.board.deliveriesFor(taskId, leadId, ['consumed']).length, 2);
});

test('a self-started turn that begins while the previous turn is still being saved loses nothing', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-self-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', dir]);
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  const env = useEnv(t);
  const { task } = await env.orch.createTask({
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'ask',
  });
  send(env, task.id, '开工', 'm1');
  await waitFor(() => env.claude.sent.length === 1, 'first turn');
  const { handle } = env.claude.sent[0]!;
  await flush();
  env.claude.text(handle, '第一段');
  env.claude.finish(handle);
  assert.equal(env.store.tasks.getSeat(task.id, task.leadSeatId)!.runtime, 'running', 'the first turn is still being saved');
  env.claude.selfStart(handle);
  env.claude.text(handle, '续跑结果');
  env.claude.finish(handle);
  await waitFor(() => replies(env, task.id).length === 2, 'both turns saved');
  assert.deepEqual(replies(env, task.id), ['第一段', '续跑结果']);
});

test('a paused task records a self-started turn but interrupts it', async (t) => {
  const env = useEnv(t);
  const { taskId } = await newTask(env, 'claude-code');
  send(env, taskId, '开工', 'm1');
  await waitFor(() => env.claude.sent.length === 1, 'first turn');
  const { handle } = env.claude.sent[0]!;
  await flush();
  env.claude.finish(handle);
  await flush();
  env.store.tasks.updateTask(taskId, { status: 'paused' }, 1);
  env.claude.selfStart(handle);
  await flush(30);
  assert.equal(env.claude.interrupts.length, 1);
  assert.equal(env.claude.isTurnActive(handle), false);
});

test('an expired login stops at the first failure and says how to sign in', async (t) => {
  const message = 'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'codex');
  send(env, taskId, '开工', 'm1');
  await waitFor(() => env.codex.sent.length === 1, 'first turn');
  const { handle, turnId } = env.codex.sent[0]!;
  await flush();
  env.codex.emitNorm({
    sessionId: handle.sessionId,
    backend: 'codex',
    turnId,
    at: 2_000,
    type: 'error',
    kind: 'backend',
    message,
    retryable: false,
  });
  env.codex.finish(handle, 'error');
  await flush(30);
  assert.equal(env.codex.sent.length, 1, 'no automatic retry');
  const seat = env.store.tasks.getSeat(taskId, leadId)!;
  assert.equal(seat.runtime, 'failed');
  assert.match(seat.statusReason ?? '', /需要重新登录.*codex login/);
  assert.equal(classifyFailure('HTTP 503 service unavailable'), 'transient');
  assert.equal(classifyFailure('usage limit reached, log in again later'), 'quota');
});
