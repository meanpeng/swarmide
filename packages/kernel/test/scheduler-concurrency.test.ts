import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TaskId } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import {
  DEFAULT_MAX_GLOBAL_CONCURRENT,
  DEFAULT_MAX_PER_BACKEND_CONCURRENT,
  resolveConcurrencyLimit,
} from '../src/orchestrator/mailbox/mailbox-scheduler';
import { Coordinator as Orchestrator } from '../src/orchestrator/coordinator';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { buildSystemPrompt } from '../src/orchestrator/prompts';
import { toolsForRole } from '../src/mcp/tools';
import { waitFor } from './helpers/adapters';
import { flush, hireSeats, makeEnv, makeFakeAdapters, newTask, send } from './helpers/flow';
import { dig } from './helpers/json';

test('resolveConcurrencyLimit honors explicit > valid positive env > fallback', () => {
  assert.equal(DEFAULT_MAX_GLOBAL_CONCURRENT, 4);
  assert.equal(DEFAULT_MAX_PER_BACKEND_CONCURRENT, 3);
  assert.equal(resolveConcurrencyLimit(undefined, 'SWARMIDE_MAX_GLOBAL_CONCURRENT', 4, { SWARMIDE_MAX_GLOBAL_CONCURRENT: '6' }), 6);
  assert.equal(resolveConcurrencyLimit(2, 'SWARMIDE_MAX_GLOBAL_CONCURRENT', 4, { SWARMIDE_MAX_GLOBAL_CONCURRENT: '6' }), 2);
  for (const bad of ['', '0', '-3', '2.5', '4px', 'NaN'])
    assert.equal(resolveConcurrencyLimit(undefined, 'SWARMIDE_MAX_GLOBAL_CONCURRENT', 4, { SWARMIDE_MAX_GLOBAL_CONCURRENT: bad }), 4);
});

test('default member limits (4 global / 3 per-backend), dedicated per-backend lead slot & cross-task lead cap', async () => {
  const prevG = process.env.SWARMIDE_MAX_GLOBAL_CONCURRENT,
    prevB = process.env.SWARMIDE_MAX_PER_BACKEND_CONCURRENT;
  delete process.env.SWARMIDE_MAX_GLOBAL_CONCURRENT;
  delete process.env.SWARMIDE_MAX_PER_BACKEND_CONCURRENT;
  const env = makeEnv({ maxGlobal: 4, maxPerBackend: 3 });
  try {
    const snap = await env.orch.createTask({
      title: '并发',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'm', effort: null },
      permission: 'ask',
    });
    const taskId = snap.task.id,
      leadId = snap.task.leadSeatId;
    const seats = await hireSeats(env.orch, taskId, leadId, [
      { handle: '甲', access: 'read', backend: 'claude-code', modelId: 'm' },
      { handle: '乙', access: 'read', backend: 'claude-code', modelId: 'm' },
      { handle: '丙', access: 'read', backend: 'claude-code', modelId: 'm' },
      { handle: '丁', access: 'read', backend: 'claude-code', modelId: 'm' },
      { handle: '戊', access: 'read', backend: 'codex', modelId: 'm' },
      { handle: '己', access: 'read', backend: 'codex', modelId: 'm' },
    ]);
    await waitFor(() => env.claude.sent.length === 1, 'lead approval');
    env.claude.finish(env.claude.sent[0]!.handle);

    seats.forEach((s, i) =>
      env.orch.sendMessage({
        taskId,
        text: `@${s.handle} 做${i + 1}`,
        mentions: [{ seatId: s.id, handle: s.handle, start: 0, end: s.handle.length + 1 }],
        focusSeatId: null,
        clientMessageId: `d${i}`,
      }),
    );
    await waitFor(() => env.claude.sent.length === 4 && env.codex.sent.length === 1, '3 claude + 1 codex');
    assert.equal(env.store.tasks.getSeat(taskId, seats[3]!.id)!.runtime, 'queued');
    assert.equal(env.store.tasks.getSeat(taskId, seats[5]!.id)!.runtime, 'queued');

    // Lead responds immediately using dedicated slot despite full member pool
    env.orch.sendMessage({ taskId, text: '主控汇报', mentions: [], focusSeatId: null, clientMessageId: 'lp' });
    await waitFor(() => env.claude.sent.length === 5, 'lead immediate');
    assert.equal(env.store.tasks.getSeat(taskId, leadId)!.runtime, 'running');

    // Cross-task same-backend leads run concurrently up to maxPerBackend (3); 4th waits on lead slot
    const tB = await env.orch.createTask({
      title: 'B',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'm', effort: null },
      permission: 'ask',
    });
    const tC = await env.orch.createTask({
      title: 'C',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    });
    const tD = await env.orch.createTask({
      title: 'D',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'm', effort: null },
      permission: 'ask',
    });
    const tE = await env.orch.createTask({
      title: 'E',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'm', effort: null },
      permission: 'ask',
    });
    env.orch.sendMessage({ taskId: tB.task.id, text: 'B问', mentions: [], focusSeatId: null, clientMessageId: 'lb' });
    env.orch.sendMessage({ taskId: tC.task.id, text: 'C问', mentions: [], focusSeatId: null, clientMessageId: 'lc' });
    env.orch.sendMessage({ taskId: tD.task.id, text: 'D问', mentions: [], focusSeatId: null, clientMessageId: 'ld' });
    env.orch.sendMessage({ taskId: tE.task.id, text: 'E问', mentions: [], focusSeatId: null, clientMessageId: 'le' });
    await waitFor(() => env.claude.sent.length === 7 && env.codex.sent.length === 2, '3 claude leads + 1 codex lead run concurrently');
    assert.equal(env.store.tasks.getSeat(tB.task.id, tB.task.leadSeatId)!.runtime, 'running');
    assert.equal(env.store.tasks.getSeat(tC.task.id, tC.task.leadSeatId)!.runtime, 'running');
    assert.equal(env.store.tasks.getSeat(tD.task.id, tD.task.leadSeatId)!.runtime, 'running');
    assert.equal(env.store.tasks.getSeat(tE.task.id, tE.task.leadSeatId)!.runtime, 'queued');

    // Lead prompt & propose_staffing schema include Chinese handle + context hygiene guidance
    const leadPrompt = buildSystemPrompt(snap.task, env.store.tasks.getSeat(taskId, leadId)!);
    assert.match(leadPrompt, /主理原则：/);
    assert.match(JSON.stringify(toolsForRole('lead').find((t) => t.name === 'assign')!.inputSchema), /reset for unrelated work/);
    const handleDescription = dig(
      toolsForRole('lead').find((t) => t.name === 'propose_staffing')?.inputSchema,
      'properties',
      'rows',
      'items',
      'properties',
      'handle',
      'description',
    );
    assert.match(String(handleDescription ?? ''), /中文/);
  } finally {
    if (prevG === undefined) delete process.env.SWARMIDE_MAX_GLOBAL_CONCURRENT;
    else process.env.SWARMIDE_MAX_GLOBAL_CONCURRENT = prevG;
    if (prevB === undefined) delete process.env.SWARMIDE_MAX_PER_BACKEND_CONCURRENT;
    else process.env.SWARMIDE_MAX_PER_BACKEND_CONCURRENT = prevB;
    await env.cleanup();
  }
});

