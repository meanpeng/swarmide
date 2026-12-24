import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  payloadBudgetFor,
  payloadBytes,
  type AutoApprovalSummaryPayload,
  type BoardEvent,
  type CreatedTaskSnapshot,
  type EngineSessionId,
  type PresentationKey,
  type RpcFrame,
  type SeatRuntime,
} from '@swarmide/shared';
import { Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { waitFor } from './helpers/adapters';
import { board, hireSeats, makeFakeAdapters, newTask, send, useEnv } from './helpers/flow';
import { createScenario } from './helpers/scenario-dsl';

test('structured report, review and approval events have the evidence budget', () => {
  const keys: PresentationKey[] = [
    'agent_message:report_done',
    'handoff:review_round_feedback',
    'review_verdict',
    'gate:dispute',
    'system:ask_user_answer',
    'system:auto_approval_summary',
  ];
  for (const key of keys) assert.equal(payloadBudgetFor(key), 64 * 1024, key);
});

test('report and dispute feeds fit the evidence budget and keep their assignment anchors', async (t) => {
  const scenario = createScenario(t);
  const task = await (await scenario.createTask()).hire({ handle: '作者', backend: 'codex', modelId: 'm', access: 'read' });
  const { assignmentId } = await task.assign('作者', '核对数据', [], '调研');
  const frames: RpcFrame[] = [];
  const connection = new RpcDispatcher(scenario.env.orch).attach((frame) => frames.push(frame));
  t.after(connection.detach);
  const dispute = { type: 'dispute', item: '范围', reason: '', assignmentId };
  dispute.reason = 'x'.repeat(payloadBudgetFor('gate:dispute') - payloadBytes(dispute));
  const { seq: disputeSeq } = (await task.call('作者', 'dispute', { item: dispute.item, reason: dispute.reason, assignmentId })) as {
    seq: number;
  };
  const storedDispute = await task.expectEvent('gate', (event) => event.seq === disputeSeq);
  assert.equal(payloadBytes(storedDispute.payload), payloadBudgetFor('gate:dispute'));
  assert.deepEqual(storedDispute.payload, dispute, 'the complete dispute stays in its durable board record');
  const summary = '成员🚀"\\\t\n'.repeat(20_000);
  const { seq } = (await task.call('作者', 'report_done', { assignmentId, summary })) as { seq: number };
  const event = await task.expectEvent('agent_message', (event) => event.seq === seq);
  const payload = event.payload as { summary: string; assignmentId: string };
  assert.equal(payload.assignmentId, assignmentId);
  assert.ok(payloadBytes(payload) <= payloadBudgetFor('agent_message:report_done'));
  assert.ok(payload.summary.endsWith('…'));
  assert.ok(summary.startsWith(payload.summary.slice(0, -1)));
  assert.doesNotMatch(payload.summary, /[\uD800-\uDFFF]/u);
  assert.ok(event.body.includes(payload.summary));
  assert.equal(scenario.env.store.workflow.getAssignment(task.task.id, assignmentId)?.state, 'accepted');

  await connection.handleFrame({
    kind: 'req',
    id: 1,
    method: 'board/page',
    params: { taskId: task.task.id, limit: 30 },
  });
  const response = frames.find((frame) => frame.kind === 'res' && frame.id === 1);
  assert.ok(response?.kind === 'res' && response.ok);
  const page = response.result as BoardEvent[];
  for (const id of [seq, disputeSeq]) {
    const live = frames
      .flatMap((frame) =>
        frame.kind === 'evt' && frame.event === 'board/appended' ? [(frame.payload as { event: BoardEvent }).event] : [],
      )
      .find((event) => event.seq === id);
    assert.ok(live?.payload && 'anchor' in live.payload);
    assert.deepEqual(live.payload.anchor, { assignment: assignmentId });
    assert.deepEqual(
      page.find((event) => event.seq === id),
      live,
    );
  }
  const disputeRow = page.find((event) => event.seq === disputeSeq);
  assert.ok(disputeRow?.kind === 'gate' && disputeRow.payload.type === 'dispute');
  assert.equal(disputeRow.body, storedDispute.body);
  assert.ok(payloadBytes(disputeRow.payload) <= payloadBudgetFor('gate:dispute'));
  assert.deepEqual(disputeRow.payload, { type: 'dispute', anchor: { assignment: assignmentId }, links: {}, severity: 'info' });
  const report = page.find((event) => event.seq === seq);
  assert.ok(report?.kind === 'agent_message' && report.payload?.type === 'report_done');
  assert.ok(payloadBytes(report.payload) <= payloadBudgetFor('agent_message:report_done'));
});

for (const injectWriteFailure of [false, true]) {
  test(`turn keeps the final reply and totals ${injectWriteFailure ? 'when approval write fails after its insert' : 'with oversized approval samples'}`, async (t) => {
    const env = useEnv(t);
    const { taskId, leadId } = await newTask(env, 'codex');
    send(env, taskId, '运行检查', 'approval-stress');
    await waitFor(() => env.codex.sent.length === 1, 'lead turn');
    const { handle } = env.codex.sent[0]!;
    const turn = env.orch['turns'].get(leadId)!;
    const ledger = env.orch.sessions['deps'].ledger;
    ledger.markSandboxSession(handle.sessionId, true);
    for (let i = 0; i < 65; i++) {
      ledger.onShellCall(turn, `call-${i}`, `cmd-${i} ${'🚀'.repeat(240)}`);
      ledger.recordPolicy(turn, { command: `policy-${i} ${'🚀'.repeat(240)}`, title: '测'.repeat(120), reason: '\u0000'.repeat(2000) });
    }
    env.codex.text(handle, '最终回复');
    if (injectWriteFailure) {
      const append = env.store.board.appendEvent.bind(env.store.board);
      t.mock.method(console, 'error', () => {});
      t.mock.method(env.store.board, 'appendEvent', (entry: Parameters<typeof append>[0]) => {
        const event = append(entry);
        if (entry.kind === 'system' && (entry.payload as { type?: string })?.type === 'auto_approval_summary')
          throw new Error('fault after insert');
        return event;
      });
    }

    env.codex.finish(handle);
    await waitFor(() => env.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turn settled');
    const summary = env.store.turnSummaries.get(taskId, turn.kernelTurnId)!;
    assert.equal(summary.autoApprovals, 130);
    assert.equal(summary.stopReason, 'end_turn');
    assert.equal(env.store.board.getEvent(taskId, summary.answerSeq!)?.body, '最终回复');
    const approval = env.store.board.lastSystemEvent(taskId, 'auto_approval_summary');
    if (injectWriteFailure) {
      assert.equal(approval, null);
      assert.ok(
        env.emitted.some(
          ({ event, payload }) => event === 'kernel/notice' && 'message' in payload && /审批摘要写入失败/.test(payload.message),
        ),
      );
    } else {
      assert.ok(approval);
      const payload = approval.payload as AutoApprovalSummaryPayload;
      assert.ok(payloadBytes(payload) <= payloadBudgetFor('system:auto_approval_summary'));
      assert.ok(payload.policy.length < 40);
      assert.match(payload.policy.at(-1)!.command!, /^policy-64 /);
      assert.match(payload.sandbox.at(-1)!.command, /^cmd-64 /);
      assert.equal(payload.policyTotal, 65);
      assert.equal(payload.sandboxTotal, 65);
    }
  });
}

test('recovery reopens a database with stranded seats and retains uncertain deliveries for explicit retry', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-audit-restart-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const dbPath = path.join(dataDir, 'kernel.sqlite');
  const opts = { dataDir, dbPath, startMcp: false, adapters: makeFakeAdapters() };
  const first = await createKernel(opts);
  first.orchestrator.sessions.setRecoverySettings({ autoResumeOnRestart: false });
  const { task } = await first.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const specs = ['running', 'queued', 'awaiting_approval', 'idle', 'quota_blocked'] satisfies SeatRuntime[];
  const seats = await hireSeats(
    first.orchestrator,
    task.id,
    task.leadSeatId,
    specs.map((handle) => ({
      handle,
      backend: 'codex',
      modelId: 'm',
      access: 'read',
    })),
  );
  await first.close();

  const abandoned = new Store(dbPath);
  const sessionId = 'ses_abandoned' as EngineSessionId;
  try {
    const running = seats[0]!;
    abandoned.runtime.insertSession({
      id: sessionId,
      taskId: task.id,
      seatId: running.id,
      backend: 'codex',
      nativeId: 'saved-native',
      model: running.model,
      cwd: dataDir,
      state: 'ready',
      successionReason: null,
      previousSessionId: null,
      context: null,
      inputCache: null,
      rate: null,
      pid: null,
      createdAt: 10,
      closedAt: null,
    });
    for (const [index, seat] of seats.entries()) {
      abandoned.tasks.updateSeat(task.id, seat.id, { runtime: specs[index], statusReason: 'previous' });
      const event = abandoned.board.appendEvent({
        taskId: task.id,
        kind: 'user_message',
        from: { kind: 'user' },
        body: '遗留投递',
        createdAt: 10,
      });
      abandoned.board.insertDelivery(task.id, event.seq, seat.id, 'direct');
      if (index < 4) abandoned.board.setDeliveryState(task.id, seat.id, [event.seq], 'delivered', 10);
    }
    abandoned.tasks.updateSeat(task.id, running.id, { currentSessionId: sessionId });
    abandoned.tasks.updateSeat(task.id, seats[3]!.id, { lifecycle: 'provisioning' });
  } finally {
    abandoned.close();
  }

  const restarted = await createKernel({ ...opts, adapters: makeFakeAdapters(), now: () => 20 });
  t.after(() => restarted.close());
  for (const seat of seats.slice(0, 4)) {
    const recovered = restarted.store.tasks.getSeat(task.id, seat.id)!;
    assert.equal(recovered.runtime, 'idle', seat.handle);
    assert.equal(recovered.statusReason, 'host_crash', seat.handle);
    assert.equal(restarted.store.board.deliveriesFor(task.id, seat.id, ['unknown_outcome']).length, 1, seat.handle);
    assert.equal(restarted.store.board.deliveriesFor(task.id, seat.id, ['delivered', 'pending']).length, 0, seat.handle);
  }
  assert.equal(restarted.store.tasks.getSeat(task.id, seats[3]!.id)?.lifecycle, 'failed_provisioning');
  assert.equal(restarted.store.tasks.getSeat(task.id, seats[4]!.id)?.runtime, 'quota_blocked');
  assert.equal(restarted.store.board.deliveriesFor(task.id, seats[4]!.id, ['pending']).length, 1);
  assert.equal(restarted.store.runtime.getSession(sessionId)?.state, 'closed');
  assert.equal(restarted.store.runtime.getSession(sessionId)?.nativeId, 'saved-native');
});

test('a secondary failure in executeTurn catch releases the seat and drains competing work', async (t) => {
  const env = useEnv(t, { maxGlobal: 1 });
  env.claude.autoFinish = true;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [author, successor] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '作者', backend: 'codex', modelId: 'm', access: 'read' },
    { handle: '复核', backend: 'antigravity', modelId: 'm', access: 'read' },
  ]);
  env.agy.autoFinish = true;
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  let rejectSend!: (error: Error) => void;
  env.codex.onSend = () =>
    new Promise<void>((_resolve, reject) => {
      rejectSend = reject;
    });
  t.mock.method(console, 'error', () => {});
  const captureAfter = env.orch.checkpoints.captureAfter.bind(env.orch.checkpoints);
  t.mock.method(env.orch.checkpoints, 'captureAfter', (...args: Parameters<typeof captureAfter>) => {
    if (args[1].id === author!.id) throw new Error('checkpoint write fault');
    return captureAfter(...args);
  });
  send(env, taskId, '开始交付', 'launch-failure', { focusSeatId: author!.id });
  await waitFor(() => Boolean(rejectSend), 'adapter sending');
  send(env, taskId, '继续其它工作', 'queued-successor', { focusSeatId: successor!.id });
  await waitFor(() => env.store.tasks.getSeat(taskId, successor!.id)?.runtime === 'queued', 'other member waits for capacity');
  rejectSend(new Error('launch failed'));
  await waitFor(() => env.store.tasks.getSeat(taskId, author!.id)?.runtime === 'failed', 'failed seat released');
  await waitFor(() => env.agy.sent.some(({ input }) => input.text.includes('继续其它工作')), 'other seat drains');
  assert.equal(env.store.board.deliveriesFor(taskId, author!.id, ['delivered']).length, 0);
  assert.equal((env.store.board.lastSystemEvent(taskId, 'member_stopped')?.payload as { reason: string })?.reason, 'launch failed');
});

