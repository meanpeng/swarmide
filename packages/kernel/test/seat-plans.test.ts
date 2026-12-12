import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  currentStepIndex,
  shortStepTitle,
  type AssignmentId,
  type BoardSeq,
  type EventName,
  type PlanEntry,
  type PlanStepView,
  type RpcEvents,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import type { KernelEvents } from '../src/util/kernel-events';
import { Store } from '../src/db/store';
import { Coordinator } from '../src/orchestrator/coordinator';
import { SeatPlans } from '../src/orchestrator/seat-plans';
import { newId } from '../src/util/ids';
import { WorktreeManager } from '../src/worktree/manager';
import { FlowAdapter, hireSeats } from './helpers/flow';

function makeTimedEnv(dbPath = ':memory:') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-seat-plans-'));
  let nowMs = 1_000;
  const store = new Store(dbPath);
  const claude = new FlowAdapter('claude-code', 'native');
  const codex = new FlowAdapter('codex', 'native');
  const agy = new FlowAdapter('antigravity', 'native');
  const worktrees = new WorktreeManager(store, { worktreeRoot: path.join(tmpDir, 'wt'), now: () => nowMs });
  const orch = new Coordinator(store, { 'claude-code': claude, codex, antigravity: agy }, worktrees, null, {
    now: () => nowMs,
    experienceMirrorEnabled: false,
  });
  const emitted: { event: EventName; payload: KernelEvents[EventName] }[] = [];
  orch.onEvent((event, payload) => emitted.push({ event, payload }));
  return {
    store,
    orch,
    claude,
    codex,
    agy,
    emitted,
    tmpDir,
    dbPath,
    get now() {
      return nowMs;
    },
    setNow(v: number) {
      nowMs = v;
    },
    async cleanup(removeDir = true) {
      await orch.shutdown();
      store.close();
      if (removeDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function waitFor(pred: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const flushMicrotasks = () => new Promise<void>((r) => setImmediate(r));

function seatPlanEvents(emitted: { event: EventName; payload: KernelEvents[EventName] }[], seatId?: SeatId) {
  return emitted
    .filter((e): e is { event: 'seatPlan/updated'; payload: RpcEvents['seatPlan/updated'] } => e.event === 'seatPlan/updated')
    .map((e) => e.payload)
    .filter((p) => seatId === undefined || p.seatId === seatId);
}

test('shared plan helpers: currentStepIndex and shortStepTitle', () => {
  assert.equal(currentStepIndex([]), -1);
  const mk = (key: string, status: PlanStepView['status']): PlanStepView => ({
    key,
    title: key,
    status,
    startedAt: null,
    completedAt: null,
  });
  assert.equal(currentStepIndex([mk('a', 'completed'), mk('b', 'in_progress'), mk('c', 'pending')]), 1);
  assert.equal(currentStepIndex([mk('a', 'completed'), mk('b', 'pending'), mk('c', 'pending')]), 1);
  assert.equal(currentStepIndex([mk('a', 'completed'), mk('b', 'completed')]), 1);
  assert.equal(shortStepTitle('阶段一：调研与设计方案'), '阶段一');
  assert.equal(shortStepTitle('Stage 2 - Implement API'), 'Stage 2');
  assert.equal(shortStepTitle('这是一个非常非常长的阶段名称需要截断'), '这是一个非常非常长的阶段名称需…');
  assert.equal(shortStepTitle('这是一个非常非常长的阶段名称需要截断').length, 16);
});

test('SeatPlans deduplication, timestamps, clamps, empty-ignore, and board noise suppression', async () => {
  const env = makeTimedEnv();
  try {
    const { task } = await env.orch.createTask({
      title: 'Plan dedup',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt', effort: null },
      permission: 'ask',
    });
    const leadSeatId = task.leadSeatId;
    env.orch.sendMessage({ taskId: task.id, text: 'start', mentions: [], focusSeatId: null, clientMessageId: 'm1' });
    await waitFor(() => env.codex.sent.length === 1, 'lead turn started');
    const leadHandle = env.codex.sent[0]!.handle;

    env.setNow(1_000);
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 500,
      entries: [
        { content: '1. 调研代码', status: 'in_progress' },
        { content: '2. 实现功能', status: 'pending' },
      ],
    });
    assert.equal(seatPlanEvents(env.emitted, leadSeatId).length, 1);

    // Semantically identical emission + extra whitespace does NOT emit or write DB
    const seqBeforeDup = env.store.board.headSeq(task.id);
    env.setNow(1_500);
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 600,
      entries: [
        { content: ' 1.  调研代码 ', status: 'in_progress' },
        { content: '2. 实现功能', status: 'pending' },
      ],
    });
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 650,
      entries: [],
    });
    assert.equal(env.store.board.headSeq(task.id), seqBeforeDup);
    assert.equal(seatPlanEvents(env.emitted, leadSeatId).length, 1);

    // Transition timestamps carry across updates
    env.setNow(2_000);
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 700,
      entries: [
        { content: '1. 调研代码', status: 'completed' },
        { content: '2. 实现功能', status: 'in_progress' },
      ],
    });
    env.setNow(2_500);
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 800,
      entries: [
        { content: '1. 调研代码', status: 'completed' },
        { content: '2. 实现功能', status: 'in_progress' },
        { content: 'x'.repeat(240), status: 'pending' },
        ...Array.from({ length: 35 }, (_, i): PlanEntry => ({ content: `extra ${i}`, status: 'pending' })),
      ],
    });
    const latest = seatPlanEvents(env.emitted, leadSeatId).at(-1)!.plan!;
    assert.equal(latest.steps.length, 30);
    assert.equal(latest.steps[0]!.startedAt, 1_000);
    assert.equal(latest.steps[0]!.completedAt, 2_000);
    assert.equal(latest.steps[1]!.startedAt, 2_000);
    assert.equal(latest.steps[1]!.completedAt, null);
    assert.equal(latest.steps[2]!.title.length, 200);

    // seat_plan never emits board/appended or engine/event(plan), and is hidden from default board_read
    assert.equal(
      env.emitted.some((e) => {
        if (e.event !== 'board/appended') return false;
        const ev = (e.payload as RpcEvents['board/appended']).event;
        return ev.kind === 'system' && (ev.payload as { type?: unknown } | null)?.type === 'seat_plan';
      }),
      false,
    );
    assert.equal(
      env.emitted.some((e) => e.event === 'engine/event' && (e.payload as { event: { type: string } }).event.type === 'plan'),
      false,
    );
    const readRes = (await env.orch.handleMcpTool({ taskId: task.id, seatId: leadSeatId, role: 'lead' }, 'board_read', {
      includeSystem: false,
    })) as { events: { type?: string }[] };
    assert.equal(
      readRes.events.some((e) => e.type === 'seat_plan'),
      false,
    );
    assert.equal(
      env.store.board.page(task.id, undefined, 200).some((e) => (e.payload as { type?: unknown } | null)?.type === 'seat_plan'),
      false,
      'plans live in seat_plans, never on the board',
    );
    assert.equal(env.store.seatPlans.list(task.id).length, 1);
    env.codex.finish(leadHandle, 'end_turn');
  } finally {
    await env.cleanup();
  }
});

