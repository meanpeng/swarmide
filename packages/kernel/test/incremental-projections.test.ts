import { ASK_USER_DEFAULT_TIMEOUT_SECONDS, type TaskId, type SeatId, type RpcEvents } from '@swarmide/shared';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AbsPath, AssignmentId, EngineSession, EngineSessionId, EpochMs, EventName } from '@swarmide/shared';
import { buildAssignmentViews } from '../src/orchestrator/projections/assignment-views';
import { projectGateView } from '../src/db/gate-repo';
import { createKernel } from '../src/kernel';
import { emptyCharter } from '../src/db/store';
import { FlowAdapter, hireSeats, newTask, useEnv } from './helpers/flow';

const flushMicrotasks = async (rounds = 4): Promise<void> => {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
};

async function waitFor(pred: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`waitFor timeout: ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function projectionEvents<E extends 'taskSummary/updated' | 'assignment/updated' | 'idleRoster/updated' | 'attention/updated'>(
  emitted: Array<{ event: EventName; payload: unknown }>,
  event: E,
  taskId?: TaskId,
): RpcEvents[E][] {
  return emitted
    .filter((e) => e.event === event && (!taskId || (e.payload as { taskId?: TaskId }).taskId === taskId))
    .map((e) => e.payload as RpcEvents[E]);
}

test('ProjectionPublisher coalesces same-microtask mutations into one narrow update and suppresses no-op re-emits', async (t) => {
  const env = useEnv(t);
  const { orch, emitted } = env;
  const { taskId } = await newTask(env, 'claude-code');
  await flushMicrotasks();

  const beforeIdx = emitted.length;
  orch.renameTask(taskId, '标题 A');
  orch.renameTask(taskId, '标题 B');
  orch.renameTask(taskId, '标题 C');
  await flushMicrotasks();

  const recent = emitted.slice(beforeIdx);
  const summaries = projectionEvents(recent, 'taskSummary/updated', taskId);
  assert.equal(summaries.length, 1, '3 synchronous renames must coalesce into 1 taskSummary/updated');
  assert.equal(summaries[0]!.summary?.title, '标题 C');
  assert.equal(projectionEvents(recent, 'idleRoster/updated', taskId).length, 0, 'unrelated rename must not emit idleRoster/updated');
  assert.equal(projectionEvents(recent, 'assignment/updated', taskId).length, 0, 'unrelated rename must not emit assignment/updated');
  assert.equal(projectionEvents(recent, 'attention/updated', taskId).length, 0, 'unrelated rename must not emit attention/updated');

  // Re-applying identical title emits task/updated with updatedAt change -> let's test true no-op:
  // A user_message does not change taskSummary (updatedAt not bumped on plain appendEvent), assignments, idleRoster, or gates.
  const noopIdx = emitted.length;
  env.store.tasks.touchTask(taskId, env.store.tasks.getTask(taskId)!.updatedAt);
  const currentTask = env.store.tasks.getTask(taskId)!;
  // Trigger domain event via a harmless seat/updated with identical seat state
  const lead = env.store.tasks.getSeat(taskId, currentTask.leadSeatId)!;
  (orch as unknown as { ctx: { emit: (e: EventName, p: unknown) => void } }).ctx.emit('seat/updated', { seat: lead });
  await flushMicrotasks();

  const noopSlice = emitted.slice(noopIdx);
  assert.equal(projectionEvents(noopSlice, 'taskSummary/updated', taskId).length, 0, 'unchanged summary must not re-emit');
  assert.equal(projectionEvents(noopSlice, 'idleRoster/updated', taskId).length, 0, 'unchanged idleRoster must not re-emit');
});

test('attention/updated and GateRepo cover decision and lead lanes across full lifecycle', async (t) => {
  const env = useEnv(t);
  const { orch, store, emitted } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const memberRes = await orch.decideStaffing({
    taskId,
    proposalSeq: orch.proposeStaffing(taskId, leadId, '招聘实现成员', [
      {
        handle: '前端开发',
        charter: { ...emptyCharter(), responsibility: '实现界面' },
        model: { backend: 'claude-code', modelId: 'claude-sonnet-4-5', effort: null },
        access: 'write',
        checks: [],
      },
    ]).proposalSeq,
    decision: 'approve',
  });
  const member = memberRes.seats[0]!;
  await flushMicrotasks();

  // 1. Decision lane: the lead's own ask_user is user-owned
  const leadSeat = store.tasks.getSeat(taskId, leadId)!;
  const startDecision = emitted.length;
  const ask = orch.gates.askUser(taskId, leadSeat, {
    questions: [{ question: '需要深色模式吗？', options: ['需要', '暂不需要'] }],
    timeoutSeconds: ASK_USER_DEFAULT_TIMEOUT_SECONDS,
  });
  await flushMicrotasks();

  const afterAsk = projectionEvents(emitted.slice(startDecision), 'attention/updated', taskId);
  assert.equal(afterAsk.length, 1);
  assert.equal(afterAsk[0]!.items[0]!.id, ask.seq);
  assert.equal(afterAsk[0]!.items.length, 1);
  assert.equal(afterAsk[0]!.items[0]!.lane, 'decision');
  assert.equal(afterAsk[0]!.items[0]!.owner, 'user');
  assert.equal(afterAsk[0]!.items[0]!.source, 'gate');
  assert.equal(afterAsk[0]!.items[0]!.detail.type, 'ask_user');
  assert.equal(afterAsk[0]!.items[0]!.status, 'pending');
  assert.equal(orch.getTaskSnapshot(taskId).attention?.length, 1);
  const [pending, missing] = orch.projections.background([taskId, 'tsk_missing' as TaskId]);
  assert.deepEqual(pending!.attention, orch.getTaskSnapshot(taskId).attention);
  assert.deepEqual(missing!.attention, []);

  // Also check TaskSummary reflects pendingDecisionGates = 1
  const askSummaries = projectionEvents(emitted.slice(startDecision), 'taskSummary/updated', taskId);
  assert.equal(askSummaries.at(-1)?.summary?.todoCount, 1);
  assert.equal(afterAsk[0]!.items.filter((item) => item.countsAsTodo).length, askSummaries.at(-1)?.summary?.todoCount);
  orch.gates.answerAskUser({ taskId, gateSeq: ask.seq, answers: [{ questionIndex: 0, selectedOptions: ['需要'] }] });
  await flushMicrotasks();
  assert.deepEqual(orch.getTaskSnapshot(taskId).attention, []);

  // 2. Lead lane: a member question goes to the lead and does not count as a user todo
  const startMember = emitted.length;
  const memberAsk = orch.gates.askUser(taskId, member, {
    questions: [{ question: '按钮用哪种颜色？', options: ['蓝', '绿'] }],
    timeoutSeconds: ASK_USER_DEFAULT_TIMEOUT_SECONDS,
  });
  await flushMicrotasks();
  const afterMember = projectionEvents(emitted.slice(startMember), 'attention/updated', taskId);
  assert.equal(afterMember.length, 1);
  assert.equal(afterMember[0]!.items.length, 1);
  assert.equal(afterMember[0]!.items[0]!.lane, 'lead');
  assert.equal(afterMember[0]!.items[0]!.owner, 'lead');
  const memberSummaries = projectionEvents(emitted.slice(startMember), 'taskSummary/updated', taskId);
  assert.equal(memberSummaries.at(-1)?.summary?.todoCount ?? 0, 0);
  assert.equal(afterMember[0]!.items.filter((item) => item.countsAsTodo).length, 0);

  // Lead resolves the lead-owned ask_user gate -> pendingGateViews empties
  const startLeadResolve = emitted.length;
  const leadReceipt = orch.gates.answerAskUser(
    { taskId, gateSeq: memberAsk.seq, answers: [{ questionIndex: 0, selectedOptions: ['蓝'] }] },
    'lead',
  );
  await flushMicrotasks();

  const afterLeadResolve = projectionEvents(emitted.slice(startLeadResolve), 'attention/updated', taskId);
  assert.equal(afterLeadResolve.length, 1);
  assert.deepEqual(afterLeadResolve[0]!.items, []);
  const resolvedView = projectGateView(store.gates.getGateEvent(taskId, memberAsk.seq)!);
  assert.equal(resolvedView?.status, 'resolved');
  assert.equal(resolvedView?.receiptSeq, leadReceipt.receiptSeq);

  // 3. Cancellation status projection (ask_user cancelled)
  const cancelAsk = orch.gates.askUser(taskId, leadSeat, {
    questions: [{ question: '是否继续部署？', options: ['继续', '取消'] }],
    timeoutSeconds: ASK_USER_DEFAULT_TIMEOUT_SECONDS,
  });
  await flushMicrotasks();
  await orch.cancelAskUser({ taskId, gateSeq: cancelAsk.seq });
  await flushMicrotasks();
  const cancelledView = projectGateView(store.gates.getGateEvent(taskId, cancelAsk.seq)!);
  assert.equal(cancelledView?.status, 'cancelled');
  assert.equal(cancelledView?.lane, 'decision');
});

test('assignment/updated and idleRoster/updated emit narrow full-value updates on real transitions', async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-proj-idle-')) as AbsPath;
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));

  const env = useEnv(t);
  const { orch, emitted } = env;

  // Task 1: hire a persistent workspace member so Task 2 inherits an idle roster seat
  const t1 = await orch.createTask({
    title: '任务一',
    projectDir,
    lead: { backend: 'claude-code', modelId: 'claude-opus-4-6', effort: null },
    permission: 'auto_edit',
  });
  const prop = orch.proposeStaffing(t1.task.id, t1.task.leadSeatId, '组建常驻成员', [
    {
      handle: '后端开发',
      charter: { ...emptyCharter(), responsibility: '后端接口' },
      model: { backend: 'claude-code', modelId: 'claude-sonnet-4-5', effort: null },
      access: 'read',
      checks: [],
    },
  ]);
  const { seats: hired } = await orch.decideStaffing({ taskId: t1.task.id, proposalSeq: prop.proposalSeq, decision: 'approve' });
  const backendSeat = hired[0]!;
  await flushMicrotasks();

  // Assignment lifecycle in Task 1: assign -> assignment/updated
  const assignIdx = emitted.length;
  const leadCaller = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  await orch.handleMcpTool(leadCaller, 'assign', { title: '实现健康检查端点', seatHandle: backendSeat.handle, brief: '实现健康检查端点' });
  await flushMicrotasks();

  const assignEvents = projectionEvents(emitted.slice(assignIdx), 'assignment/updated', t1.task.id);
  assert.equal(assignEvents.length, 1);
  assert.equal(assignEvents[0]!.assignment.authorSeatId, backendSeat.id);
  assert.equal(assignEvents[0]!.assignment.title, '实现健康检查端点');

  // Task 2 in the same projectDir inherits '后端开发' as an idle roster seat
  const t2Idx = emitted.length;
  const t2 = await orch.createTask({
    title: '任务二',
    projectDir,
    lead: { backend: 'claude-code', modelId: 'claude-opus-4-6', effort: null },
    permission: 'auto_edit',
  });
  await flushMicrotasks();

  const inheritedSeat = t2.seats.find((s) => s.handle === '后端开发')!;
  assert.ok(inheritedSeat);
  const t2IdleEvents = projectionEvents(emitted.slice(t2Idx), 'idleRoster/updated', t2.task.id);
  assert.equal(t2IdleEvents.length, 1);
  assert.deepEqual(t2IdleEvents[0]!.idleSeatIds, [inheritedSeat.id]);

  // Clear idle roster seat -> idleRoster/updated becomes []
  const clearIdx = emitted.length;
  await orch.rosterService.clearIdleRoster(t2.task.id, [inheritedSeat.id]);
  await flushMicrotasks();

  const clearedEvents = projectionEvents(emitted.slice(clearIdx), 'idleRoster/updated', t2.task.id);
  assert.equal(clearedEvents.length, 1);
  assert.deepEqual(clearedEvents[0]!.idleSeatIds, []);

  // Archiving a task publishes updated TaskSummary with status='archived'
  const archiveIdx = emitted.length;
  await orch.archiveTask(t2.task.id);
  await flushMicrotasks();
  const archiveSummaries = projectionEvents(emitted.slice(archiveIdx), 'taskSummary/updated', t2.task.id);
  assert.equal(archiveSummaries.length, 1);
  assert.equal(archiveSummaries[0]!.summary?.status, 'archived');
  assert.equal(orch.projections['cache'].has(t2.task.id), false);
  assert.equal(orch.seatPlans['cache'].has(t2.task.id), false);
});

test('TaskSnapshot.seatSessionHints resolves resumable sessions and context_reset beyond 200+ board events via SQL', async (t) => {
  const env = useEnv(t);
  const { orch, store } = env;
  const created = await orch.createTask({
    title: '会话提示测试',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'claude-opus-4-6', effort: null },
    permission: 'auto_edit',
  });
  const taskId = created.task.id;
  const leadId = created.task.leadSeatId;
  // Initially no sessions and no context_reset on fresh task
  const snap0 = orch.getTaskSnapshot(taskId);
  assert.deepEqual(snap0.seatSessionHints?.[leadId], {
    resumableSession: null,
    lastContextResetSeq: null,
    lastContextResetAt: null,
  });

  const prop = orch.proposeStaffing(taskId, leadId, '招聘成员', [
    {
      handle: '写手',
      charter: { ...emptyCharter(), responsibility: '写作' },
      model: { backend: 'claude-code', modelId: 'claude-sonnet-4-5', effort: null },
      access: 'read',
      checks: [],
    },
  ]);
  const member = (await orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' })).seats[0]!;
  // Also hire a second member so we can isolate historical sessions on member without lead auto-drain interference
  const prop2 = orch.proposeStaffing(taskId, leadId, '招聘观察员', [
    {
      handle: '审校',
      charter: { ...emptyCharter(), responsibility: '审校' },
      model: { backend: 'claude-code', modelId: 'claude-sonnet-4-5', effort: null },
      access: 'read',
      checks: [],
    },
  ]);
  const other = (await orch.decideStaffing({ taskId, proposalSeq: prop2.proposalSeq, decision: 'approve' })).seats[0]!;

  assert.deepEqual(orch.getTaskSnapshot(taskId).seatSessionHints?.[member.id], {
    resumableSession: null,
    lastContextResetSeq: null,
    lastContextResetAt: null,
  });

  // Insert historical sessions for member: old native (t=100), newer native (t=200), newer crashed without nativeId (t=300)
  const makeSession = (
    id: string,
    seatId: SeatId,
    createdAt: number,
    nativeId: string | null,
    state: EngineSession['state'],
  ): EngineSession => ({
    id: id as EngineSessionId,
    taskId,
    seatId,
    backend: 'claude-code',
    nativeId,
    model: { backend: 'claude-code', modelId: 'claude-sonnet-4-5', effort: null },
    cwd: '/tmp' as AbsPath,
    state,
    successionReason: null,
    previousSessionId: null,
    context: null,
    rate: null,
    pid: null,
    createdAt: createdAt as EpochMs,
    closedAt: (createdAt + 1) as EpochMs,
  });
  store.runtime.insertSession(makeSession('es_old', member.id, 100, 'nat_old', 'closed'));
  store.runtime.insertSession(makeSession('es_latest_native', member.id, 200, 'nat_latest', 'closed'));
  store.runtime.insertSession(makeSession('es_crashed_no_native', member.id, 300, null, 'crashed'));
  store.runtime.insertSession(makeSession('es_other', other.id, 150, 'nat_other', 'closed'));

  // Without reset: member resolves to newest native session, other resolves to es_other
  const snap1 = orch.getTaskSnapshot(taskId);
  assert.equal(snap1.seatSessionHints?.[member.id]?.resumableSession?.sessionId, 'es_latest_native');
  assert.equal(snap1.seatSessionHints?.[member.id]?.resumableSession?.nativeId, 'nat_latest');
  assert.equal(snap1.seatSessionHints?.[member.id]?.lastContextResetSeq, null);
  assert.equal(snap1.seatSessionHints?.[other.id]?.resumableSession?.sessionId, 'es_other');

  // Reset member context, then append 230 board events so the reset falls well outside a 200-event page window
  await orch.resetSeatSession(taskId, member.id);
  const resets = store.board.contextResetEvents(taskId).filter((r) => r.seatId === member.id);
  assert.equal(resets.length, 1);
  const resetSeq = resets[0]!.seq;

  const baseTs = resets[0]!.createdAt + 1000;
  for (let i = 0; i < 230; i++) {
    store.board.appendEvent({
      taskId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: other.id },
      body: `进度消息 #${i + 1}`,
      createdAt: baseTs + i,
    });
  }

  // Verify the latest 200-event page indeed does NOT include the reset event
  const latestPage = orch.boardPage(taskId, undefined, 200);
  assert.equal(
    latestPage.some((e) => e.seq === resetSeq),
    false,
    'reset event must be outside latest 200-event page',
  );

  // Authoritative SQL-backed seatSessionHints STILL catches it cleanly!
  const snap2 = orch.getTaskSnapshot(taskId);
  assert.equal(snap2.seatSessionHints?.[member.id]?.resumableSession, null);
  assert.equal(snap2.seatSessionHints?.[member.id]?.lastContextResetSeq, resetSeq);
  assert.equal(snap2.seatSessionHints?.[other.id]?.resumableSession?.sessionId, 'es_other', 'other seat unaffected by member reset');
  assert.equal(snap2.seatSessionHints?.[other.id]?.lastContextResetSeq, null);

  // Post-reset crashed session without nativeId MUST surface (reset truncates pre-reset native sessions before candidate selection)
  store.runtime.insertSession(makeSession('es_post_reset_crashed', member.id, baseTs + 2000, null, 'crashed'));
  const snapPostCrash = orch.getTaskSnapshot(taskId);
  assert.equal(snapPostCrash.seatSessionHints?.[member.id]?.resumableSession?.sessionId, 'es_post_reset_crashed');
  assert.equal(snapPostCrash.seatSessionHints?.[member.id]?.resumableSession?.state, 'crashed');
  assert.equal(snapPostCrash.seatSessionHints?.[member.id]?.resumableSession?.nativeId, null);
  assert.equal(snapPostCrash.seatSessionHints?.[member.id]?.lastContextResetSeq, resetSeq);

  // Opening a newer session AFTER reset makes resumableSession active again while preserving lastContextResetSeq
  store.runtime.insertSession(makeSession('es_post_reset', member.id, baseTs + 5000, 'nat_post', 'ready'));
  store.tasks.updateSeat(taskId, member.id, { currentSessionId: 'es_post_reset' as EngineSessionId });
  const snap3 = orch.getTaskSnapshot(taskId);
  assert.equal(snap3.seatSessionHints?.[member.id]?.resumableSession?.sessionId, 'es_post_reset');
  assert.equal(snap3.seatSessionHints?.[member.id]?.lastContextResetSeq, resetSeq);

  // Clock-skew edge case: a context_reset referencing previousSessionId invalidates that session even if createdAt is earlier
  store.board.appendEvent({
    taskId,
    kind: 'system',
    from: { kind: 'kernel' },
    body: '按 previousSessionId 重置',
    payload: { type: 'context_reset', seatId: other.id, requestedBy: 'user', previousSessionId: 'es_other' },
    createdAt: 50,
  });
  const snap4 = orch.getTaskSnapshot(taskId);
  assert.equal(snap4.seatSessionHints?.[other.id]?.resumableSession, null);
  assert.ok(snap4.seatSessionHints?.[other.id]?.lastContextResetSeq !== null);

  // Same-millisecond tie-breaking: two native sessions with identical createdAt preserve source array order (matching desktop getSeatSession)
  const prop3 = orch.proposeStaffing(taskId, leadId, '招聘同毫秒测试成员', [
    {
      handle: '同毫秒测试',
      charter: { ...emptyCharter(), responsibility: '验证排序' },
      model: { backend: 'claude-code', modelId: 'claude-sonnet-4-5', effort: null },
      access: 'read',
      checks: [],
    },
  ]);
  const tieSeat = (await orch.decideStaffing({ taskId, proposalSeq: prop3.proposalSeq, decision: 'approve' })).seats[0]!;
  store.runtime.insertSession(makeSession('es_tie_first', tieSeat.id, 900, 'nat_tie_1', 'closed'));
  store.runtime.insertSession(makeSession('es_tie_second', tieSeat.id, 900, 'nat_tie_2', 'closed'));
  const snap5 = orch.getTaskSnapshot(taskId);
  assert.equal(snap5.seatSessionHints?.[tieSeat.id]?.resumableSession?.sessionId, 'es_tie_first');
});