test('asynchronous foreign_commit audit writes retain the completed kernel turn identity', async (t) => {
  const env = useEnv(t);
  const { taskId } = await newTask(env, 'codex');
  let resolveCommit!: (move: { from: string; to: string }) => void;
  t.mock.method(
    env.worktrees,
    'detectForeignCommit',
    () =>
      new Promise((resolve) => {
        resolveCommit = resolve;
      }),
  );
  send(env, taskId, '开始回合', 'foreign-commit');
  await waitFor(() => env.codex.sent.length === 1, 'turn sent');
  const handle = env.codex.sent[0]!.handle;
  env.codex.text(handle, '完成');
  env.codex.finish(handle);
  await waitFor(() => Boolean(resolveCommit), 'asynchronous audit starts');
  resolveCommit({ from: '1'.repeat(40), to: '2'.repeat(40) });
  await waitFor(() => !!env.store.board.lastSystemEvent(taskId, 'foreign_commit'), 'audit recorded');
  const turn = env.orch.getTaskSnapshot(taskId).turnSummaries![0]!;
  const event = env.store.board.lastSystemEvent(taskId, 'foreign_commit')!;
  assert.equal(event.kernelTurnId, turn.kernelTurnId);
  assert.deepEqual((event.payload as { anchor: unknown }).anchor, { turn: turn.kernelTurnId });
});