test('SeatPlans lead @member matching, duplicate keys, rename seatId carry-over, and no-@ plan', async () => {
  const env = makeTimedEnv();
  try {
    const { task } = await env.orch.createTask({
      title: 'Mention & Rename',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt', effort: null },
      permission: 'full_access',
    });
    const leadSeatId = task.leadSeatId;
    const [dev, devLead] = await hireSeats(env.orch, task.id, leadSeatId, [
      { handle: '研发', access: 'read', backend: 'codex', modelId: 'gpt' },
      { handle: '研发组长', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
    ]);

    env.orch.sendMessage({ taskId: task.id, text: 'plan', mentions: [], focusSeatId: null, clientMessageId: 'r1' });
    await waitFor(() => env.codex.sent.length === 1, 'lead turn started');
    const leadHandle = env.codex.sent[0]!.handle;

    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 100,
      entries: [
        { content: '1. 派给@研发组长 与 @研发 完成核心设计 (@外部)', status: 'in_progress' },
        { content: '2. 核心设计', status: 'pending' },
        { content: '3. 核心设计', status: 'pending' },
      ],
    });
    let plan = env.orch.getTaskSnapshot(task.id).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.deepEqual(
      plan.steps[0]!.members?.map((m) => [m.seatId, m.label]),
      [
        [devLead!.id, '研发组长'],
        [dev!.id, '研发'],
        [null, '外部'],
      ],
    );
    assert.equal(plan.steps[0]!.title.includes('@'), false);
    assert.deepEqual(plan.steps.map((s) => s.key).slice(1), ['核心设计', '核心设计#2']);

    // Rename @研发 -> @后端研发: touch updates live label immediately
    await env.orch.rosterService.renameSeat(task.id, dev!.id, '后端研发');
    await flushMicrotasks();
    plan = env.orch.getTaskSnapshot(task.id).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.equal(plan.steps[0]!.members?.find((m) => m.seatId === dev!.id)?.label, '后端研发');

    // Subsequent lead plan still using OLD handle @研发 inherits seatId via key
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 200,
      entries: [{ content: '1. 派给@研发组长 与 @研发 完成核心设计 (@外部)', status: 'completed' }],
    });
    plan = env.orch.getTaskSnapshot(task.id).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.equal(plan.steps[0]!.members?.find((m) => m.label === '后端研发')?.seatId, dev!.id);

    // Lead plan with zero @mentions clears members cleanly
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 300,
      entries: [{ content: '1. 纯文本汇总报告', status: 'in_progress' }],
    });
    plan = env.orch.getTaskSnapshot(task.id).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.equal(plan.steps[0]!.members, undefined);
    assert.equal(plan.stale, false);
    env.codex.finish(leadHandle, 'end_turn');
  } finally {
    await env.cleanup();
  }
});

