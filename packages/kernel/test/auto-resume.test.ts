import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AUTO_RESUME_MAX_AGE_MS, hostResumeBlockedReason, type EngineSessionId, type SeatId, type TaskId } from '@swarmide/shared';
import { Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { waitFor } from './helpers/adapters';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

function tempDb(t: test.TestContext, prefix: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, dbPath: path.join(dataDir, 'kernel.sqlite') };
}

function simulateHostCrash(dbPath: string, taskId: TaskId, seatIds: readonly SeatId[]) {
  const db = new Store(dbPath);
  try {
    for (const seatId of seatIds) {
      db.tasks.updateSeat(taskId, seatId, { runtime: 'running', statusReason: null });
      const stuck = db.board.deliveriesFor(taskId, seatId, ['unknown_outcome']).map((d) => d.seq);
      if (stuck.length) {
        // Restore to pre-crash 'delivered' state so reconcileDeadSessions performs crash recovery cleanly.
        db.board.setDeliveryState(taskId, seatId, stuck, 'pending', 100);
        db.board.setDeliveryState(taskId, seatId, stuck, 'delivered', 100);
      }
      const seat = db.tasks.getSeat(taskId, seatId);
      if (seat?.currentSessionId) {
        db.runtime.updateSession(seat.currentSessionId, { state: 'ready', closedAt: null });
      }
    }
  } finally {
    db.close();
  }
}

for (const origin of ['host_shutdown', 'host_crash'] as const) {
  test(`auto-resume restarts interrupted seat once on ${origin}, preserves original message, uses kernel actor, and breaks crash loops`, async (t) => {
    const { dataDir, dbPath } = tempDb(t, `auto-resume-${origin}-`);
    let clock = 10_000;
    const baseOpts = { dataDir, dbPath, startMcp: false, now: () => clock };

    // 1. Start a turn and interrupt via normal shutdown or simulated hard crash.
    const adapters1 = makeFakeAdapters(false);
    const k1 = await createKernel({ ...baseOpts, adapters: adapters1 });
    const { task } = await k1.orchestrator.createTask({
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    });
    k1.orchestrator.sendMessage({ taskId: task.id, text: '原任务指令', mentions: [], focusSeatId: null, clientMessageId: 'orig-1' });
    await waitFor(() => adapters1.codex.sent.length === 1, 'initial turn running');
    const nativeId = adapters1.codex.sent[0]!.handle.nativeId;
    clock += 1_000;
    await k1.close();
    if (origin === 'host_crash') simulateHostCrash(dbPath, task.id, [task.leadSeatId]);

    // 2. Restart #1: seat auto-resumes ONCE with kernel-issued prompt + original message (not lost, not duplicated).
    clock += 5_000;
    const adapters2 = makeFakeAdapters(false);
    const k2 = await createKernel({ ...baseOpts, adapters: adapters2 });
    await waitFor(() => adapters2.codex.sent.length === 1, 'auto-resumed turn started');
    assert.equal(adapters2.codex.opened[0]!.opts.resumeNativeId, nativeId, 'resumes native session');

    const sentText = adapters2.codex.sent[0]!.input.text;
    assert.match(sentText, /原任务指令/, 'original stuck message preserved');
    assert.match(sentText, /来自 内核.*应用重启后已自动继续/, 'kernel actor, not user');
    assert.match(sentText, /先核对已完成的操作和当前状态.*不要盲目重做/, 'continuation guidance included');
    assert.equal((sentText.match(/原任务指令/g) ?? []).length, 1, 'original message delivered once');

    const resumeEvents = k2.store.board
      .page(task.id, undefined, 50)
      .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'seat_resumed');
    assert.equal(resumeEvents.length, 1, 'one seat_resumed process row');
    assert.deepEqual(resumeEvents[0]!.from, { kind: 'kernel' });
    assert.equal((resumeEvents[0]!.payload as { mode: string }).mode, 'auto');
    assert.equal((resumeEvents[0]!.payload as { previousReason: string }).previousReason, origin);
    const userMessages = k2.store.board.page(task.id, undefined, 50).filter((e) => e.kind === 'user_message');
    assert.equal(userMessages.length, 1, 'must not impersonate user with a second user_message');

    // 3. Interrupt AGAIN before the auto-resumed turn ends normally -> Restart #2 must NOT start a third turn!
    clock += 2_000;
    await k2.close();
    if (origin === 'host_crash') simulateHostCrash(dbPath, task.id, [task.leadSeatId]);

    clock += 5_000;
    const adapters3 = makeFakeAdapters(false);
    const k3 = await createKernel({ ...baseOpts, adapters: adapters3 });
    t.after(() => k3.close());
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(adapters3.codex.sent.length, 0, 'loop guard stops automatic third start');
    const blockedSeat = k3.store.tasks.getSeat(task.id, task.leadSeatId)!;
    assert.equal(blockedSeat.runtime, 'idle');
    assert.equal(blockedSeat.statusReason, hostResumeBlockedReason('loop'));
    assert.equal(k3.orchestrator.getTaskSnapshot(task.id).activity.state, 'host_interrupted');
    const blockedNotice = k3.store.board.lastSystemEvent(task.id, 'seat_resume_blocked');
    assert.ok(blockedNotice, 'records loop stop reason on board');
    assert.equal((blockedNotice.payload as { reason: string }).reason, 'loop');

    // 4. User can still manually continue after loop block; original message is preserved without duplicating old seat_resumed.
    await k3.orchestrator.retrySeat(task.id, task.leadSeatId);
    await waitFor(() => adapters3.codex.sent.length === 1, 'manual continuation works after loop block');
    const manualText = adapters3.codex.sent[0]!.input.text;
    assert.match(manualText, /原任务指令/);
    assert.equal((manualText.match(/原任务指令/g) ?? []).length, 1);
    assert.doesNotMatch(manualText, /应用重启后已自动继续/, 'old auto seat_resumed is superseded, not re-delivered');
    assert.match(manualText, /来自 内核.*已手动继续/);

    // 5. Once the turn finishes normally, a later interruption is allowed to auto-resume again.
    adapters3.codex.finish(adapters3.codex.sent[0]!.handle, 'end_turn');
    await waitFor(() => k3.store.tasks.getSeat(task.id, task.leadSeatId)?.runtime === 'idle', 'normal turn end');
    k3.orchestrator.sendMessage({ taskId: task.id, text: '第二轮任务', mentions: [], focusSeatId: null, clientMessageId: 'orig-2' });
    await waitFor(() => adapters3.codex.sent.length === 2, 'second normal turn running');
    clock += 1_000;
    await k3.close();

    clock += 5_000;
    const adapters4 = makeFakeAdapters(false);
    const k4 = await createKernel({ ...baseOpts, adapters: adapters4 });
    t.after(() => k4.close());
    await waitFor(() => adapters4.codex.sent.length === 1, 'auto-resume works again after a normal end_turn');
    assert.match(adapters4.codex.sent[0]!.input.text, /第二轮任务/);
  });
}