test('task/create and checkpoint/fork sample connection sequence with the snapshot', async (t) => {
  const env = useEnv(t);
  const frames: RpcFrame[] = [];
  const connection = new RpcDispatcher(env.orch).attach((frame) => frames.push(frame));
  t.after(connection.detach);
  const sampleSeq = () => frames.filter((f) => f.kind === 'evt').at(-1)?.eventSeq ?? 0;
  const snapshot = env.orch.getTaskSnapshot.bind(env.orch);
  let sampled = 0;
  t.mock.method(env.orch, 'getTaskSnapshot', (taskId: Parameters<typeof snapshot>[0]) => {
    sampled = sampleSeq();
    queueMicrotask(() => env.orch.renameTask(taskId, 'A newer event'));
    return snapshot(taskId);
  });
  await connection.handleFrame({
    kind: 'req',
    id: 1,
    method: 'task/create',
    params: {
      title: 'Source',
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    },
  });
  const read = (id: number) => {
    const response = frames.find((frame) => frame.kind === 'res' && frame.id === id);
    assert.ok(response?.kind === 'res' && response.ok);
    const result = response.result as CreatedTaskSnapshot;
    assert.ok(sampled > 0);
    assert.equal(result.asOfEventSeq, sampled);
    assert.ok(sampleSeq() > result.asOfEventSeq, 'a queued event after the read is newer than the snapshot');
    return result;
  };
  const created = read(1);
  send(env, created.task.id, '准备分叉', 'fork-source');
  await waitFor(() => env.codex.sent.length === 1, 'source turn');
  const handle = env.codex.sent[0]!.handle;
  env.codex.text(handle, '回复');
  env.codex.finish(handle);
  const answer = board(env, created.task.id).find((event) => event.body === '回复')!;
  assert.ok(answer);
  await connection.handleFrame({
    kind: 'req',
    id: 2,
    method: 'checkpoint/fork',
    params: {
      taskId: created.task.id,
      turnSeq: answer.seq,
      phase: 'before',
    },
  });
  assert.notEqual(read(2).task.id, created.task.id);
});

