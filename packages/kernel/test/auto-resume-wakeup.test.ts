import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AUTO_RESUME_MAX_AGE_MS,
  hostResumeBlockedReason,
  type AssignmentId,
  type BoardSeq,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import { Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { waitFor } from './helpers/adapters';
import { FlowAdapter, hireSeats, makeFakeAdapters } from './helpers/flow';

function tempDb(t: test.TestContext, prefix: string) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  let clock = 100_000;
  return {
    dataDir,
    dbPath: path.join(dataDir, 'kernel.sqlite'),
    base: { dataDir, dbPath: path.join(dataDir, 'kernel.sqlite'), startMcp: false, now: () => clock },
    tick: (ms: number) => (clock += ms),
    now: () => clock,
  };
}

function makeGitRepo(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir });
  return dir;
}

function simulateHostCrash(dbPath: string, taskId: TaskId, seatIds: readonly SeatId[]) {
  const db = new Store(dbPath);
  try {
    for (const seatId of seatIds) {
      db.tasks.updateSeat(taskId, seatId, { runtime: 'running', statusReason: null });
      const stuck = db.board.deliveriesFor(taskId, seatId, ['unknown_outcome']).map((d) => d.seq);
      if (stuck.length) {
        db.board.setDeliveryState(taskId, seatId, stuck, 'pending', 100);
        db.board.setDeliveryState(taskId, seatId, stuck, 'delivered', 100);
      }
      const seat = db.tasks.getSeat(taskId, seatId);
      if (seat?.currentSessionId) db.runtime.updateSession(seat.currentSessionId, { state: 'ready', closedAt: null });
    }
  } finally {
    db.close();
  }
}

test('Scenario A: answering ask_user after restart wakes awaiting_user lead, clears banner, and preserves unknown_outcome with notice', async (t) => {
  const { base, tick } = tempDb(t, 'wake-ask-user-');
  const a1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...base, adapters: a1 });
  const { task } = await k1.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '先问我再继续', mentions: [], focusSeatId: null, clientMessageId: 'ask-orig' });
  await waitFor(() => a1.codex.sent.length === 1, 'lead running');
  const ask = (await k1.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'ask_user', {
    questions: [{ question: '选哪个方案？', options: ['方案A', '方案B'] }],
  })) as { seq: BoardSeq };
  k1.orchestrator.pauseAskUserTimeout({ taskId: task.id, gateSeq: ask.seq });
  await k1.close();

  tick(5_000);
  const a2 = makeFakeAdapters(false);
  const k2 = await createKernel({ ...base, adapters: a2 });
  t.after(() => k2.close());
  await waitFor(
    () => k2.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason === hostResumeBlockedReason('awaiting_user'),
    'lead marked awaiting_user',
  );
  assert.equal(a2.codex.sent.length, 0, 'does not auto-resume while awaiting user answer');

  await k2.rpc.call('gate/answerAskUser', {
    taskId: task.id,
    gateSeq: ask.seq,
    answers: [{ questionIndex: 0, selectedOptions: ['方案A'] }],
  });
  await waitFor(() => a2.codex.sent.length === 1, 'lead wakes immediately on user answer');

  const lead = k2.store.tasks.getSeat(task.id, task.leadSeatId)!;
  assert.equal(lead.runtime, 'running');
  assert.equal(lead.statusReason, null, 'recovery banner clears once woken');
  assert.equal(k2.store.board.deliveriesFor(task.id, task.leadSeatId, ['pending']).length, 0);
  assert.equal(k2.store.board.deliveriesFor(task.id, task.leadSeatId, ['unknown_outcome']).length, 1, 'prior unknown_outcome preserved');
  const prompt = a2.codex.sent[0]!.input.text;
  assert.match(prompt, /上次中断提示.*#1.*执行结果未知/);
  assert.match(prompt, /方案A/);
  assert.doesNotMatch(prompt, /先问我再继续/, 'does not silently redo prior unknown_outcome message');
});