test('auto-resume exclusions: paused/completed/archived tasks, dismissed/failed_provisioning seats, user-stopped, awaiting user/approval, quota exhausted, >24h expired, unavailable backend', async (t) => {
  const { dataDir, dbPath } = tempDb(t, 'auto-resume-exclusions-');
  let clock = 100_000;
  const baseOpts = { dataDir, dbPath, startMcp: false, now: () => clock };

  const adapters1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...baseOpts, adapters: adapters1 });

  // Task A: paused task
  const taskPaused = (
    await k1.orchestrator.createTask({
      title: 'Paused',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    })
  ).task;

  // Task B: completed task
  const taskCompleted = (
    await k1.orchestrator.createTask({
      title: 'Completed',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    })
  ).task;

  // Task C: archived task
  const taskArchived = (
    await k1.orchestrator.createTask({
      title: 'Archived',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    })
  ).task;

  // Task D: active task with multiple seats testing seat-level exclusions
  const taskActive = (
    await k1.orchestrator.createTask({
      title: 'ActiveExclusions',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    })
  ).task;
  const [dismissedSeat, provSeat, userStoppedSeat, approvalSeat, quotaSeat, unavailableSeat] = await hireSeats(
    k1.orchestrator,
    taskActive.id,
    taskActive.leadSeatId,
    [
      { handle: '退场', backend: 'codex', modelId: 'm', access: 'read' },
      { handle: '初始化中', backend: 'codex', modelId: 'm', access: 'read' },
      { handle: '用户停掉', backend: 'codex', modelId: 'm', access: 'read' },
      { handle: '等审批', backend: 'codex', modelId: 'm', access: 'read' },
      { handle: '没额度', backend: 'claude-code', modelId: 'm', access: 'read' },
      { handle: '缺引擎', backend: 'antigravity', modelId: 'm', access: 'read' },
    ],
  );

  // Task E: active task where lead asked user (pending ask_user gate)
  const taskAskUser = (
    await k1.orchestrator.createTask({
      title: 'AskUser',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    })
  ).task;

  // Task F: active task interrupted > 24h ago
  const taskExpired = (
    await k1.orchestrator.createTask({
      title: 'Expired',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    })
  ).task;

  // Put userStoppedSeat in a running turn, then user interrupts it right before shutdown.
  k1.orchestrator.sendMessage({
    taskId: taskActive.id,
    text: '待用户停止',
    mentions: [],
    focusSeatId: userStoppedSeat!.id,
    clientMessageId: 'u-stop',
  });
  await waitFor(() => adapters1.codex.sent.some((s) => s.input.text.includes('待用户停止')), 'user-stopped seat running');
  await k1.orchestrator.sessions.interruptSession(taskActive.id, userStoppedSeat!.id);

  // Dismiss dismissedSeat cleanly.
  await k1.orchestrator.dismissSeat(taskActive.id, dismissedSeat!.id, false);

  // Start taskAskUser lead turn and open a pending user-owned ask_user gate (with timeout paused so +25h jump doesn't auto-answer it).
  k1.orchestrator.sendMessage({ taskId: taskAskUser.id, text: '需要澄清', mentions: [], focusSeatId: null, clientMessageId: 'ask-1' });
  await waitFor(() => adapters1.codex.sent.some((s) => s.input.text.includes('需要澄清')), 'ask-user lead running');
  const askRes = (await k1.orchestrator.handleMcpTool(
    { taskId: taskAskUser.id, seatId: taskAskUser.leadSeatId, role: 'lead' },
    'ask_user',
    {
      questions: [{ question: '选哪个？', options: ['A', 'B'] }],
    },
  )) as { seq: number };
  k1.orchestrator.pauseAskUserTimeout({ taskId: taskAskUser.id, gateSeq: askRes.seq as never });

  // Start taskExpired lead turn at clock = 100_000 and shut down cleanly.
  k1.orchestrator.sendMessage({ taskId: taskExpired.id, text: '超过24小时', mentions: [], focusSeatId: null, clientMessageId: 'exp-1' });
  await waitFor(() => adapters1.codex.sent.some((s) => s.input.text.includes('超过24小时')), 'expired lead running');

  await k1.close();

  // Seed remaining DB states before restart at clock + 25h (for expired) / recent (for others).
  const nowRestart = clock + AUTO_RESUME_MAX_AGE_MS + 60_000;
  const recentAt = nowRestart - 10_000;
  const db = new Store(dbPath);
  try {
    // Paused task with recent host_crash seat
    db.tasks.updateTask(taskPaused.id, { status: 'paused' }, recentAt);
    const pEv = db.board.appendEvent({
      taskId: taskPaused.id,
      kind: 'user_message',
      from: { kind: 'user' },
      body: 'p',
      createdAt: recentAt,
    });
    db.board.insertDelivery(taskPaused.id, pEv.seq, taskPaused.leadSeatId, 'lead');
    db.board.setDeliveryState(taskPaused.id, taskPaused.leadSeatId, [pEv.seq], 'delivered', recentAt);
    db.tasks.updateSeat(taskPaused.id, taskPaused.leadSeatId, { runtime: 'running', statusReason: null });

    // Completed & archived tasks
    db.tasks.updateTask(taskCompleted.id, { status: 'completed' }, recentAt);
    db.tasks.updateSeat(taskCompleted.id, taskCompleted.leadSeatId, { runtime: 'idle', statusReason: 'host_shutdown' });
    db.tasks.updateTask(taskArchived.id, { status: 'archived' }, recentAt);
    db.tasks.updateSeat(taskArchived.id, taskArchived.leadSeatId, { runtime: 'idle', statusReason: 'host_shutdown' });

    // Provisioning seat (will become failed_provisioning on reconcileDeadSessions)
    db.tasks.updateSeat(taskActive.id, provSeat!.id, { lifecycle: 'provisioning', runtime: 'idle', statusReason: null });

    // Seat awaiting approval when crashed
    const aprSessId = 'es_apr_crash' as EngineSessionId;
    db.runtime.insertSession({
      id: aprSessId,
      taskId: taskActive.id,
      seatId: approvalSeat!.id,
      backend: 'codex',
      nativeId: 'nat-apr',
      model: approvalSeat!.model,
      cwd: dataDir,
      state: 'ready',
      successionReason: null,
      previousSessionId: null,
      context: null,
      inputCache: null,
      rate: null,
      pid: null,
      createdAt: recentAt,
      closedAt: null,
    });
    db.tasks.updateSeat(taskActive.id, approvalSeat!.id, { runtime: 'awaiting_approval', currentSessionId: aprSessId });
    db.workflow.insertApproval({
      id: 'apr_wait' as never,
      taskId: taskActive.id,
      seatId: approvalSeat!.id,
      sessionId: aprSessId,
      backend: 'codex',
      nativeRequestId: 'req-1',
      kind: 'command',
      title: '执行高危命令',
      command: 'rm -rf /tmp/x',
      paths: [],
      cwd: dataDir,
      rawInput: null,
      hardGate: true,
      state: 'pending',
      decidedBy: null,
      createdAt: recentAt,
      decidedAt: null,
    });

    // Quota-exhausted backend (claude-code) with a host_shutdown seat
    db.runtime.replaceBackendQuotas('claude-code', [
      {
        backend: 'claude-code',
        group: null,
        plan: 'Max',
        provenance: 'reported',
        fetchedAt: recentAt,
        windows: [{ name: '5h', usedFraction: 1, status: 'exhausted', resetsAt: nowRestart + 3_600_000, windowMinutes: 300 }],
      },
    ]);
    const qEv = db.board.appendEvent({
      taskId: taskActive.id,
      kind: 'user_message',
      from: { kind: 'user' },
      body: 'q',
      createdAt: recentAt,
    });
    db.board.insertDelivery(taskActive.id, qEv.seq, quotaSeat!.id, 'direct');
    db.board.setDeliveryState(taskActive.id, quotaSeat!.id, [qEv.seq], 'delivered', recentAt);
    db.tasks.updateSeat(taskActive.id, quotaSeat!.id, { runtime: 'running', statusReason: null });

    // Unavailable backend (antigravity) with a host_crash seat
    const uEv = db.board.appendEvent({
      taskId: taskActive.id,
      kind: 'user_message',
      from: { kind: 'user' },
      body: 'u',
      createdAt: recentAt,
    });
    db.board.insertDelivery(taskActive.id, uEv.seq, unavailableSeat!.id, 'direct');
    db.board.setDeliveryState(taskActive.id, unavailableSeat!.id, [uEv.seq], 'delivered', recentAt);
    db.tasks.updateSeat(taskActive.id, unavailableSeat!.id, { runtime: 'running', statusReason: null });

    // Keep taskAskUser lead recent so it hits awaiting_user rather than 24h expired
    const aEv = db.board.appendEvent({
      taskId: taskAskUser.id,
      kind: 'user_message',
      from: { kind: 'user' },
      body: 'recent',
      createdAt: recentAt,
    });
    db.board.insertDelivery(taskAskUser.id, aEv.seq, taskAskUser.leadSeatId, 'lead');
    db.board.setDeliveryState(taskAskUser.id, taskAskUser.leadSeatId, [aEv.seq], 'delivered', recentAt);
    db.tasks.updateSeat(taskAskUser.id, taskAskUser.leadSeatId, { runtime: 'running', statusReason: null });
  } finally {
    db.close();
  }

  clock = nowRestart;
  const adapters2 = makeFakeAdapters(false);
  // Simulate antigravity CLI missing on this machine
  adapters2.antigravity.probe = async () => ({ ...adapters2.antigravity.capabilities, cliVersion: 'not_found' });

  const k2 = await createKernel({ ...baseOpts, adapters: adapters2 });
  t.after(() => k2.close());
  await new Promise((r) => setTimeout(r, 30));

  // None of the excluded seats should auto-resume!
  assert.equal(adapters2.codex.sent.length, 0, 'no codex seat auto-resumed');
  assert.equal(adapters2['claude-code'].sent.length, 0, 'no claude seat auto-resumed');
  assert.equal(adapters2.antigravity.sent.length, 0, 'no agy seat auto-resumed');

  // Verify every seat exposes its exact reason so UI can display it and user can still manually continue.
  assert.equal(k2.store.tasks.getSeat(taskPaused.id, taskPaused.leadSeatId)?.statusReason, hostResumeBlockedReason('task_paused'));
  assert.equal(k2.store.tasks.getSeat(taskCompleted.id, taskCompleted.leadSeatId)?.statusReason, 'host_shutdown');
  assert.equal(k2.store.tasks.getSeat(taskArchived.id, taskArchived.leadSeatId)?.statusReason, 'host_shutdown');
  assert.equal(k2.store.tasks.getSeat(taskActive.id, dismissedSeat!.id)?.lifecycle, 'dismissed');
  assert.equal(k2.store.tasks.getSeat(taskActive.id, provSeat!.id)?.lifecycle, 'failed_provisioning');
  assert.equal(k2.store.tasks.getSeat(taskActive.id, userStoppedSeat!.id)?.statusReason, null);
  assert.equal(k2.store.tasks.getSeat(taskActive.id, approvalSeat!.id)?.statusReason, hostResumeBlockedReason('awaiting_approval'));
  assert.equal(k2.store.tasks.getSeat(taskActive.id, quotaSeat!.id)?.statusReason, hostResumeBlockedReason('quota_exhausted'));
  assert.equal(k2.store.tasks.getSeat(taskActive.id, unavailableSeat!.id)?.statusReason, hostResumeBlockedReason('backend_unavailable'));
  assert.equal(k2.store.tasks.getSeat(taskAskUser.id, taskAskUser.leadSeatId)?.statusReason, hostResumeBlockedReason('awaiting_user'));
  assert.equal(k2.store.tasks.getSeat(taskExpired.id, taskExpired.leadSeatId)?.statusReason, hostResumeBlockedReason('expired'));

  // Manual continuation still works on paused and expired tasks!
  await k2.orchestrator.retrySeat(taskPaused.id, taskPaused.leadSeatId);
  await waitFor(() => adapters2.codex.sent.length === 1, 'manual continue unpauses and resumes paused task');
  assert.equal(k2.store.tasks.getTask(taskPaused.id)?.status, 'active');

  await k2.orchestrator.retrySeat(taskExpired.id, taskExpired.leadSeatId);
  await waitFor(() => adapters2.codex.sent.length === 2, 'manual continue resumes >24h expired task');
});