test('finalizing a failed member turn budgets an oversized failure reason', async (t) => {
  const env = useEnv(t);
  env.claude.autoFinish = true;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [author] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '作者', backend: 'codex', modelId: '模型🚀'.repeat(2500), access: 'read' },
  ]);
  await env.orch.setSeatPermission(taskId, leadId, 'full_access', true);
  env.store.tasks.updateSeatExt(taskId, author!.id, { crashCount: 2 });
  send(env, taskId, '开始交付', 'large-failure', { focusSeatId: author!.id });
  await waitFor(() => env.codex.sent.length === 1, 'member turn');
  const { handle, turnId } = env.codex.sent[0]!;
  env.codex.emitNorm({
    type: 'error',
    backend: 'codex',
    sessionId: handle.sessionId,
    turnId,
    at: Date.now(),
    kind: 'backend',
    message: 'HTTP 503 unavailable',
    retryable: true,
  });
  env.codex.finish(handle, 'error');
  await waitFor(() => env.store.tasks.getSeat(taskId, author!.id)?.runtime === 'failed', 'member turn finalized');
  const failure = env.store.board.lastSystemEvent(taskId, 'member_stopped')!;
  const { reason } = failure.payload as { reason: string };
  assert.match(reason, /服务暂不可用.*…$/);
  assert.ok(payloadBytes(failure.payload) <= payloadBudgetFor('system:member_stopped'));
  assert.equal(env.orch.getTaskSnapshot(taskId).turnSummaries!.find((s) => s.seatId === author!.id)?.stopReason, 'error');
});