test('SeatPlans multi-stage member state isolation (Stage 1 -> Stage 2 not falsely done)', async () => {
  const env = makeTimedEnv();
  try {
    const { task } = await env.orch.createTask({
      title: 'Multi-stage isolation',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt', effort: null },
      permission: 'full_access',
    });
    const leadSeatId = task.leadSeatId;
    const [dev] = await hireSeats(env.orch, task.id, leadSeatId, [
      { handle: '研发', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
    ]);
    env.orch.sendMessage({ taskId: task.id, text: 'start', mentions: [], focusSeatId: null, clientMessageId: 'ms1' });
    await waitFor(() => env.codex.sent.length === 1, 'lead turn started');
    const leadHandle = env.codex.sent[0]!.handle;

    // t=1000: Stage 1 in_progress, Stage 2 pending
    env.setNow(1_000);
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 100,
      entries: [
        { content: '阶段1：@研发 实现接口', status: 'in_progress' },
        { content: '阶段2：@研发 补齐测试', status: 'pending' },
      ],
    });
    env.codex.finish(leadHandle, 'end_turn');

    // t=2000: @研发 completes Stage 1 turn + accepted assignment at t=2000
    env.setNow(2_000);
    env.orch.sendMessage({ taskId: task.id, text: '做阶段1', mentions: [], focusSeatId: dev!.id, clientMessageId: 'ms2' });
    await waitFor(() => env.claude.sent.length === 1, 'dev turn 1 started');
    env.claude.finish(env.claude.sent[0]!.handle, 'end_turn');
    await waitFor(() => env.store.tasks.getSeat(task.id, dev!.id)?.runtime === 'idle', 'dev turn 1 idle');
    env.store.workflow.insertAssignment({
      title: '测试交付',
      id: newId('asg') as AssignmentId,
      taskId: task.id,
      seatId: dev!.id,
      brief: 'stage 1',
      deliverySha: 'no-git-commit',
      state: 'accepted',
      reviewRound: 0,
      checkerSeatIds: [],
      createdAt: 1_500,
      updatedAt: 2_000,
    });

    // t=3000: Lead advances Stage 1 -> completed, Stage 2 -> in_progress
    env.setNow(3_000);
    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 300,
      entries: [
        { content: '阶段1：@研发 实现接口', status: 'completed' },
        { content: '阶段2：@研发 补齐测试', status: 'in_progress' },
      ],
    });
    let leadPlan = env.orch.getTaskSnapshot(task.id).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.equal(leadPlan.steps[0]!.members![0]!.state, 'done');
    assert.equal(leadPlan.steps[1]!.startedAt, 3_000);
    assert.equal(leadPlan.steps[1]!.members![0]!.state, 'pending', 'Stage 1 endedAt/acceptedAt=2000 < Stage 2 startedAt=3000');

    // @研发 starts Stage 2 turn -> becomes running
    env.setNow(3_500);
    env.orch.sendMessage({ taskId: task.id, text: '做阶段2', mentions: [], focusSeatId: dev!.id, clientMessageId: 'ms3' });
    await waitFor(() => env.claude.sent.length === 2, 'dev turn 2 started');
    await flushMicrotasks();
    leadPlan = env.orch.getTaskSnapshot(task.id).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.equal(leadPlan.steps[1]!.members![0]!.state, 'running');

    // t=4000: @研发 finishes Stage 2 turn -> becomes done
    env.setNow(4_000);
    env.claude.finish(env.claude.sent[1]!.handle, 'end_turn');
    await waitFor(() => env.store.tasks.getSeat(task.id, dev!.id)?.runtime === 'idle', 'dev turn 2 idle');
    await flushMicrotasks();
    leadPlan = env.orch.getTaskSnapshot(task.id).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.equal(leadPlan.steps[1]!.members![0]!.state, 'done');
  } finally {
    await env.cleanup();
  }
});