test('multi-seat auto-resume respects concurrency limits and warns lead not to duplicate sibling member assignments', async (t) => {
  const { dataDir, dbPath } = tempDb(t, 'auto-resume-concurrency-');
  let clock = 50_000;
  const baseOpts = {
    dataDir,
    dbPath,
    startMcp: false,
    now: () => clock,
    orchestrator: { maxGlobalConcurrent: 2, maxPerBackendConcurrent: 2 },
  };

  const adapters1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...baseOpts, adapters: adapters1 });
  const { task } = await k1.orchestrator.createTask({
    title: 'MultiSeat',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const [m1, m2, m3] = await hireSeats(k1.orchestrator, task.id, task.leadSeatId, [
    { handle: '前端', backend: 'codex', modelId: 'm', access: 'read' },
    { handle: '后端', backend: 'codex', modelId: 'm', access: 'read' },
    { handle: '测试', backend: 'antigravity', modelId: 'm', access: 'read' },
  ]);

  // Create an open assignment for m1 so the lead prompt warns against duplicate assignment.
  k1.store.workflow.insertAssignment({
    id: 'asg_open_1' as never,
    taskId: task.id,
    seatId: m1!.id,
    title: '实现状态栏',
    brief: '实现状态栏展示',
    state: 'working',
    reviewRound: 0,
    checkerSeatIds: [],
    deliverySha: null,
    createdAt: clock,
    updatedAt: clock,
  });

  // Start turns on lead + all 3 members (m3 is queued under maxGlobal=2).
  k1.orchestrator.sendMessage({ taskId: task.id, text: '主控指令', mentions: [], focusSeatId: null, clientMessageId: 'lead-1' });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '前端工作', mentions: [], focusSeatId: m1!.id, clientMessageId: 'm1-1' });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '后端工作', mentions: [], focusSeatId: m2!.id, clientMessageId: 'm2-1' });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '测试工作', mentions: [], focusSeatId: m3!.id, clientMessageId: 'm3-1' });
  await waitFor(() => adapters1['claude-code'].sent.length === 1 && adapters1.codex.sent.length === 2, 'lead + 2 members running');
  await waitFor(() => k1.store.tasks.getSeat(task.id, m3!.id)?.runtime === 'queued', '3rd member queued');
  await k1.close();

  // Simulate crash so all 4 (lead + 3 members) were in-flight when app died.
  simulateHostCrash(dbPath, task.id, [task.leadSeatId, m1!.id, m2!.id]);
  const db = new Store(dbPath);
  db.tasks.updateSeat(task.id, m3!.id, { runtime: 'queued', statusReason: null });
  db.close();

  clock += 5_000;
  const adapters2 = makeFakeAdapters(false);
  const k2 = await createKernel({ ...baseOpts, adapters: adapters2 });
  t.after(() => k2.close());

  await waitFor(
    () => adapters2['claude-code'].sent.length === 1 && adapters2.codex.sent.length + adapters2.antigravity.sent.length === 2,
    'lead + 2 members started under cap',
  );
  await new Promise((r) => setTimeout(r, 30));

  // Global member cap is 2: exactly 2 members running and 1 queued, NOT all 3 launched simultaneously!
  const memberSentCount = () => adapters2.codex.sent.length + adapters2.antigravity.sent.length;
  assert.equal(memberSentCount(), 2, 'respects maxGlobalConcurrent=2');
  const memberStates = [m1!, m2!, m3!].map((m) => k2.store.tasks.getSeat(task.id, m.id)!);
  assert.equal(memberStates.filter((s) => s.runtime === 'running').length, 2);
  assert.equal(memberStates.filter((s) => s.runtime === 'queued').length, 1);

  // Lead prompt explicitly lists resuming sibling members & open assignment to prevent duplicate assign.
  const leadPrompt = adapters2['claude-code'].sent[0]!.input.text;
  assert.match(leadPrompt, /避免重复派活/);
  assert.match(leadPrompt, /@前端/);
  assert.match(leadPrompt, /@后端/);
  assert.match(leadPrompt, /@测试/);
  assert.match(leadPrompt, /asg_open_1.*实现状态栏/);

  // Once one running member finishes, the 3rd queued member starts automatically.
  const firstRunningHandle = (adapters2.codex.sent[0] ?? adapters2.antigravity.sent[0])!.handle;
  const firstAdapter = firstRunningHandle.backend === 'codex' ? adapters2.codex : adapters2.antigravity;
  firstAdapter.finish(firstRunningHandle, 'end_turn');
  await waitFor(() => memberSentCount() === 3, '3rd queued member drains after a slot frees');
});