test('a running lead leaves the full global and same-backend member capacity available', async (t) => {
  const env = makeEnv({ maxGlobal: 2, maxPerBackend: 1 });
  t.after(() => env.cleanup());

  const { taskId, leadId } = await newTask(env, 'claude-code');
  const seats = await hireSeats(env.orch, taskId, leadId, [
    { handle: '同后端', access: 'read', backend: 'claude-code', modelId: 'm' },
    { handle: '另一后端', access: 'read', backend: 'codex', modelId: 'm' },
  ]);
  const leadSeat = () => env.store.tasks.getSeat(taskId, leadId)!;
  await waitFor(() => env.claude.sent.some(({ handle }) => handle.sessionId === leadSeat().currentSessionId), 'staffing notification turn');
  const staffingTurn = env.claude.sent.find(({ handle }) => handle.sessionId === leadSeat().currentSessionId)!;
  env.claude.finish(staffingTurn.handle);
  await waitFor(() => leadSeat().runtime === 'idle', 'staffing turn finished');

  const leadRequest = '主控先启动并保持运行';
  send(env, taskId, leadRequest, 'lead-first');
  const requestedTurn = () =>
    env.claude.sent.find(({ handle, input }) => handle.sessionId === leadSeat().currentSessionId && input.text.includes(leadRequest));
  await waitFor(() => requestedTurn() !== undefined && leadSeat().runtime === 'running', 'requested lead turn is running');
  assert.notEqual(requestedTurn()!.turnId, staffingTurn.turnId);

  for (const seat of seats) {
    send(env, taskId, `@${seat.handle} 执行成员任务`, `member-${seat.id}`, {
      mentions: [{ seatId: seat.id, handle: seat.handle, start: 0, end: seat.handle.length + 1 }],
    });
  }
  await waitFor(
    () =>
      seats.every((seat) => {
        const current = env.store.tasks.getSeat(taskId, seat.id)!;
        const adapter = seat.model.backend === 'claude-code' ? env.claude : env.codex;
        return (
          current.runtime === 'running' &&
          adapter.sent.some(({ handle, input }) => handle.sessionId === current.currentSessionId && input.text.includes('执行成员任务'))
        );
      }),
    'both member requests run while the lead holds its slot',
  );
  assert.equal(leadSeat().runtime, 'running');
});

