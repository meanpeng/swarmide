import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pickOption } from '../src/adapters/agy-protocol';
import { createKernel } from '../src/kernel';
import { FlowAdapter, flush, hireSeats, makeFakeAdapters } from './helpers/flow';
import { memoryKernel } from './helpers/kernel';

test('orchestrator: workspace member inheritance & staffing -> two-round review limit reaches lead arbitration', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-orch-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters, orchestrator: { maxReviewRounds: 2 } });
  try {
    const t1 = await k.orchestrator.createTask({
      title: 'T1',
      projectDir: dir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const lead = t1.seats[0]!;
    const [dev, rev] = await hireSeats(k.orchestrator, t1.task.id, lead.id, [
      { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['开发'] },
    ]);

    // New task in same workspace inherits approved members with independent seat IDs
    const t2 = await k.orchestrator.createTask({
      title: 'T2',
      projectDir: dir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    assert.ok(t2.seats.some((s) => s.handle === '开发' && s.id !== dev!.id));

    // Two-round review limit -> the lead's arbitration
    const asg = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: lead.id, role: 'lead' }, 'assign', {
      title: '测试派活',
      seatHandle: '开发',
      brief: '实现核心逻辑',
    })) as { assignmentId: string };
    const b1 = [{ file: 'src/a.ts', line: 10, repro: 'npm test', why: 'bug 1' }];
    const s1 = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: asg.assignmentId,
      summary: 'r1',
    })) as { deliverySha: string; reviewRound: number };
    const v1 = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: rev!.id, role: 'member' }, 'review_verdict', {
      assignmentId: asg.assignmentId,
      round: s1.reviewRound,
      reviewedSha: s1.deliverySha,
      verdict: 'changes_requested',
      blockers: b1,
    })) as { state: string };
    assert.equal(v1.state, 'changes_requested');
    const s2 = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: asg.assignmentId,
      summary: 'r2',
    })) as { deliverySha: string; reviewRound: number };
    const v2 = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: rev!.id, role: 'member' }, 'review_verdict', {
      assignmentId: asg.assignmentId,
      round: s2.reviewRound,
      reviewedSha: s2.deliverySha,
      verdict: 'changes_requested',
      blockers: b1,
    })) as { state: string; arbitrating: boolean };
    assert.equal(v2.state, 'arbitrating');
    assert.equal(v2.arbitrating, true);
  } finally {
    await k.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orchestrator: concurrency limits (lead dedicated slot) and quota_blocked without fallback', async (t) => {
  const adapters = makeFakeAdapters();
  const claude = adapters['claude-code'] as FlowAdapter;
  claude.autoFinish = false;
  const k = await memoryKernel(t, adapters, { orchestrator: { maxGlobalConcurrent: 1, maxPerBackendConcurrent: 1 } });
  const snap = await k.orchestrator.createTask({
    title: 'Limits',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const taskId = snap.task.id,
    lead = snap.seats[0]!;
  const [m1, m2] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '甲', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
    { handle: '乙', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
  ]);

  // Member occupies global=1 / perBackend=1; lead still gets its dedicated slot
  k.orchestrator.sendMessage({
    taskId,
    text: '@甲 工作',
    mentions: [{ seatId: m1!.id, handle: '甲', start: 0, end: 2 }],
    focusSeatId: null,
    clientMessageId: 'l1',
  });
  await flush(30);
  assert.equal(k.store.tasks.getSeat(taskId, m1!.id)!.runtime, 'running');
  k.orchestrator.sendMessage({
    taskId,
    text: '@乙 排队',
    mentions: [{ seatId: m2!.id, handle: '乙', start: 0, end: 2 }],
    focusSeatId: null,
    clientMessageId: 'l2',
  });
  await flush(30);
  assert.equal(k.store.tasks.getSeat(taskId, m2!.id)!.runtime, 'queued');
  k.orchestrator.sendMessage({ taskId, text: '主控并行', mentions: [], focusSeatId: null, clientMessageId: 'l3' });
  await flush(30);
  assert.equal(k.store.tasks.getSeat(taskId, lead.id)!.runtime, 'running');

  // Quota exhaustion blocks seat with gate (no cross-backend fallback)
  const m1Turn = claude.sent.find((s) => s.input.text.includes('工作'))!;
  claude.finish(m1Turn.handle, 'quota_exhausted');
  await flush(30);
  assert.equal(k.store.tasks.getSeat(taskId, m1!.id)!.runtime, 'quota_blocked');
  assert.ok(k.store.gates.pendingGates(taskId, ['quota_blocked']).length >= 1);
});