test('Scenario B: lead assign wakes >24h expired member and switch-off host_shutdown member, while old deliveries stay blocked', async (t) => {
  const { base, tick } = tempDb(t, 'wake-assign-');
  const a1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...base, adapters: a1 });
  const { task } = await k1.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const [mExpired, mSwitchOff] = await hireSeats(k1.orchestrator, task.id, task.leadSeatId, [
    { handle: '侦察', backend: 'codex', modelId: 'm', access: 'read' },
    { handle: '关开关', backend: 'antigravity', modelId: 'm', access: 'read' },
  ]);
  k1.orchestrator.sendMessage({ taskId: task.id, text: '旧任务1', mentions: [], focusSeatId: mExpired!.id, clientMessageId: 'old-exp' });
  await waitFor(() => a1.codex.sent.length === 1, 'expired candidate running');
  await k1.close();

  // >24h restart -> mExpired becomes host_resume_blocked:expired.
  tick(AUTO_RESUME_MAX_AGE_MS + 60_000);
  const a2 = makeFakeAdapters(false);
  const k2 = await createKernel({ ...base, adapters: a2 });
  await waitFor(
    () => k2.store.tasks.getSeat(task.id, mExpired!.id)?.statusReason === hostResumeBlockedReason('expired'),
    'member marked expired',
  );
  assert.equal(a2.codex.sent.length, 0);

  await k2.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'assign', {
    seatHandle: '侦察',
    title: '新派活',
    brief: '执行新调研',
    context: 'keep',
  });
  await waitFor(() => a2.codex.sent.length === 1, 'assign wakes expired member');
  assert.equal(k2.store.tasks.getSeat(task.id, mExpired!.id)?.statusReason, null);
  assert.match(a2.codex.sent[0]!.input.text, /执行新调研/);
  assert.match(a2.codex.sent[0]!.input.text, /上次中断提示/);
  assert.equal(k2.store.board.deliveriesFor(task.id, mExpired!.id, ['unknown_outcome']).length, 1);

  // Now disable auto-resume, leave mSwitchOff with both an in-flight turn AND a queued pre-shutdown message.
  await k2.rpc.call('recoverySettings/set', { autoResumeOnRestart: false });
  k2.orchestrator.sendMessage({
    taskId: task.id,
    text: '旧任务2',
    mentions: [],
    focusSeatId: mSwitchOff!.id,
    clientMessageId: 'old-off-1',
  });
  await waitFor(() => a2.antigravity.sent.length === 1, 'mSwitchOff running');
  k2.orchestrator.sendMessage({
    taskId: task.id,
    text: '中断前排队消息',
    mentions: [],
    focusSeatId: mSwitchOff!.id,
    clientMessageId: 'old-off-q',
    followUpMode: 'queue',
  });
  assert.equal(k2.store.board.listQueued(task.id).filter((q) => q.seatId === mSwitchOff!.id).length, 1);
  await k2.close();

  tick(5_000);
  const a3 = makeFakeAdapters(false);
  const k3 = await createKernel({ ...base, adapters: a3 });
  t.after(() => k3.close());
  await new Promise((r) => setTimeout(r, 40));

  // Switch is OFF: pre-shutdown queued message must NOT auto-start the seat!
  assert.equal(a3.antigravity.sent.length, 0, 'old queued message does not jump the gun when switch is off');
  assert.equal(k3.store.tasks.getSeat(task.id, mSwitchOff!.id)?.statusReason, 'host_shutdown');

  // New assign after restart wakes the host_shutdown member immediately.
  await k3.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'assign', {
    seatHandle: '关开关',
    title: '新派工',
    brief: '开关关闭后新活',
    context: 'keep',
  });
  await waitFor(() => a3.antigravity.sent.length === 1, 'assign wakes host_shutdown member when switch is off');
  assert.equal(k3.store.tasks.getSeat(task.id, mSwitchOff!.id)?.statusReason, null);
  assert.match(a3.antigravity.sent[0]!.input.text, /开关关闭后新活/);
});