test('concurrencySettings RPC updates limits live, wakes queued members, persists across restart, and rejects invalid values', async (t) => {
  const env = makeEnv({ maxGlobal: 2, maxPerBackend: 1 });
  t.after(() => env.cleanup());
  const rpc = new RpcDispatcher(env.orch);

  assert.deepEqual(await rpc.call('concurrencySettings/get', {}), { maxGlobalConcurrent: 2, maxPerBackendConcurrent: 1 });
  await assert.rejects(() => rpc.call('concurrencySettings/set', { maxPerBackendConcurrent: 0 }), /1–20/);
  await assert.rejects(() => rpc.call('concurrencySettings/set', { maxGlobalConcurrent: 21 }), /1–20/);
  await assert.rejects(() => rpc.call('concurrencySettings/set', { maxPerBackendConcurrent: 2.5 }), /1–20/);

  const { taskId, leadId } = await newTask(env, 'claude-code');
  const seats = await hireSeats(env.orch, taskId, leadId, [
    { handle: '甲', access: 'read', backend: 'codex', modelId: 'm' },
    { handle: '乙', access: 'read', backend: 'codex', modelId: 'm' },
    { handle: '丙', access: 'read', backend: 'codex', modelId: 'm' },
  ]);
  await waitFor(() => env.claude.sent.length === 1, 'lead hiring turn');
  env.claude.finish(env.claude.sent[0]!.handle);

  seats.forEach((s, i) =>
    send(env, taskId, `@${s.handle} 做${i + 1}`, `m-${i}`, {
      mentions: [{ seatId: s.id, handle: s.handle, start: 0, end: s.handle.length + 1 }],
    }),
  );
  await waitFor(() => env.codex.sent.length === 1, 'only 1 codex member starts under limit 1');
  assert.equal(env.store.tasks.getSeat(taskId, seats[1]!.id)!.runtime, 'queued');
  assert.equal(env.store.tasks.getSeat(taskId, seats[2]!.id)!.runtime, 'queued');

  // Raising limits dynamically wakes both queued members immediately
  const updated = await rpc.call('concurrencySettings/set', { maxGlobalConcurrent: 6, maxPerBackendConcurrent: 5 });
  assert.deepEqual(updated, { maxGlobalConcurrent: 6, maxPerBackendConcurrent: 5 });
  await waitFor(() => env.codex.sent.length === 3, 'queued members launch immediately after limit increase');
  for (const s of seats) assert.equal(env.store.tasks.getSeat(taskId, s.id)!.runtime, 'running');

  // Reopening an Orchestrator on the same store without explicit overrides restores saved settings
  const restarted = new Orchestrator(
    env.store,
    { 'claude-code': env.claude, codex: env.codex, antigravity: env.agy },
    env.worktrees,
    null,
    {},
  );
  assert.deepEqual(restarted.getConcurrencySettings(), { maxGlobalConcurrent: 6, maxPerBackendConcurrent: 5 });
  await restarted.shutdown();
});

async function waitForDrain(pred: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

test('drainQueue uses candidate query (skips idle seats) and single-flight coalescing', async () => {
  const adapters = makeFakeAdapters();
  adapters['claude-code'].autoFinish = false;
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    // Create 6 idle tasks (6 active idle seats)
    const tasks: TaskId[] = [];
    for (let i = 0; i < 6; i++) {
      const s = await k.orchestrator.createTask({
        title: `闲置任务 ${i}`,
        projectDir: null,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      tasks.push(s.task.id);
    }
    assert.equal(k.store.tasks.allActiveSeats().length, 6);
    assert.equal(k.store.tasks.drainCandidateSeats().length, 0, 'candidate query must return 0 when all seats are idle');

    // 1. Burst normal triggers: calling drainQueue() 8 times synchronously must coalesce into 1 microtask pass
    let drainPasses = 0;
    const origCandidates = k.store.tasks.drainCandidateSeats.bind(k.store.tasks);
    k.store.tasks.drainCandidateSeats = () => {
      drainPasses++;
      return origCandidates();
    };
    try {
      for (let i = 0; i < 8; i++) k.orchestrator.drainQueue();
      assert.equal(drainPasses, 0, 'normal drainQueue triggers must coalesce into a microtask rather than scanning synchronously');
      await Promise.resolve();
      assert.equal(drainPasses, 1, '8 synchronous drainQueue triggers must coalesce into exactly 1 drain pass');

      // 2. Burst real sendMessage requests across 3 tasks in the same turn coalesce into 1 drain pass
      drainPasses = 0;
      k.orchestrator.sendMessage({ taskId: tasks[0]!, text: '唤醒 0', mentions: [], focusSeatId: null, clientMessageId: 'drain-burst-0' });
      k.orchestrator.sendMessage({ taskId: tasks[1]!, text: '唤醒 1', mentions: [], focusSeatId: null, clientMessageId: 'drain-burst-1' });
      k.orchestrator.sendMessage({ taskId: tasks[2]!, text: '唤醒 2', mentions: [], focusSeatId: null, clientMessageId: 'drain-burst-2' });
      assert.equal(drainPasses, 0, 'burst sendMessage calls must defer drain to one microtask pass');
      await waitForDrain(() => adapters['claude-code'].sent.length === 3, 'all 3 tasks started');
      await flush();
      assert.equal(adapters['claude-code'].sent.length, 3, 'must launch each target seat once');
      assert.equal(drainPasses, 1, `3 burst sendMessage triggers must coalesce into 1 pass, got ${drainPasses}`);
    } finally {
      k.store.tasks.drainCandidateSeats = origCandidates;
    }
  } finally {
    await k.close();
  }
});