for (const statusReason of ['host_shutdown', 'host_crash'])
  test('restart waits for explicit continuation: ' + statusReason, async (t) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'continue-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const opts = { dataDir, dbPath: path.join(dataDir, 'kernel.sqlite'), startMcp: false };
    const original = makeFakeAdapters(false);
    const first = await createKernel({ ...opts, adapters: original });
    first.orchestrator.sessions.setRecoverySettings({ autoResumeOnRestart: false });
    const { task } = await first.orchestrator.createTask({
      projectDir: null,
      lead: { backend: 'codex', modelId: 'm', effort: null },
      permission: 'ask',
    });
    first.orchestrator.sendMessage({ taskId: task.id, text: '检查', mentions: [], focusSeatId: null, clientMessageId: 'start' });
    await waitFor(() => original.codex.sent.length === 1, 'running');
    const nativeId = original.codex.sent[0]!.handle.nativeId;
    await first.close();
    if (statusReason === 'host_crash') {
      const db = new Store(opts.dbPath);
      db.tasks.updateSeat(task.id, task.leadSeatId, { runtime: 'running', statusReason: null });
      db.close();
    }
    const adapters = makeFakeAdapters(false);
    const next = await createKernel({ ...opts, adapters });
    t.after(() => next.close());
    assert.equal(next.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, statusReason);
    assert.equal(adapters.codex.sent.length, 0);
    await next.orchestrator.retrySeat(task.id, task.leadSeatId);
    await waitFor(() => adapters.codex.sent.length === 1, 'continued');
    assert.match(adapters.codex.sent[0]!.input.text, /先核对.*不要盲目重做/);
    assert.equal(adapters.codex.opened[0]!.opts.resumeNativeId, nativeId);
  });