test('recoverySettings/set persists autoResumeOnRestart=false across restarts and preserves manual continuation', async (t) => {
  const { dataDir, dbPath } = tempDb(t, 'auto-resume-setting-');
  const baseOpts = { dataDir, dbPath, startMcp: false };

  const adapters1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...baseOpts, adapters: adapters1 });
  assert.deepEqual(await k1.rpc.call('recoverySettings/get', {}), { autoResumeOnRestart: true });
  assert.deepEqual(await k1.rpc.call('recoverySettings/set', { autoResumeOnRestart: false }), { autoResumeOnRestart: false });

  const { task } = await k1.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
  });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '关闭开关后中断', mentions: [], focusSeatId: null, clientMessageId: 'off-1' });
  await waitFor(() => adapters1.codex.sent.length === 1, 'running before shutdown');
  await k1.close();

  const adapters2 = makeFakeAdapters(false);
  const k2 = await createKernel({ ...baseOpts, adapters: adapters2 });
  t.after(() => k2.close());
  assert.deepEqual(await k2.rpc.call('recoverySettings/get', {}), { autoResumeOnRestart: false });
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(adapters2.codex.sent.length, 0, 'does not auto-resume when setting is off');
  assert.equal(k2.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, 'host_shutdown');
  assert.equal(k2.store.board.deliveriesFor(task.id, task.leadSeatId, ['unknown_outcome']).length, 1);

  // Manual retry still works and uses kernel identity (not user).
  await k2.orchestrator.retrySeat(task.id, task.leadSeatId);
  await waitFor(() => adapters2.codex.sent.length === 1, 'manual continue runs');
  assert.match(adapters2.codex.sent[0]!.input.text, /来自 内核/);
  assert.match(adapters2.codex.sent[0]!.input.text, /关闭开关后中断/);
});