test('all other delivery sources wake host-interrupted seats: board_post, report_done, review_request, review_verdict, staffing/decide, review/decideEscalation, command request/response', async (t) => {
  const { base, tick, now } = tempDb(t, 'wake-sources-');
  const repoDir = makeGitRepo(t, 'wake-sources-repo-');
  const a1 = makeFakeAdapters(false);
  const k1 = await createKernel({
    ...base,
    adapters: a1,
    orchestrator: {
      maxReviewRounds: 2,
      commandRunner: async () => ({ exitCode: 0, timedOut: false, output: 'cmd-ok' }),
    },
  });
  // Disable auto-resume so interrupted seats stay in host_shutdown and we can test each delivery source waking them.
  await k1.rpc.call('recoverySettings/set', { autoResumeOnRestart: false });
  const { task } = await k1.orchestrator.createTask({
    projectDir: repoDir as never,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const [author, checker, helper] = await hireSeats(k1.orchestrator, task.id, task.leadSeatId, [
    { handle: '作者', backend: 'codex', modelId: 'm', access: 'write' },
    { handle: '审查', backend: 'antigravity', modelId: 'm', access: 'read' },
    { handle: '助手', backend: 'codex', modelId: 'm', access: 'read' },
  ]);

  // Assign author (checked by checker) and helper (read-only).
  const aWrite = (await k1.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'assign', {
    seatHandle: '作者',
    title: '写代码',
    brief: '改文件并提审',
    checkers: ['审查'],
  })) as { assignmentId: AssignmentId };
  const aRead = (await k1.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'assign', {
    seatHandle: '助手',
    title: '调研',
    brief: '汇报结果',
  })) as { assignmentId: AssignmentId };
  await waitFor(() => a1.codex.sent.length === 2, 'author + helper running');

  // Put lead & checker into running turns too so all 4 enter host_shutdown on close.
  k1.orchestrator.sendMessage({ taskId: task.id, text: 'lead-init', mentions: [], focusSeatId: null, clientMessageId: 'l-init' });
  k1.orchestrator.sendMessage({ taskId: task.id, text: 'chk-init', mentions: [], focusSeatId: checker!.id, clientMessageId: 'c-init' });
  await waitFor(() => a1['claude-code'].sent.length >= 1 && a1.antigravity.sent.length === 1, 'lead + checker running');
  await k1.close();

  // Helper to restart with fresh fake adapters and verify host_shutdown seats do NOT auto-start.
  const reboot = async () => {
    tick(2_000);
    const adapters = makeFakeAdapters(false);
    const k = await createKernel({
      ...base,
      adapters,
      orchestrator: {
        maxReviewRounds: 2,
        commandRunner: async () => ({ exitCode: 0, timedOut: false, output: 'cmd-ok' }),
      },
    });
    return { k, adapters };
  };

  // 1. board_post directed wakes host_shutdown target (helper); report_done wakes host_shutdown lead.
  {
    const { k, adapters } = await reboot();
    assert.equal(k.store.tasks.getSeat(task.id, helper!.id)?.statusReason, 'host_shutdown');
    assert.equal(k.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, 'host_shutdown');

    await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: author!.id, role: 'member' }, 'board_post', {
      text: '同步一下进展',
      to: ['助手'],
    });
    await waitFor(() => adapters.codex.sent.some((s) => s.input.text.includes('同步一下进展')), 'board_post wakes target');
    assert.equal(k.store.tasks.getSeat(task.id, helper!.id)?.statusReason, null);

    await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: helper!.id, role: 'member' }, 'report_done', {
      assignmentId: aRead.assignmentId,
      summary: '调研完成结论',
    });
    await waitFor(() => adapters['claude-code'].sent.some((s) => s.input.text.includes('调研完成结论')), 'report_done wakes lead');
    assert.equal(k.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, null);

    // 2. submit_for_review (review_request) wakes host_shutdown checker; review_verdict wakes host_shutdown author.
    const authorWt = k.store.runtime.worktree(task.id, author!.id)!;
    fs.writeFileSync(path.join(authorWt.path, 'feat.txt'), 'v1\n');
    const submitted = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: author!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: aWrite.assignmentId,
      title: '首轮提交',
      summary: '实现 feat.txt',
    })) as { deliverySha: string };
    await waitFor(() => adapters.antigravity.sent.some((s) => s.input.text.includes('实现 feat.txt')), 'review_request wakes checker');
    assert.equal(k.store.tasks.getSeat(task.id, checker!.id)?.statusReason, null);

    // Put author back to host_shutdown on next reboot to test review_verdict waking author.
    await k.close();
    const { k: k2, adapters: adapters2 } = await reboot();
    assert.equal(k2.store.tasks.getSeat(task.id, author!.id)?.statusReason, 'host_shutdown');
    await k2.orchestrator.handleMcpTool({ taskId: task.id, seatId: checker!.id, role: 'member' }, 'review_verdict', {
      assignmentId: aWrite.assignmentId,
      round: 1,
      reviewedSha: submitted.deliverySha,
      verdict: 'changes_requested',
      blockers: [{ file: 'feat.txt', line: 1, why: '缺边界校验', repro: '输入空字符串' }],
      suggestions: [],
    });
    await waitFor(() => adapters2.codex.sent.some((s) => s.input.text.includes('缺边界校验')), 'review_verdict wakes author');
    assert.equal(k2.store.tasks.getSeat(task.id, author!.id)?.statusReason, null);

    // 3. request_command wakes host_shutdown lead, and respond_command wakes host_shutdown author.
    await k2.close();
    const { k: k3, adapters: adapters3 } = await reboot();
    assert.equal(k3.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, 'host_shutdown');
    const cmdReq = (await k3.orchestrator.handleMcpTool({ taskId: task.id, seatId: author!.id, role: 'member' }, 'request_command', {
      assignmentId: aWrite.assignmentId,
      command: 'echo hello',
      reason: '验证输出',
    })) as { requestId: string };
    await waitFor(() => adapters3['claude-code'].sent.some((s) => s.input.text.includes(cmdReq.requestId)), 'request_command wakes lead');

    assert.equal(k3.store.tasks.getSeat(task.id, author!.id)?.statusReason, 'host_shutdown');
    await k3.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'respond_command', {
      requestId: cmdReq.requestId,
      decision: 'allow',
      reason: '安全命令放行',
    });
    await waitFor(() => adapters3.codex.sent.some((s) => s.input.text.includes('cmd-ok')), 'respond_command wakes author');
    assert.equal(k3.store.tasks.getSeat(task.id, author!.id)?.statusReason, null);

    // 4. staffing/decide wakes host_resume_blocked:awaiting_user lead and clears banner.
    await k3.rpc.call('recoverySettings/set', { autoResumeOnRestart: true });
    const prop = k3.orchestrator.proposeStaffing(task.id, task.leadSeatId, '增援', [
      {
        handle: '增援',
        roleCategory: 'verify',
        access: 'read',
        model: { backend: 'codex', modelId: 'm', effort: null },
        charter: { responsibility: '验证', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [],
      },
    ]);
    await k3.close();

    tick(2_000);
    const adapters4 = makeFakeAdapters(false);
    const k4 = await createKernel({ ...base, adapters: adapters4, orchestrator: { maxReviewRounds: 2 } });
    await waitFor(
      () => k4.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason === hostResumeBlockedReason('awaiting_user'),
      'lead blocked awaiting staffing decision',
    );
    assert.equal(adapters4['claude-code'].sent.length, 0);

    await k4.rpc.call('staffing/decide', { taskId: task.id, proposalSeq: prop.proposalSeq, decision: 'reject' });
    await waitFor(() => adapters4['claude-code'].sent.length === 1, 'staffing/decide wakes awaiting_user lead');
    assert.equal(k4.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, null);

    // 5. review/decideEscalation wakes host_resume_blocked:awaiting_user lead and author on reopen, then review_verdict(approve) wakes host_shutdown lead.
    fs.writeFileSync(path.join(authorWt.path, 'feat.txt'), 'v2\n');
    const sub2 = (await k4.orchestrator.handleMcpTool({ taskId: task.id, seatId: author!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: aWrite.assignmentId,
      title: '第二轮提交',
      summary: '补齐边界校验',
    })) as { deliverySha: string };
    await k4.orchestrator.handleMcpTool({ taskId: task.id, seatId: checker!.id, role: 'member' }, 'review_verdict', {
      assignmentId: aWrite.assignmentId,
      round: 2,
      reviewedSha: sub2.deliverySha,
      verdict: 'changes_requested',
      blockers: [{ file: 'feat.txt', line: 1, why: '仍有分歧', repro: '边界用例' }],
      suggestions: [],
      stopReview: true,
    });
    await k4.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'arbitrate', {
      assignmentId: aWrite.assignmentId,
      decision: 'escalate',
      rationale: '请用户裁决验收口径',
    });
    const escGate = k4.store.gates.pendingGates(task.id, ['review_escalation'])[0]!;
    await waitFor(
      () =>
        k4.store.tasks.getSeat(task.id, task.leadSeatId)?.runtime === 'running' &&
        k4.store.tasks.getSeat(task.id, author!.id)?.runtime === 'running',
      'lead and author active before restart',
    );
    await k4.close();

    tick(2_000);
    const adaptersEsc = makeFakeAdapters(false);
    const kEsc = await createKernel({ ...base, adapters: adaptersEsc, orchestrator: { maxReviewRounds: 2 } });
    await waitFor(
      () =>
        kEsc.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason === hostResumeBlockedReason('awaiting_user') &&
        kEsc.store.tasks.getSeat(task.id, author!.id)?.statusReason === hostResumeBlockedReason('awaiting_user'),
      'lead and author blocked awaiting review escalation decision',
    );
    assert.equal(adaptersEsc['claude-code'].sent.length, 0);
    assert.equal(adaptersEsc.codex.sent.length, 0);

    await kEsc.rpc.call('review/decideEscalation', { taskId: task.id, gateSeq: escGate.seq, decision: 'reopen' });
    await waitFor(
      () => adaptersEsc['claude-code'].sent.length === 1 && adaptersEsc.codex.sent.length === 1,
      'review/decideEscalation wakes both awaiting_user lead and author',
    );
    assert.equal(kEsc.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, null);
    assert.equal(kEsc.store.tasks.getSeat(task.id, author!.id)?.statusReason, null);

    // 6. review_verdict(approve) wakes host_shutdown lead when switch is off.
    await kEsc.rpc.call('recoverySettings/set', { autoResumeOnRestart: false });
    fs.writeFileSync(path.join(authorWt.path, 'feat.txt'), 'v3\n');
    const sub3 = (await kEsc.orchestrator.handleMcpTool({ taskId: task.id, seatId: author!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: aWrite.assignmentId,
      title: '第三轮提交',
      summary: '按裁决修完',
    })) as { deliverySha: string };
    await kEsc.close();

    const { k: k5, adapters: adapters5 } = await reboot();
    t.after(() => k5.close());
    assert.equal(k5.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, 'host_shutdown');
    await k5.orchestrator.handleMcpTool({ taskId: task.id, seatId: checker!.id, role: 'member' }, 'review_verdict', {
      assignmentId: aWrite.assignmentId,
      round: 3,
      reviewedSha: sub3.deliverySha,
      verdict: 'approve',
      blockers: [],
      suggestions: [],
    });
    await waitFor(() => adapters5['claude-code'].sent.length === 1, 'review_verdict approve wakes host_shutdown lead');
    assert.equal(k5.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, null);
    assert.ok(now() > 0);
  }
});