test('task flow: non-Git write lock, idempotent ask_user, compact board reads, and failed mail retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-non-git-task-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const snap = await k.orchestrator.createTask({
      title: 'Non-Git task flow',
      projectDir: dir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id,
      lead = snap.seats[0]!;

    // Non-git workspace: first write seat succeeds, second write seat fails provisioning (single-write lock)
    const [w1, w2] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '写一', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '写二', access: 'write', backend: 'antigravity', modelId: 'gemini-3' },
    ]);
    assert.equal(w1!.lifecycle, 'active');
    assert.equal(w2!.lifecycle, 'failed_provisioning');

    // ask_user gate -> answerAskUser resolves and wakes asker; repeat answer is idempotent
    const asked = (await k.orchestrator.handleMcpTool({ taskId, seatId: w1!.id, role: 'member' }, 'ask_user', {
      questions: [{ question: '用哪种格式？', options: ['JSON', 'YAML'] }],
    })) as { seq: number };
    assert.equal(k.store.gates.pendingGates(taskId, ['ask_user']).length, 1);
    const ans1 = k.orchestrator.answerAskUser({
      taskId,
      gateSeq: asked.seq as never,
      answers: [{ questionIndex: 0, selectedOptions: ['JSON'] }],
    });
    const ans2 = k.orchestrator.answerAskUser({
      taskId,
      gateSeq: asked.seq as never,
      answers: [{ questionIndex: 0, selectedOptions: ['JSON'] }],
    });
    assert.equal(ans1.gateSeq, ans2.gateSeq);
    assert.equal(k.store.gates.pendingGates(taskId, ['ask_user']).length, 0);

    // silent board_post creates zero deliveries & board_read strips agent steps by default
    const silent = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_post', {
      text: '静默记录',
      silent: true,
    })) as { seq: number; deliveredTo: string[] };
    assert.deepEqual(silent.deliveredTo, []);
    const read = (await k.orchestrator.handleMcpTool({ taskId, seatId: w1!.id, role: 'member' }, 'board_read', { seqs: [silent.seq] })) as {
      events: Array<Record<string, unknown>>;
    };
    assert.equal(read.events.length, 1);
    assert.equal('payload' in read.events[0]!, false);

    // 503 outage -> seat/retry requeues failed mail
    const claude = adapters['claude-code'] as FlowAdapter;
    let failOnce = true;
    claude.onSend = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('503 Service Unavailable');
      }
    };
    k.orchestrator.sendMessage({ taskId, text: '触发重试', mentions: [], focusSeatId: null, clientMessageId: 'r1' });
    await flush(30);
    assert.equal(k.store.tasks.getSeat(taskId, lead.id)!.runtime, 'failed');
    await k.orchestrator.retrySeat(taskId, lead.id);
    await flush(30);
    assert.equal(k.store.tasks.getSeat(taskId, lead.id)!.runtime, 'idle');
  } finally {
    await k.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('task allowlist stays task-scoped, Antigravity never widens once -> allow_always, 503 model switch retries once', async (t) => {
  assert.deepEqual(
    pickOption(
      [
        { id: 'always', kind: 'allow_always', label: 'A' },
        { id: 'no', kind: 'reject_once', label: 'N' },
      ],
      { decision: 'allow', scope: 'once' },
    ),
    { optionId: 'no', refusedAllow: true },
  );

  const adapters = makeFakeAdapters();
  const k = await memoryKernel(t, adapters);
  const t1 = await k.orchestrator.createTask({
    title: 'T1',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  const lead1 = t1.seats[0]!;
  k.store.workflow.addSessionAllow(t1.task.id, lead1.id, ['npm test'], Date.now());
  assert.equal(k.orchestrator.listTaskAllowlist(t1.task.id).length, 1);
  const t2 = await k.orchestrator.createTask({
    title: 'T2',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  assert.equal(k.orchestrator.listTaskAllowlist(t2.task.id).length, 0);

  // 503 failure -> switching model re-runs the failed mail once on the new backend
  const claude = adapters['claude-code'] as FlowAdapter;
  const codex = adapters.codex as FlowAdapter;
  claude.onSend = async () => {
    throw new Error('503 Service Unavailable');
  };
  k.orchestrator.sendMessage({ taskId: t2.task.id, text: 'hello', mentions: [], focusSeatId: null, clientMessageId: 'm1' });
  await flush(30);
  assert.equal(k.store.tasks.getSeat(t2.task.id, t2.seats[0]!.id)!.runtime, 'failed');
  await k.orchestrator.setSeatModel(t2.task.id, t2.seats[0]!.id, { backend: 'codex', modelId: 'gpt-5', effort: null });
  await flush(30);
  assert.equal(codex.sent.length, 1);
});