test('queue/updated emits taskSummary/updated with bumped updatedAt while lead turn is still running', async (t) => {
  const env = useEnv(t);
  const { orch, emitted, claude: adapter } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  await flushMicrotasks();

  // Start a turn on lead and keep it running (autoFinish is false by default)
  const first = orch.sendMessage({
    taskId,
    text: '先开始第一轮任务',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'q-turn-1',
  });
  assert.equal(first.ok, true);
  await waitFor(() => adapter.sent.length === 1, 'lead turn started');
  await flushMicrotasks();

  // Ensure deterministic clock progression even on fast machines
  const beforeUpdatedAt = env.store.tasks.getTask(taskId)!.updatedAt;
  await new Promise((r) => setTimeout(r, 15));
  const beforeIdx = emitted.length;

  // Send a follow-up with followUpMode='queue' while turn is still active -> queued without landing on board
  const queuedRes = orch.sendMessage({
    taskId,
    text: '等这轮结束后再处理',
    mentions: [],
    focusSeatId: null,
    followUpMode: 'queue',
    clientMessageId: 'q-turn-2',
  });
  assert.equal(queuedRes.ok, true);
  assert.equal(queuedRes.delivery, 'queued');
  await flushMicrotasks();

  const slice = emitted.slice(beforeIdx);
  assert.ok(
    slice.some((e) => e.event === 'queue/updated'),
    'queue/updated emitted',
  );
  assert.equal(
    slice.some((e) => e.event === 'task/updated'),
    false,
    'active task queue does not emit task/updated',
  );
  assert.equal(
    slice.some((e) => e.event === 'board/appended'),
    false,
    'queued message has not landed on board yet',
  );
  const summaryUpdates = projectionEvents(slice, 'taskSummary/updated', taskId);
  assert.equal(summaryUpdates.length, 1, 'queue/updated must trigger taskSummary/updated');
  assert.ok((summaryUpdates[0]!.summary?.updatedAt ?? 0) > beforeUpdatedAt);
  assert.equal(summaryUpdates[0]!.summary?.updatedAt, env.store.tasks.getTask(taskId)!.updatedAt);

  // Cleanly finish turn 1, let the queued message drain into turn 2, and finish turn 2
  adapter.finish(adapter.sent[0]!.handle);
  await waitFor(() => adapter.sent.length === 2 && env.store.board.listQueued(taskId).length === 0, 'queued drained into turn 2');
  adapter.finish(adapter.sent[1]!.handle);
  await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'lead returned to idle');
});