test('SeatPlans member stale, late plan after turn_end, dismissed member states, and restart lazy load', async () => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-plan-restart-'));
  const dbPath = path.join(dbDir, 'plan.sqlite');
  const env = makeTimedEnv(dbPath);
  let taskId!: TaskId;
  let leadSeatId!: SeatId;
  let devId!: SeatId;
  let droppedId!: SeatId;
  let headBeforeClose: BoardSeq | null = null;

  try {
    const created = await env.orch.createTask({
      title: 'Stale + Lazy + Dismissed',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt', effort: null },
      permission: 'full_access',
    });
    taskId = created.task.id;
    leadSeatId = created.task.leadSeatId;
    const [dev, dropped] = await hireSeats(env.orch, taskId, leadSeatId, [
      { handle: '研发', access: 'read', backend: 'antigravity', modelId: 'm' },
      { handle: '待辞退', access: 'read', backend: 'claude-code', modelId: 'm' },
    ]);
    devId = dev!.id;
    droppedId = dropped!.id;

    // Lead opens session and finishes turn first, then emits plan AFTER turn_end on live non-closing session
    env.setNow(1_000);
    env.orch.sendMessage({ taskId, text: 'lead start', mentions: [], focusSeatId: null, clientMessageId: 'd1' });
    await waitFor(() => env.codex.sent.length === 1, 'lead sent');
    const leadHandle = env.codex.sent[0]!.handle;
    env.codex.finish(leadHandle, 'end_turn');
    await waitFor(() => env.store.tasks.getSeat(taskId, leadSeatId)?.runtime === 'idle', 'lead idle');

    env.codex.emitEvent({
      type: 'plan',
      sessionId: leadHandle.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 900,
      entries: [{ content: '协同：@研发 与 @待辞退', status: 'in_progress' }],
    });
    assert.equal(seatPlanEvents(env.emitted, leadSeatId).length, 1, 'plan accepted after turn_end on open session');

    // Member receives assignment A at t=500, emits plan at t=1000, receives assignment B at t=2000 -> stale=true, fresh plan at t=3000 -> stale=false
    env.store.workflow.insertAssignment({
      title: '测试交付',
      id: newId('asg') as AssignmentId,
      taskId,
      seatId: devId,
      brief: 'first assignment A',
      deliverySha: 'no-git-commit',
      state: 'accepted',
      reviewRound: 0,
      checkerSeatIds: [],
      createdAt: 500,
      updatedAt: 900,
    });
    env.orch.sendMessage({ taskId, text: 'dev start', mentions: [], focusSeatId: devId, clientMessageId: 'd2' });
    await waitFor(() => env.agy.sent.length === 1, 'agy dev started');
    const devHandle = env.agy.sent[0]!.handle;
    env.agy.emitEvent({
      type: 'plan',
      sessionId: devHandle.sessionId,
      backend: 'antigravity',
      turnId: env.agy.sent[0]!.turnId,
      at: 950,
      entries: [{ content: '成员步骤A', status: 'in_progress' }],
    });
    env.agy.finish(devHandle, 'end_turn');
    await waitFor(() => env.store.tasks.getSeat(taskId, devId)?.runtime === 'idle', 'agy dev idle');

    let devPlan = env.orch.getTaskSnapshot(taskId).seatPlans!.find((p) => p.seatId === devId)!;
    assert.equal(devPlan.stale, false, 'A.createdAt(500) < P.updatedAt(1000)');
    assert.equal(devPlan.steps[0]!.members, undefined, 'member plan must never populate members');

    env.setNow(2_000);
    env.store.workflow.insertAssignment({
      title: '测试交付',
      id: newId('asg') as AssignmentId,
      taskId,
      seatId: devId,
      brief: 'second assignment B',
      deliverySha: 'no-git-commit',
      state: 'accepted',
      reviewRound: 0,
      checkerSeatIds: [],
      createdAt: 2_000,
      updatedAt: 2_000,
    });
    env.orch.seatPlans.touch(taskId);
    await flushMicrotasks();
    devPlan = env.orch.getTaskSnapshot(taskId).seatPlans!.find((p) => p.seatId === devId)!;
    assert.equal(devPlan.stale, true, 'latest assignment B.createdAt(2000) > P.updatedAt(1000)');

    env.setNow(3_000);
    env.agy.emitEvent({
      type: 'plan',
      sessionId: devHandle.sessionId,
      backend: 'antigravity',
      turnId: env.agy.sent[0]!.turnId,
      at: 960,
      entries: [{ content: '成员步骤A', status: 'in_progress' }],
    });
    devPlan = env.orch.getTaskSnapshot(taskId).seatPlans!.find((p) => p.seatId === devId)!;
    assert.equal(devPlan.stale, false, 'identical steps re-emitted after stale assignment clears stale');

    // Member @待辞退 also had its own plan, has NO accepted delivery
    env.orch.sendMessage({ taskId, text: 'dropped start', mentions: [], focusSeatId: droppedId, clientMessageId: 'd3' });
    await waitFor(() => env.claude.sent.length === 1, 'claude dropped started');
    const dropHandle = env.claude.sent[0]!.handle;
    env.claude.emitEvent({
      type: 'plan',
      sessionId: dropHandle.sessionId,
      backend: 'claude-code',
      turnId: env.claude.sent[0]!.turnId,
      at: 970,
      entries: [{ content: '临时步骤', status: 'pending' }],
    });
    env.claude.finish(dropHandle, 'end_turn');
    await waitFor(() => env.store.tasks.getSeat(taskId, droppedId)?.runtime === 'idle', 'claude dropped idle');

    // Dismiss both members: @研发 has accepted assignment -> done; @待辞退 has none -> pending & own plan nullified
    await env.orch.rosterService.dismissSeat(taskId, devId, false);
    await env.orch.rosterService.dismissSeat(taskId, droppedId, false);
    await flushMicrotasks();
    const leadPlan = env.orch.getTaskSnapshot(taskId).seatPlans!.find((p) => p.seatId === leadSeatId)!;
    assert.equal(leadPlan.steps[0]!.members!.find((m) => m.seatId === devId)?.state, 'done');
    assert.equal(leadPlan.steps[0]!.members!.find((m) => m.seatId === droppedId)?.state, 'pending');
    assert.equal(seatPlanEvents(env.emitted, droppedId).at(-1)!.plan, null);
    assert.equal(
      env.orch.getTaskSnapshot(taskId).seatPlans!.some((p) => p.seatId === droppedId),
      false,
    );
  } finally {
    await env.orch.shutdown();
    headBeforeClose = env.store.board.headSeq(taskId);
    env.store.close();
    fs.rmSync(env.tmpDir, { recursive: true, force: true });
  }

  // Restart lazy load from same SQLite DB: read-only, zero new board_events written
  const env2 = makeTimedEnv(dbPath);
  try {
    assert.equal(env2.store.board.headSeq(taskId), headBeforeClose);
    const snap = env2.orch.getTaskSnapshot(taskId);
    assert.equal(snap.seatPlans?.length, 1, 'only active lead seat plan remains');
    assert.equal(snap.seatPlans![0]!.seatId, leadSeatId);
    assert.equal(snap.seatPlans![0]!.steps[0]!.members!.find((m) => m.seatId === devId)?.state, 'done');
    assert.equal(env2.store.board.headSeq(taskId), headBeforeClose, 'restart lazy load must not write SQLite');
  } finally {
    await env2.cleanup();
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});