test('recoverVerification wakes non-loop host_shutdown author after MCP attach, while loop-blocked seat stays blocked across 2 restarts', async (t) => {
  const { base, dbPath, tick } = tempDb(t, 'wake-verify-and-loop-');
  const a1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...base, adapters: a1 });
  const { task } = await k1.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const [author] = await hireSeats(k1.orchestrator, task.id, task.leadSeatId, [
    { handle: '作者', backend: 'codex', modelId: 'm', access: 'read' },
  ]);

  // First, prove non-loop host_shutdown author wakes for delivery_verification_interrupted when switch is OFF.
  await k1.rpc.call('recoverySettings/set', { autoResumeOnRestart: false });
  k1.store.workflow.insertAssignment({
    id: 'asg_verify_1' as AssignmentId,
    taskId: task.id,
    seatId: author!.id,
    title: '验证中断测试',
    brief: '测试',
    state: 'verifying',
    reviewRound: 0,
    checkerSeatIds: [],
    deliverySha: 'abc',
    createdAt: 100_000,
    updatedAt: 100_000,
  });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '提交中', mentions: [], focusSeatId: author!.id, clientMessageId: 'v-1' });
  await waitFor(() => a1.codex.sent.length === 1, 'author running');
  await k1.close();

  tick(2_000);
  const a2 = makeFakeAdapters(false);
  const k2 = await createKernel({ ...base, adapters: a2 });
  await waitFor(() => a2.codex.sent.length === 1, 'recoverVerification wakes non-loop author');
  assert.match(a2.codex.sent[0]!.input.text, /验证未能完成，请重新提审/);
  assert.equal(k2.store.tasks.getSeat(task.id, author!.id)?.statusReason, null);
  a2.codex.finish(a2.codex.sent[0]!.handle, 'end_turn');
  await waitFor(() => k2.store.tasks.getSeat(task.id, author!.id)?.runtime === 'idle', 'author idle');

  // Now enable auto-resume and trigger a crash loop + verifying assignment on Crash #2.
  await k2.rpc.call('recoverySettings/set', { autoResumeOnRestart: true });
  k2.orchestrator.sendMessage({ taskId: task.id, text: '循环测试', mentions: [], focusSeatId: author!.id, clientMessageId: 'loop-1' });
  await waitFor(() => a2.codex.sent.length === 2, 'author running loop-1');
  await k2.close();
  simulateHostCrash(dbPath, task.id, [author!.id]);

  // Restart #1: auto-resumes once.
  tick(2_000);
  const a3 = makeFakeAdapters(false);
  const k3 = await createKernel({ ...base, adapters: a3 });
  await waitFor(() => a3.codex.sent.length === 1, 'auto-resumed once');
  // Put assignment back into verifying before Crash #2 so recoverVerification emits a kernel event on Restart #2!
  k3.store.workflow.updateAssignment(task.id, 'asg_verify_1' as AssignmentId, { state: 'verifying' }, 105_000);
  await k3.close();
  simulateHostCrash(dbPath, task.id, [author!.id]);

  // Restart #2: must detect loop and NOT be woken by recoverVerification or seat_resume_blocked!
  tick(2_000);
  const a4 = makeFakeAdapters(false);
  const k4 = await createKernel({ ...base, adapters: a4 });
  await waitFor(
    () => k4.store.tasks.getSeat(task.id, author!.id)?.statusReason === hostResumeBlockedReason('loop'),
    'marked loop on restart #2',
  );
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(a4.codex.sent.length, 0, 'loop seat not woken on restart #2 even with recoverVerification');
  await k4.close();

  // Restart #3: still stays blocked without waking from any kernel event or stall check!
  tick(2_000);
  const a5 = makeFakeAdapters(false);
  const k5 = await createKernel({ ...base, adapters: a5 });
  t.after(() => k5.close());
  k5.orchestrator.mailbox.checkStall(task.id);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(a5.codex.sent.length, 0, 'loop seat stays blocked on restart #3');
  assert.equal(k5.store.tasks.getSeat(task.id, author!.id)?.statusReason, hostResumeBlockedReason('loop'));
});