test('batch idleRosterSeatIds, seatAssignments, and board_post filtering avoid N+1 on 32 idle seats and long history while preserving board_mentions & steer semantics', async (t) => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-proj-batch-')) as AbsPath;
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));

  const env = useEnv(t);
  const { orch, store, emitted, claude: adapter } = env;

  // Seed 32 workspace roster members in Task 1 so Task 2 inherits 32 idle roster seats
  const t1 = await orch.createTask({
    title: '花名册源任务',
    projectDir,
    lead: { backend: 'claude-code', modelId: 'claude-opus-4-6', effort: null },
    permission: 'auto_edit',
  });
  const rows = Array.from({ length: 32 }, (_, i) => ({
    handle: `常驻成员${String(i + 1).padStart(2, '0')}`,
    charter: { ...emptyCharter(), responsibility: `职责 ${i + 1}` },
    model: { backend: 'claude-code' as const, modelId: 'claude-sonnet-4-5', effort: null },
    permission: 'auto_edit' as const,
    access: 'read' as const,
    checks: [] as string[],
  }));
  const prop = orch.proposeStaffing(t1.task.id, t1.task.leadSeatId, '批量建岗', rows);
  await orch.decideStaffing({ taskId: t1.task.id, proposalSeq: prop.proposalSeq, decision: 'approve' });

  // Task 2 inherits all 32 seats as idle roster copies; plus hire 1 active task-local writer to post progress
  const t2 = await orch.createTask({
    title: '长历史性能任务',
    projectDir,
    lead: { backend: 'claude-code', modelId: 'claude-opus-4-6', effort: null },
    permission: 'auto_edit',
  });
  const taskId = t2.task.id;
  const leadId = t2.task.leadSeatId;
  const activeProp = orch.proposeStaffing(taskId, leadId, '本任务执行成员', [
    {
      handle: '活跃执行者',
      charter: { ...emptyCharter(), responsibility: '持续推进' },
      model: { backend: 'claude-code', modelId: 'claude-sonnet-4-5', effort: null },
      access: 'read',
      checks: [],
      ephemeral: true,
    },
  ]);
  const activeSeat = (await orch.decideStaffing({ taskId, proposalSeq: activeProp.proposalSeq, decision: 'approve' })).seats[0]!;
  await flushMicrotasks();

  const inheritedSeats = store.tasks.listSeats(taskId).filter((s) => s.handle.startsWith('常驻成员'));
  assert.equal(inheritedSeats.length, 32);

  // Append 2,000 normal agent_message rows plus 25 historical assignments (22 accepted + 3 open)
  store.tx(() => {
    for (let i = 0; i < 2000; i++) {
      store.board.appendEvent({
        taskId,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: activeSeat.id },
        body: `普通进度日志 #${i + 1}`,
        createdAt: 10_000 + i,
      });
    }
    for (let i = 0; i < 25; i++) {
      store.workflow.insertAssignment({
        title: '测试交付',
        id: `asg_hist_${i}` as AssignmentId,
        taskId,
        seatId: activeSeat.id,
        brief: `历史任务 #${i}`,
        state: i < 22 ? 'accepted' : 'working',
        reviewRound: 1,
        checkerSeatIds: [leadId],
        deliverySha: null,
        createdAt: 20_000 + i,
        updatedAt: 20_000 + i,
      });
    }
  });
  // Warm snapshot cache
  const warmed = orch.getTaskSnapshot(taskId);
  assert.equal(warmed.idleRosterSeatIds?.length, 32);
  await flushMicrotasks();

  // Instrument SQLite read calls (get/all) on this test's in-memory KernelDatabase
  const kdb = (store as unknown as { kernelDb: { get: (...a: unknown[]) => unknown; all: (...a: unknown[]) => unknown[] } }).kernelDb;
  const origGet = kdb.get.bind(kdb);
  const origAll = kdb.all.bind(kdb);
  let readQueries = 0;
  let boardScans = 0;
  const nonIdleQueries = t.mock.method(store.tasks, 'nonIdleRosterSeatIds');
  kdb.get = (...args: unknown[]) => {
    readQueries++;
    return origGet(...args);
  };
  kdb.all = (...args: unknown[]) => {
    readQueries++;
    if (typeof args[0] === 'string' && args[0].includes('json_tree(e.payload_json)')) boardScans++;
    return origAll(...args);
  };
  t.after(() => {
    kdb.get = origGet;
    kdb.all = origAll;
  });

  const ids = [taskId, ...Array.from({ length: 99 }, (_, i) => `tsk_missing_${i}` as TaskId)];
  readQueries = 0;
  const batch = orch.projections.background(ids);
  assert.equal(readQueries, 4, 'batch approval, gate, seat and integration queries must be constant');
  assert.equal(batch.length, 100);
  assert.deepEqual(batch[0]!.attention, warmed.attention);
  assert.deepEqual(
    batch[0]!.seats,
    warmed.seats.map(({ id, handle }) => ({ id, handle })),
  );
  readQueries = 0;
  // 1. Batch idleRosterSeatIds on 32 idle seats + 2,000 board events must use O(1) queries (<= 4)
  readQueries = 0;
  const idleIds = orch.rosterService.idleRosterSeatIds(store.tasks.getTask(taskId)!);
  assert.equal(idleIds.length, 32);
  assert.equal(nonIdleQueries.mock.callCount(), 1);
  assert.equal(boardScans, 1);
  assert.ok(readQueries <= 4, `Expected <= 4 batch SQL queries for 32 idle seats, got ${readQueries}`);

  readQueries = 0;
  const page = store.board.page(taskId, undefined, 200);
  assert.equal(page.length, 200);
  assert.equal(readQueries, 1, 'a page must load recipients and overlays in the same statement');
  assert.deepEqual(
    page.map((e) => store.board.getEvent(taskId, e.seq)),
    page,
  );

  // 2. AssignmentView loads the task's historical assignments with batched reads.
  readQueries = 0;
  const assignments = buildAssignmentViews(store, taskId);
  assert.equal(assignments.length, 25);
  assert.ok(readQueries <= 4, `Expected <= 4 batch queries for 25 assignments, got ${readQueries}`);

  // 3. Silent MCP board_post from active seat must NOT trigger idleRoster SQL scans or emit idleRoster/updated
  const postIdx = emitted.length;
  const beforeNonIdle = nonIdleQueries.mock.callCount();
  boardScans = 0;
  readQueries = 0;
  await orch.handleMcpTool({ taskId, seatId: activeSeat.id, role: 'member' }, 'board_post', {
    text: '阶段进度更新',
    silent: true,
  });
  await flushMicrotasks();
  assert.equal(projectionEvents(emitted.slice(postIdx), 'idleRoster/updated', taskId).length, 0);
  assert.equal(nonIdleQueries.mock.callCount() - beforeNonIdle, 0);
  assert.equal(boardScans, 0);
  assert.ok(readQueries <= 20, `Silent board_post + microtask projection should not scan idle seats (got ${readQueries} reads)`);

  // 4. Plain user_message with board_mentions (payload is null) targeting an idle seat MUST emit idleRoster/updated
  const mentionedSeat = inheritedSeats[0]!;
  const mentionIdx = emitted.length;
  const mentionRes = orch.sendMessage({
    taskId,
    text: `请 @${mentionedSeat.handle} 协助看一下`,
    mentions: [{ seatId: mentionedSeat.id, handle: mentionedSeat.handle, start: 2, end: 2 + mentionedSeat.handle.length + 1 }],
    focusSeatId: null,
    clientMessageId: 'mention-idle-1',
  });
  assert.equal(mentionRes.ok, true);
  await flushMicrotasks();
  const afterMentionIdle = projectionEvents(emitted.slice(mentionIdx), 'idleRoster/updated', taskId);
  assert.ok(afterMentionIdle.length >= 1, 'user_message with board_mentions must emit idleRoster/updated');
  assert.equal(afterMentionIdle.at(-1)!.idleSeatIds.includes(mentionedSeat.id), false);
  assert.equal(afterMentionIdle.at(-1)!.idleSeatIds.length, 31);

  // 5. Native steer (deliveryMode='steer') mentioning another idle seat MUST also emit idleRoster/updated
  await waitFor(() => adapter.sent.length >= 1, 'lead turn active for steer');
  const steeredSeat = inheritedSeats[1]!;
  const steerIdx = emitted.length;
  const steerRes = orch.sendMessage({
    taskId,
    text: `插话提醒 @${steeredSeat.handle} 关注接口`,
    mentions: [{ seatId: steeredSeat.id, handle: steeredSeat.handle, start: 5, end: 5 + steeredSeat.handle.length + 1 }],
    focusSeatId: null,
    followUpMode: 'steer',
    clientMessageId: 'steer-idle-2',
  });
  assert.equal(steerRes.ok, true);
  assert.equal(steerRes.delivery, 'steer');
  await flushMicrotasks();
  const afterSteerIdle = projectionEvents(emitted.slice(steerIdx), 'idleRoster/updated', taskId);
  assert.ok(afterSteerIdle.length >= 1, 'native steer mentioning idle seat must emit idleRoster/updated');
  assert.equal(afterSteerIdle.at(-1)!.idleSeatIds.includes(steeredSeat.id), false);
  assert.equal(afterSteerIdle.at(-1)!.idleSeatIds.length, 30);

  adapter.finish(adapter.sent[0]!.handle);
});