test('SeatPlans explicit clear survives restart and 15+ seat_plan events do not crowd out summaryRelayText', async () => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-plan-relay-'));
  const dbPath = path.join(dbDir, 'relay.sqlite');
  const env = makeTimedEnv(dbPath);
  let taskId!: TaskId;
  let leadSeatId!: SeatId;
  try {
    const created = await env.orch.createTask({
      title: 'Relay + Clear',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'gpt', effort: null },
      permission: 'full_access',
    });
    taskId = created.task.id;
    leadSeatId = created.task.leadSeatId;
    env.orch.sendMessage({ taskId, text: '真实任务目标：不能被计划挤出摘要', mentions: [], focusSeatId: null, clientMessageId: 'rc1' });
    await waitFor(() => env.codex.sent.length === 1, 'lead turn 1');
    const h1 = env.codex.sent[0]!.handle;

    // Emit 15 distinct seat_plan updates (> 12 limit of summaryRelayText)
    for (let i = 1; i <= 15; i += 1) {
      env.setNow(1_000 + i * 10);
      env.codex.emitEvent({
        type: 'plan',
        sessionId: h1.sessionId,
        backend: 'codex',
        turnId: env.codex.sent[0]!.turnId,
        at: 100 + i,
        entries: [{ content: `步骤 ${i}`, status: 'in_progress' }],
      });
    }
    env.codex.finish(h1, 'end_turn');
    await waitFor(() => env.store.tasks.getSeat(taskId, leadSeatId)?.runtime === 'idle', 'lead turn 1 idle');

    // Explicit clear removes plan from snapshot and persists steps: []
    env.codex.emitEvent({
      type: 'plan',
      sessionId: h1.sessionId,
      backend: 'codex',
      turnId: env.codex.sent[0]!.turnId,
      at: 500,
      entries: [],
      clear: true,
    });
    assert.equal(env.orch.getTaskSnapshot(taskId).seatPlans?.length, 0);

    // Drop active handle and simulate native resume failure -> restore_failed -> summaryRelayText must preserve real event
    await env.orch.sessions.dropSeatSession(env.store.tasks.getSeat(taskId, leadSeatId)!);
    const origOpen = env.codex.open.bind(env.codex);
    let rejectOnce = true;
    env.codex.open = async (opts) => {
      if (rejectOnce && opts.resumeNativeId) {
        rejectOnce = false;
        throw new Error('resume expired');
      }
      return origOpen(opts);
    };
    env.orch.sendMessage({ taskId, text: '继续执行', mentions: [], focusSeatId: null, clientMessageId: 'rc2' });
    await waitFor(() => env.codex.sent.length === 2, 'lead turn 2 with summary relay');
    assert.match(env.codex.sent[1]!.input.text, /真实任务目标：不能被计划挤出摘要/);
    env.codex.finish(env.codex.sent[1]!.handle, 'end_turn');
  } finally {
    await env.orch.shutdown();
    env.store.close();
    fs.rmSync(env.tmpDir, { recursive: true, force: true });
  }

  const env2 = makeTimedEnv(dbPath);
  try {
    assert.equal(env2.orch.getTaskSnapshot(taskId).seatPlans?.length, 0, 'explicit clear stays empty across restart');
  } finally {
    await env2.cleanup();
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
});

test('rollback clears plan subscribers even when the projection cache is cold', async (t) => {
  const env = makeTimedEnv();
  t.after(() => env.cleanup());
  const { task } = await env.orch.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const seatId = task.leadSeatId;
  env.orch.seatPlans.onPlanEvent(task.id, seatId, [{ content: '计划', status: 'in_progress' }]);
  const coldProjection = new SeatPlans(env.orch['ctx']);
  const cleared = env.store.tx(() => env.store.seatPlans.deleteTask(task.id));
  assert.deepEqual(cleared, [seatId]);
  coldProjection.clearTask(task.id, cleared);
  assert.deepEqual(coldProjection.forTask(task.id), []);
  assert.deepEqual(seatPlanEvents(env.emitted, seatId).at(-1), { taskId: task.id, seatId, plan: null });
});