test('createKernel does not block on slow probeBackends, holds old deliveries during probe, and closes safely mid-probe', async (t) => {
  const { base, tick } = tempDb(t, 'wake-nonblocking-probe-');
  const a1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...base, adapters: a1 });
  const { task } = await k1.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '中断任务', mentions: [], focusSeatId: null, clientMessageId: 'nb-1' });
  await waitFor(() => a1.codex.sent.length === 1, 'lead running');
  k1.orchestrator.sendMessage({
    taskId: task.id,
    text: '中断前排队',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'nb-q',
    followUpMode: 'queue',
  });
  await k1.close();

  // Restart #1: slow probe held open -> createKernel resolves immediately, old queued mail does NOT jump the gun, close exits cleanly!
  tick(2_000);
  const a2 = makeFakeAdapters(false);
  let releaseProbe!: () => void;
  const heldProbe = new Promise<void>((r) => {
    releaseProbe = r;
  });
  a2.codex.probe = async () => {
    await heldProbe;
    return a2.codex.capabilities;
  };
  const k2 = await createKernel({ ...base, adapters: a2 });
  // createKernel returned BEFORE probe resolved!
  assert.equal(a2.codex.sent.length, 0, 'old deliveries held while probeBackends is still in flight');
  // Closing while probe is still pending must resolve immediately without hanging or throwing SQLite errors.
  await k2.close();
  releaseProbe();

  // Restart #2: once slow probe finishes, auto-resume runs cleanly.
  tick(2_000);
  const a3 = makeFakeAdapters(false);
  let releaseProbe3!: () => void;
  const heldProbe3 = new Promise<void>((r) => {
    releaseProbe3 = r;
  });
  a3.codex.probe = async () => {
    await heldProbe3;
    return a3.codex.capabilities;
  };
  const k3 = await createKernel({ ...base, adapters: a3 });
  t.after(() => k3.close());
  assert.equal(a3.codex.sent.length, 0, 'still waiting on probe');
  releaseProbe3();
  await waitFor(() => a3.codex.sent.length === 1, 'auto-resumes once probe resolves');
  assert.match(a3.codex.sent[0]!.input.text, /应用重启后已自动继续/);
});