test('Coordinator.shutdown() and kernel.close() cancel pending microtask flushes without reading closed SQLite DB', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-proj-close-')) as AbsPath;
  try {
    const adapter = new FlowAdapter('claude-code', 'native');
    const kernel = await createKernel({
      dataDir,
      dbPath: ':memory:',
      startMcp: false,
      sweepOrphans: false,
      adapters: {
        'claude-code': adapter,
        codex: new FlowAdapter('codex', 'native'),
        antigravity: new FlowAdapter('antigravity', 'none'),
      },
    });
    const created = await kernel.orchestrator.createTask({
      title: '关闭安全测试',
      projectDir: null,
      lead: { backend: 'claude-code', modelId: 'claude-opus-4-6', effort: null },
      permission: 'ask',
    });
    await flushMicrotasks();

    const postCloseProjections: Array<{ event: EventName; payload: unknown }> = [];
    kernel.orchestrator.onEvent((event, payload) => {
      if (
        event === 'taskSummary/updated' ||
        event === 'assignment/updated' ||
        event === 'idleRoster/updated' ||
        event === 'attention/updated'
      ) {
        postCloseProjections.push({ event, payload });
      }
    });

    // Mutate synchronously (queues microtask) and immediately close kernel (closes SQLite DB!)
    kernel.orchestrator.renameTask(created.task.id, '即将关闭');
    await kernel.close();
    await flushMicrotasks(6);

    assert.deepEqual(postCloseProjections, [], 'no projection event may be emitted after shutdown/close');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('MCP dismissal publishes the committed assignment state without a board event or snapshot refresh', async (t) => {
  const env = useEnv(t);
  const { orch, store, emitted } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  await hireSeats(orch, taskId, leadId, [{ handle: 'worker', access: 'read', backend: 'claude-code', modelId: 'm' }]);
  const lead = { taskId, seatId: leadId, role: 'lead' as const };
  await orch.handleMcpTool(lead, 'assign', { seatHandle: 'worker', title: 'audit', brief: 'audit' });
  await flushMicrotasks();
  const [before] = orch.getTaskSnapshot(taskId).assignments;
  assert.equal(before!.state, 'working');
  const reads = t.mock.method(store.board, 'collabEvents');
  emitted.length = 0;
  assert.throws(
    () =>
      store.tx(() => {
        store.workflow.updateAssignment(taskId, before!.id, { state: 'cancelled' }, Date.now());
        throw new Error('abort');
      }),
    /abort/,
  );
  await flushMicrotasks();
  assert.equal(reads.mock.callCount(), 0);
  await orch.handleMcpTool(lead, 'dismiss', { seatHandle: 'worker' });
  await flushMicrotasks();
  const updates = projectionEvents(emitted, 'assignment/updated', taskId);
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.assignment.state, 'cancelled');
  assert.deepEqual(reads.mock.calls[0]?.arguments[1], new Set([before!.id]));
  assert.deepEqual(
    updates.map((u) => u.assignment),
    orch.getTaskSnapshot(taskId).assignments,
  );
});

test('snapshot reads seats and assignments once across plan and timeline projections', async (t) => {
  const env = useEnv(t);
  const { taskId } = await newTask(env, 'claude-code');
  const seats = t.mock.method(env.store.tasks, 'listSeats');
  const assignments = t.mock.method(env.store.workflow, 'assignmentsOf');
  env.orch.getTaskSnapshot(taskId);
  assert.equal(seats.mock.callCount(), 1);
  assert.equal(assignments.mock.callCount(), 1);
});