test('queue/sendNow wakes host-interrupted seat for both plain and pre-restart promoted queued items without letting pre-restart promotions jump the gun', async (t) => {
  const { base, tick } = tempDb(t, 'wake-send-now-');
  const a1 = { ...makeFakeAdapters(false), codex: new FlowAdapter('codex', 'none') };
  const k1 = await createKernel({ ...base, adapters: a1 });
  await k1.rpc.call('recoverySettings/set', { autoResumeOnRestart: false });
  const { task } = await k1.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const [member] = await hireSeats(k1.orchestrator, task.id, task.leadSeatId, [
    { handle: '队列测试', backend: 'codex', modelId: 'm', access: 'read' },
  ]);

  // Case 1 (lead): queued before restart without sendNowAt; Case 2 (member): queued AND promoted before restart!
  k1.orchestrator.sendMessage({ taskId: task.id, text: '主控旧回合', mentions: [], focusSeatId: null, clientMessageId: 'sn-l-0' });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '成员旧回合', mentions: [], focusSeatId: member!.id, clientMessageId: 'sn-m-0' });
  await waitFor(() => a1.codex.sent.length === 2, 'lead and member running');

  k1.orchestrator.sendMessage({
    taskId: task.id,
    text: '重启后点立即发送',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'sn-l-q',
    followUpMode: 'queue',
  });
  k1.orchestrator.sendMessage({
    taskId: task.id,
    text: '重启前已点优先发送',
    mentions: [],
    focusSeatId: member!.id,
    clientMessageId: 'sn-m-q',
    followUpMode: 'queue',
  });
  const preLeadQ = k1.store.board.listQueued(task.id).find((q) => q.clientMessageId === 'sn-l-q')!;
  const preMemberQ = k1.store.board.listQueued(task.id).find((q) => q.clientMessageId === 'sn-m-q')!;
  const prePromote = await k1.rpc.call('queue/sendNow', { taskId: task.id, queueId: preMemberQ.id });
  assert.equal(prePromote.outcome, 'pending', 'stays queued while non-steerable turn is active');
  assert.notEqual(k1.store.board.getQueued(task.id, preMemberQ.id)?.sendNowAt, null, 'sendNowAt set before restart');
  await k1.close();

  // Restart with auto-resume OFF: NEITHER plain queued item NOR pre-restart promoted item may auto-start!
  tick(5_000);
  const a2 = { ...makeFakeAdapters(false), codex: new FlowAdapter('codex', 'none') };
  const k2 = await createKernel({ ...base, adapters: a2 });
  t.after(() => k2.close());
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(a2.codex.sent.length, 0, 'neither plain nor pre-restart promoted queued message jumps the gun');
  assert.equal(k2.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, 'host_shutdown');
  assert.equal(k2.store.tasks.getSeat(task.id, member!.id)?.statusReason, 'host_shutdown');

  // Clicking Send Now on plain queued item after restart wakes lead immediately.
  const leadRes = await k2.rpc.call('queue/sendNow', { taskId: task.id, queueId: preLeadQ.id });
  assert.equal(leadRes.outcome, 'dispatched');
  await waitFor(() => a2.codex.sent.some((s) => s.input.text.includes('重启后点立即发送')), 'plain queued sendNow wakes lead');
  assert.equal(k2.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, null);
  assert.match(a2.codex.sent.find((s) => s.input.text.includes('重启后点立即发送'))!.input.text, /上次中断提示/);

  // Clicking Send Now on pre-restart promoted item after restart also wakes member immediately.
  const memberRes = await k2.rpc.call('queue/sendNow', { taskId: task.id, queueId: preMemberQ.id });
  assert.equal(memberRes.outcome, 'dispatched');
  await waitFor(() => a2.codex.sent.some((s) => s.input.text.includes('重启前已点优先发送')), 'pre-promoted sendNow wakes member');
  assert.equal(k2.store.tasks.getSeat(task.id, member!.id)?.statusReason, null);
});

test('loop block clears once a subsequent direct wakeup finishes end_turn (even with old unknown_outcome seat_resumed), and is not cleared by mere pending/crashed mail', async (t) => {
  const { base, dbPath, tick } = tempDb(t, 'wake-loop-clear-');
  const a1 = makeFakeAdapters(false);
  const k1 = await createKernel({ ...base, adapters: a1 });
  const { task } = await k1.orchestrator.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  k1.orchestrator.sendMessage({ taskId: task.id, text: '第一轮任务', mentions: [], focusSeatId: null, clientMessageId: 'lc-1' });
  await waitFor(() => a1.codex.sent.length === 1, 'turn 1 running');
  await k1.close();
  simulateHostCrash(dbPath, task.id, [task.leadSeatId]);

  // Restart #1: auto-resumes once, then crashes mid-auto-resume -> old seat_resumed becomes unknown_outcome.
  tick(2_000);
  const a2 = makeFakeAdapters(false);
  const k2 = await createKernel({ ...base, adapters: a2 });
  await waitFor(() => a2.codex.sent.length === 1, 'auto-resumed once');
  await k2.close();
  simulateHostCrash(dbPath, task.id, [task.leadSeatId]);

  // Restart #2: detected as loop.
  tick(2_000);
  const a3 = makeFakeAdapters(false);
  const k3 = await createKernel({ ...base, adapters: a3 });
  await waitFor(
    () => k3.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason === hostResumeBlockedReason('loop'),
    'marked loop on restart #2',
  );
  const oldResumeSeq = k3.store.execution
    .kernelEventsOfType(task.id, 'seat_resumed')
    .filter((e) => e.payload.seatId === task.leadSeatId)
    .at(-1)!.seq;
  assert.ok(
    k3.store.board.deliveriesFor(task.id, task.leadSeatId, ['unknown_outcome']).some((d) => d.seq === oldResumeSeq),
    'old seat_resumed delivery is unknown_outcome',
  );

  // User wakes loop seat directly (NOT retrySeat), but THIS turn ALSO crashes before end_turn -> must NOT clear loop!
  k3.orchestrator.sendMessage({ taskId: task.id, text: '中途又崩的新消息', mentions: [], focusSeatId: null, clientMessageId: 'lc-crash' });
  await waitFor(() => a3.codex.sent.length === 1, 'woken by direct message');
  await k3.close();
  simulateHostCrash(dbPath, task.id, [task.leadSeatId]);

  // Restart #3: still blocked as loop because no post-resume turn has finished with end_turn!
  tick(2_000);
  const a4 = makeFakeAdapters(false);
  const k4 = await createKernel({ ...base, adapters: a4 });
  await waitFor(
    () => k4.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason === hostResumeBlockedReason('loop'),
    'still loop when recovery turn never finished end_turn',
  );
  assert.equal(a4.codex.sent.length, 0);

  // Now user sends a direct message that wakes the seat AND finishes normally (end_turn).
  k4.orchestrator.sendMessage({ taskId: task.id, text: '正常收口的新消息', mentions: [], focusSeatId: null, clientMessageId: 'lc-ok' });
  await waitFor(() => a4.codex.sent.length === 1, 'woken by direct message #2');
  a4.codex.finish(a4.codex.sent[0]!.handle, 'end_turn');
  await waitFor(() => k4.store.tasks.getSeat(task.id, task.leadSeatId)?.runtime === 'idle', 'finished normally');
  assert.ok(
    k4.store.board.deliveriesFor(task.id, task.leadSeatId, ['unknown_outcome']).some((d) => d.seq === oldResumeSeq),
    'old seat_resumed delivery stays unknown_outcome',
  );

  // Start a completely independent new turn and exit mid-turn -> Restart #4 must auto-resume cleanly (no false loop)!
  k4.orchestrator.sendMessage({ taskId: task.id, text: '后续独立新回合', mentions: [], focusSeatId: null, clientMessageId: 'lc-next' });
  await waitFor(() => a4.codex.sent.length === 2, 'independent turn running');
  await k4.close();

  tick(2_000);
  const a5 = makeFakeAdapters(false);
  const k5 = await createKernel({ ...base, adapters: a5 });
  t.after(() => k5.close());
  await waitFor(() => a5.codex.sent.length === 1, 'independent interruption auto-resumes after earlier normal end_turn');
  assert.match(a5.codex.sent[0]!.input.text, /应用重启后已自动继续/);
  assert.equal(k5.store.tasks.getSeat(task.id, task.leadSeatId)?.statusReason, null);
});
