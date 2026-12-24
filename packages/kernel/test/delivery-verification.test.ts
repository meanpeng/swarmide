import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Assignment, DeliveryPreflightResult, StaffingRow } from '@swarmide/shared';
import { judgeSnapshot } from '../src/headless/run';
import { emptyCharter } from '../src/db/store';
import type { CheckedDelivery } from '../src/orchestrator/assignments/assignment-submission';
import { checkCandidate } from '../src/orchestrator/checks/delivery-preflight';
import { PER_CHECK_TIMEOUT_MS, reviewCheckCommand, spawnCapturedProcess } from '../src/orchestrator/checks/review-check-runner';
import { gitOrThrow } from '../src/worktree/git';
import { waitFor } from './helpers/adapters';
import { makeEnv } from './helpers/flow';

function staff(handle: string, access: 'read' | 'write'): StaffingRow {
  return {
    handle,
    charter: { ...emptyCharter(), responsibility: handle },
    model: { backend: 'antigravity', modelId: 'm', effort: null },
    access,
    checks: [],
  };
}

async function preflightTask(t: test.TestContext, testScript: string) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-delivery-preflight-'));
  const env = makeEnv();
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  await gitOrThrow(repo, ['init', '-b', 'main']);
  await gitOrThrow(repo, ['config', 'user.name', 'Test']);
  await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ scripts: { test: testScript } }));
  fs.writeFileSync(
    path.join(repo, 'check.cjs'),
    "const value = require('node:fs').readFileSync('feature.txt', 'utf8').trim(); if (value !== 'fixed') { console.log('feature is broken'); process.exitCode = 1; }",
  );
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'base');
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-m', 'base']);

  const { task } = await env.orch.createTask({
    title: '提审前检查',
    projectDir: repo,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const taskId = task.id,
    lead = { taskId, seatId: task.leadSeatId, role: 'lead' as const };
  await env.orch.handleMcpTool(lead, 'set_task_contract', { doneCriteria: ['功能通过检查'], deliveryChecks: ['test'] });
  const staffing = env.orch.proposeStaffing(taskId, lead.seatId, '测试', [staff('作者', 'write'), staff('审查', 'read')]);
  const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: staffing.proposalSeq, decision: 'approve' });
  const author = { taskId, seatId: seats.find((seat) => seat.handle === '作者')!.id, role: 'member' as const };
  const reviewer = seats.find((seat) => seat.handle === '审查')!;
  const assign = async (title: string) =>
    (
      (await env.orch.handleMcpTool(lead, 'assign', {
        title,
        seatHandle: '作者',
        brief: '实现功能',
        checkers: ['审查'],
      })) as { assignmentId: Assignment['id'] }
    ).assignmentId;
  const tree = env.store.runtime.worktree(taskId, author.seatId)!.path;
  const submit = (assignmentId: Assignment['id']) =>
    env.orch.handleMcpTool(author, 'submit_for_review', { assignmentId }) as Promise<CheckedDelivery>;
  const returned = () =>
    env.store.board
      .eventsAfter(taskId, 0, 1000)
      .filter((event) => event.kind === 'handoff' && (event.payload as { type?: string } | null)?.type === 'delivery_preflight_failed');
  return { env, taskId, lead, repo, author, reviewer, assign, tree, submit, returned };
}

test(
  'configured delivery checks run in the background and only clear a passing candidate for review',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const { env, taskId, lead, repo, author, reviewer, assign, tree, submit, returned } = await preflightTask(t, 'node check.cjs');
    const assignmentId = await assign('检查交付');
    fs.writeFileSync(path.join(tree, 'feature.txt'), 'broken');
    const rejected = await submit(assignmentId);
    assert.equal(rejected.status, 'checking');
    assert.equal(rejected.reviewRound, 0);
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'verifying');
    await assert.rejects(submit(assignmentId), /检查还在运行/);
    await waitFor(() => returned().length === 1, 'failed preflight handed back', 60_000);
    const failed = returned()[0]!;
    const failedPayload = failed.payload as {
      reason: string;
      assignmentId: string;
      deliverySha: string;
      preflight: Array<{ status: string; output?: string }>;
    };
    assert.equal(failedPayload.reason, 'failed');
    assert.equal(failedPayload.assignmentId, assignmentId);
    assert.equal(failedPayload.deliverySha, rejected.deliverySha);
    assert.equal(failedPayload.preflight[0]?.status, 'failed');
    assert.match(failedPayload.preflight[0]?.output ?? '', /feature is broken/);
    assert.ok(env.store.board.deliveriesFor(taskId, author.seatId, ['pending', 'delivered', 'consumed']).some((d) => d.seq === failed.seq));
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.reviewRound, 0);
    assert.equal(env.store.board.deliveriesFor(taskId, reviewer.id, ['pending', 'delivered', 'consumed']).length, 0);

    fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
    const accepted = await submit(assignmentId);
    assert.equal(accepted.status, 'checking');
    assert.notEqual(accepted.deliverySha, rejected.deliverySha);
    await waitFor(
      () => env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length > 0,
      'review request after passing checks',
      60_000,
    );
    const request = env.store.board.reviewRoundEvents(taskId, assignmentId, 1)[0]!;
    assert.ok(request.to.includes(reviewer.id));
    assert.match(request.body, /内核交付检查/);
    const requestPayload = request.payload as { deliverySha: string; preflight: Array<{ status: string }> };
    assert.equal(requestPayload.deliverySha, accepted.deliverySha);
    assert.equal(requestPayload.preflight[0]?.status, 'passed');
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'in_review');

    await env.orch.handleMcpTool({ taskId, seatId: reviewer.id, role: 'member' }, 'review_verdict', {
      assignmentId,
      round: 1,
      reviewedSha: accepted.deliverySha,
      verdict: 'approve',
    });
    const result = (await env.orch.handleMcpTool(lead, 'accept_and_merge', { assignmentId })) as {
      status: string;
      integrationWorktree: string;
      checks: DeliveryPreflightResult[];
    };
    assert.equal(result.status, 'merged');
    assert.equal(result.checks[0]?.status, 'passed');
    const receipt = env.store.board
      .feedPage(taskId, undefined, 100)
      .find((e) => e.kind === 'system' && e.payload.type === 'integration_check_result');
    assert.ok(receipt?.kind === 'system' && receipt.payload.type === 'integration_check_result');
    assert.equal(receipt.payload.assignmentId, assignmentId);
    assert.equal(fs.readFileSync(path.join(result.integrationWorktree, 'feature.txt'), 'utf8'), 'fixed');
    assert.equal(fs.readFileSync(path.join(repo, 'feature.txt'), 'utf8'), 'base');

    const followupId = await assign('修改检查入口');
    fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ scripts: { test: 'exit 0' } }));
    assert.equal((await submit(followupId)).status, 'checking');
    await waitFor(() => returned().length === 2, 'unavailable check handed back', 60_000);
    const unverified = returned().at(-1)!.payload as { reason: string; preflight: Array<{ status: string; output: string }> };
    assert.equal(unverified.reason, 'failed');
    assert.equal(unverified.preflight[0]?.status, 'failed');
    assert.match(unverified.preflight[0]!.output, /改写了检查入口/);
    assert.equal(env.store.board.reviewRoundEvents(taskId, followupId, 1).length, 0);
  },
);

test(
  'archiving a task cancels its running delivery checks without sending anything',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const { env, taskId, author, assign, tree, submit, returned } = await preflightTask(t, 'node -e "setTimeout(() => {}, 60000)"');
    const assignmentId = await assign('长检查');
    fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
    assert.equal((await submit(assignmentId)).status, 'checking');
    assert.equal(env.orch.assignments.hasPreflight(taskId), true);
    // The candidate is still `verifying`: reporting it done by id must not race the running check.
    await assert.rejects(env.orch.handleMcpTool(author, 'report_done', { assignmentId, summary: '完成' }), /交付正在检查/);
    await env.orch.archiveTask(taskId);
    assert.equal(env.orch.assignments.hasPreflight(taskId), false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(returned().length, 0);
    assert.equal(env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length, 0);
  },
);

test('missing or timed-out checks accompany the immutable candidate into review', async (t) => {
  const { env, taskId, assign, submit, returned } = await preflightTask(t, 'node check.cjs');
  const task = env.store.tasks.getTask(taskId)!;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  for (const [check, status] of [
    ['missing', 'unavailable'],
    ['test', 'timed_out'],
  ] as const) {
    const assignmentId = await assign(check);
    if (status === 'timed_out')
      t.mock.method(AbortSignal, 'timeout', (ms: number) => (ms === PER_CHECK_TIMEOUT_MS ? AbortSignal.abort() : timeout(ms)));
    env.store.tasks.updateTask(taskId, { contract: { ...task.contract!, deliveryChecks: [check] } }, Date.now());
    assert.equal((await submit(assignmentId)).status, 'checking');
    await waitFor(() => env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length > 0, 'unavailable check sent with evidence');
    const event = env.store.board.reviewRoundEvents(taskId, assignmentId, 1)[0]!;
    assert.equal((event.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]?.status, status);
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'in_review');
  }
  assert.equal(returned().length, 0);
});

test(
  'preflight remains busy through candidateContext and reports recording errors as failures',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const { env, taskId, assign, tree, submit, returned, author } = await preflightTask(t, 'node check.cjs');
    const assignmentId = await assign('写盘错误恢复');
    fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
    let rejectContext!: (error: Error) => void;
    t.mock.method(console, 'error', () => {});
    const candidate = t.mock.method(
      env.orch.deliveries,
      'candidateContext',
      () =>
        new Promise((_resolve, reject) => {
          rejectContext = reject;
        }),
    );
    assert.equal((await submit(assignmentId)).status, 'checking');
    await waitFor(() => Boolean(rejectContext), 'waiting for candidate context', 60_000);
    assert.equal(env.orch.assignments.hasPreflight(taskId), true);
    assert.equal(env.orch.rosterService.outstandingWorkReason(taskId, author.seatId), '正在执行提审检查');
    rejectContext(new Error('candidateContext fault'));
    await waitFor(() => returned().length === 1, 'internal recording fault handed back');
    const payload = returned()[0]!.payload as { reason: string; preflight: Array<{ command: string; status: string }> };
    assert.equal(payload.reason, 'failed');
    assert.deepEqual(
      payload.preflight.map((result) => [result.command, result.status]),
      [['npm run test', 'passed']],
    );
    assert.equal(env.store.board.checkFailuresSinceReview(taskId, assignmentId), 0);

    candidate.mock.restore();
  },
);

test('a candidate changed while checks run returns to working without a review request', async (t) => {
  const { env, taskId, assign, tree, submit, returned } = await preflightTask(t, 'node check.cjs');
  const task = env.store.tasks.getTask(taskId)!;
  env.store.tasks.updateTask(taskId, { contract: { ...task.contract!, deliveryChecks: ['missing'] } }, Date.now());
  const assignmentId = await assign('检查期间改动');
  let proceed!: () => void;
  let entered = false;
  const realInspect = env.worktrees.inspectSeatDelivery.bind(env.worktrees);
  t.mock.method(env.worktrees, 'inspectSeatDelivery', async (...args: Parameters<typeof realInspect>) => {
    entered = true;
    await new Promise<void>((resolve) => {
      proceed = resolve;
    });
    return realInspect(...args);
  });
  assert.equal((await submit(assignmentId)).status, 'checking');
  await waitFor(() => entered, 'checks reached candidate comparison');
  try {
    fs.writeFileSync(path.join(tree, 'feature.txt'), 'new candidate');
    await gitOrThrow(tree, ['add', '-A']);
    await gitOrThrow(tree, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'new candidate']);
  } finally {
    proceed();
  }
  await waitFor(() => returned().length === 1, 'outdated verification was discarded');
  assert.equal((returned()[0]!.payload as { reason: string }).reason, 'stale');
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'working');
  assert.equal(env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length, 0);
});

test('late review of unchecked report opens a linked assignment, while accepted review rejects before Git', async (t) => {
  const { env, taskId, lead, author, reviewer, tree, submit } = await preflightTask(t, 'node check.cjs');
  await env.orch.handleMcpTool(lead, 'set_task_contract', { doneCriteria: ['整理交付'], deliveryChecks: [] });
  const original = (await env.orch.handleMcpTool(lead, 'assign', { seatHandle: '作者', title: '迟到审查', brief: '实现' })) as {
    assignmentId: Assignment['id'];
  };
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'reported');
  const done = (await env.orch.handleMcpTool(author, 'report_done', { assignmentId: original.assignmentId, summary: '完成' })) as {
    seq: number;
  };
  assert.equal(env.store.workflow.getAssignment(taskId, original.assignmentId)?.state, 'accepted');
  const late = (await env.orch.handleMcpTool(author, 'submit_for_review', {
    assignmentId: original.assignmentId,
    checker: reviewer.handle,
    summary: '补提审',
  })) as CheckedDelivery;
  assert.ok(late.assignmentId);
  assert.notEqual(late.assignmentId, original.assignmentId);
  assert.equal(env.store.workflow.getAssignment(taskId, original.assignmentId)?.state, 'accepted');
  assert.ok(env.store.board.reviewRoundEvents(taskId, late.assignmentId, 1)[0]?.refs.includes(done.seq as never));
  await env.orch.handleMcpTool({ taskId, seatId: reviewer.id, role: 'member' }, 'review_verdict', {
    assignmentId: late.assignmentId,
    round: 1,
    reviewedSha: late.deliverySha,
    verdict: 'approve',
  });
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'still uncommitted');
  const before = await gitOrThrow(tree, ['rev-parse', 'HEAD']);
  await assert.rejects(submit(late.assignmentId), /不可提交审查/);
  assert.equal(await gitOrThrow(tree, ['rev-parse', 'HEAD']), before);
  assert.match(await gitOrThrow(tree, ['status', '--porcelain']), /feature.txt/);
});

test('startup returns an interrupted verification to its author without opening review', async (t) => {
  const { env, taskId, assign, author } = await preflightTask(t, 'node check.cjs');
  const assignmentId = await assign('重启中断检查');
  const candidate = 'a'.repeat(40);
  env.store.tx(() => {
    env.store.workflow.updateAssignment(taskId, assignmentId, { state: 'verifying', deliverySha: candidate }, Date.now());
    env.store.board.appendEvent({
      taskId,
      from: { kind: 'kernel' },
      kind: 'system',
      body: '启动验证',
      createdAt: Date.now(),
      payload: { type: 'delivery_verification_started', assignmentId, deliverySha: candidate, previousDeliverySha: null },
    });
  });
  await env.orch.reconcileOnStartup();
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'working');
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.deliverySha, null);
  const receipt = env.store.board.lastSystemEvent(taskId, 'delivery_verification_interrupted');
  assert.deepEqual(receipt?.to, [author.seatId]);
  assert.equal(env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length, 0);
});

test(
  'delivery checks resolve localhost in the sandbox and report blocked network as unavailable, not failed',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const lookup = `node -e "require('node:dns').lookup('localhost', (e) => { if (e) { console.error(e.message); process.exit(1); } })"`;
    const connect = `node -e "require('node:net').connect(9, '127.0.0.1').on('error', (e) => { console.error('Startup Error'); console.error(String(e)); process.exit(1); })"`;
    const { env, taskId, assign, tree, submit, returned } = await preflightTask(t, `${lookup} && ${connect}`);
    const assignmentId = await assign('需要回环的检查');
    fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
    assert.equal((await submit(assignmentId)).status, 'checking');
    await waitFor(
      () => env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length > 0,
      'review request despite blocked network',
      60_000,
    );
    assert.equal(returned().length, 0, "a sandbox network denial is not the author's failure");
    const preflight = (
      env.store.board.reviewRoundEvents(taskId, assignmentId, 1)[0]!.payload as { preflight: Array<{ status: string; output: string }> }
    ).preflight;
    assert.equal(preflight[0]?.status, 'unavailable');
    assert.doesNotMatch(preflight[0]!.output, /ENOTFOUND/, 'localhost resolves inside the sandbox');
    assert.match(preflight[0]!.output, /connect EPERM/);
  },
);

test(
  'the second failed check goes to lead arbitration without opening a review round',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const { env, taskId, lead, author, assign, tree, submit, returned } = await preflightTask(t, 'node check.cjs');
    const assignmentId = await assign('总是失败的检查');
    fs.writeFileSync(path.join(tree, 'feature.txt'), 'broken 1');
    assert.equal((await submit(assignmentId)).status, 'checking');
    await waitFor(() => returned().length === 1, 'first check returned to author', 60_000);
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'working');

    fs.writeFileSync(path.join(tree, 'feature.txt'), 'broken 2');
    const candidate = await submit(assignmentId);
    assert.equal(candidate.status, 'checking');
    await waitFor(() => returned().length === 2, 'second check sent to lead', 60_000);
    const failed = returned()[1]!;
    const assignment = env.store.workflow.getAssignment(taskId, assignmentId);
    assert.equal(assignment?.state, 'arbitrating');
    assert.equal(assignment?.reviewRound, 0);
    assert.equal(assignment?.deliverySha, candidate.deliverySha);
    assert.equal(env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length, 0);
    assert.equal(failed.to.includes(author.seatId), false);
    const pending = env.store.board
      .eventsAfter(taskId, failed.seq)
      .find((e) => e.kind === 'system' && (e.payload as { type?: string }).type === 'arbitration_pending')!;
    assert.equal((pending.payload as { cause?: string }).cause, 'check_failures');
    assert.ok(pending.refs.includes(failed.seq));
    assert.ok(env.store.board.deliveriesFor(taskId, lead.seatId, ['pending', 'delivered', 'consumed']).some((d) => d.seq === pending.seq));

    await env.orch.handleMcpTool(lead, 'arbitrate', { assignmentId, decision: 'reopen', rationale: '确认修复后复跑' });
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'changes_requested');
    assert.equal(env.store.workflow.assignmentRoundLimit(taskId, assignmentId, 3), 3);
    fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
    assert.equal((await submit(assignmentId)).status, 'checking');
    await waitFor(
      () => env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length > 0,
      'fixed candidate goes to its first review',
      60_000,
    );
    assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'in_review');
  },
);

test('a mistaken standby assignment can be cancelled after delivery without losing independent approval', async (t) => {
  const { env, taskId, lead, author, reviewer, tree, submit } = await preflightTask(t, 'node check.cjs');
  env.agy.autoFinish = true;
  env.codex.autoFinish = true;
  const call = (tool: string, args: Record<string, unknown>) => env.orch.handleMcpTool(lead, tool, args);
  await call('set_task_contract', { doneCriteria: ['交付正确'], deliveryChecks: [] });
  const original = (await call('assign', {
    seatHandle: '作者',
    title: '交付',
    brief: '实现',
    checkers: [reviewer.handle, '@' + reviewer.handle, reviewer.handle],
  })) as { assignmentId: Assignment['id']; checkers: string[] };
  assert.deepEqual(original.checkers, [reviewer.handle]);
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
  const submitted = await submit(original.assignmentId);
  await env.orch.handleMcpTool({ taskId, seatId: reviewer.id, role: 'member' }, 'review_verdict', {
    assignmentId: original.assignmentId,
    round: submitted.reviewRound,
    reviewedSha: submitted.deliverySha,
    verdict: 'approve',
  });
  const wrong = (await call('assign', { seatHandle: reviewer.handle, title: '误派待命', brief: '待命' })) as {
    assignmentId: Assignment['id'];
    seq: number;
  };
  const waiting = () => env.store.board.deliveriesFor(taskId, reviewer.id, ['consumed']).some((d) => d.seq === wrong.seq);
  await waitFor(() => waiting() && env.store.tasks.getSeat(taskId, reviewer.id)?.runtime === 'idle', 'standby mail consumed', 30_000);
  await assert.rejects(
    env.orch.handleMcpTool(author, 'cancel_assignment', { assignmentId: wrong.assignmentId, reason: '越权' }),
    /lead role required/i,
  );
  assert.equal(judgeSnapshot(env.orch.getTaskSnapshot(taskId), 0).state, 'busy');
  await call('cancel_assignment', { assignmentId: wrong.assignmentId, reason: '已独立审过，撤掉误派的待命单' });
  assert.equal(env.store.workflow.getAssignment(taskId, wrong.assignmentId)?.state, 'cancelled');
  assert.ok(waiting(), 'consumed delivery preserved');
  assert.equal(env.store.tasks.getSeat(taskId, author.seatId)?.lifecycle, 'active');
  assert.equal(env.store.tasks.getSeat(taskId, reviewer.id)?.lifecycle, 'active');
  await assert.rejects(
    call('bind_assignment_checkers', { assignmentId: original.assignmentId, checkers: [reviewer.handle] }),
    /候选或审查历史/,
  );
  const accepted = env.store.workflow.getAssignment(taskId, original.assignmentId)!;
  assert.deepEqual(
    [accepted.state, accepted.reviewRound, accepted.deliverySha, accepted.checkerSeatIds],
    ['accepted', submitted.reviewRound, submitted.deliverySha, [reviewer.id]],
  );
  const [verdict] = env.store.workflow.verdicts(taskId, original.assignmentId);
  assert.deepEqual(
    [verdict?.verdict, verdict?.reviewedSha, verdict?.round, verdict?.checkerSeatId],
    ['approve', submitted.deliverySha, submitted.reviewRound, reviewer.id],
  );
  const merged = (await call('accept_and_merge', { assignmentId: original.assignmentId })) as { status: string };
  assert.equal(merged.status, 'merged');
  await waitFor(
    () => judgeSnapshot(env.orch.getTaskSnapshot(taskId), 0).state === 'idle',
    'settles after wrong standby is cancelled',
    30_000,
  );
});

test('pending cancellation only retracts its dispatch, and a claimed dispatch conflicts', async (t) => {
  const { env, taskId, lead, author } = await preflightTask(t, 'node check.cjs');
  env.store.tasks.updateTask(taskId, { status: 'paused' }, Date.now());
  const call = (tool: string, args: Record<string, unknown>) => env.orch.handleMcpTool(lead, tool, args);
  const assign = (title: string) =>
    call('assign', { title, seatHandle: '作者', brief: title }) as Promise<{ assignmentId: Assignment['id']; seq: number }>;
  const wrong = await assign('待撤回'),
    other = await assign('保留');
  const pending = () => env.store.board.deliveriesFor(taskId, author.seatId, ['pending']).map((d) => d.seq);
  assert.ok(pending().includes(wrong.seq as never));
  env.store.board.setDeliveryState(taskId, author.seatId, [wrong.seq], 'delivered', Date.now());
  const cancel = () => call('cancel_assignment', { assignmentId: wrong.assignmentId, reason: '误派' });
  await assert.rejects(cancel(), /正在投递/);
  assert.equal(env.store.workflow.getAssignment(taskId, wrong.assignmentId)?.state, 'working');
  env.store.board.setDeliveryState(taskId, author.seatId, [wrong.seq], 'pending', Date.now());
  await cancel();
  assert.ok(!pending().includes(wrong.seq as never));
  assert.ok(pending().includes(other.seq as never));
  assert.ok(env.store.board.getEvent(taskId, wrong.seq as never));
});

test('pre-submission checker binding keeps the original assignment and serializes with submission', async (t) => {
  const { env, taskId, lead, author, reviewer, tree, submit } = await preflightTask(t, 'node check.cjs');
  const call = (tool: string, args: Record<string, unknown>) => env.orch.handleMcpTool(lead, tool, args);
  await call('set_task_contract', { doneCriteria: ['交付正确'], deliveryChecks: [] });
  const assign = (title: string) =>
    call('assign', { seatHandle: '作者', title, brief: title }) as Promise<{ assignmentId: Assignment['id']; checkers: string[] }>;
  env.store.tasks.setChecks(taskId, reviewer.id, [author.seatId]);
  assert.deepEqual((await assign('默认绑定')).checkers, [reviewer.handle]);
  env.store.tasks.setChecks(taskId, reviewer.id, []);

  const job = await assign('补绑原单');
  assert.deepEqual(job.checkers, []);
  const bind = () => call('bind_assignment_checkers', { assignmentId: job.assignmentId, checkers: [reviewer.handle, reviewer.handle] });
  assert.deepEqual(((await bind()) as { checkers: string[] }).checkers, [reviewer.handle]);
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
  let release!: () => void;
  let entered = false;
  const realCommit = env.worktrees.commitSeatWork.bind(env.worktrees);
  t.mock.method(env.worktrees, 'commitSeatWork', async (...args: Parameters<typeof realCommit>) => {
    entered = true;
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return realCommit(...args);
  });
  const submitting = submit(job.assignmentId);
  await waitFor(() => entered, 'holds submission lock before committing');
  let resolvedEarly = false;
  const binding = bind().finally(() => {
    resolvedEarly = true;
  });
  const rejected = assert.rejects(binding, /候选或审查历史/);
  const cancelling = assert.rejects(call('cancel_assignment', { assignmentId: job.assignmentId, reason: '并发撤销' }), /候选或审查历史/);
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(resolvedEarly, false);
  } finally {
    release();
  }
  const delivery = await submitting;
  await Promise.all([rejected, cancelling]);
  assert.equal(delivery.assignmentId, job.assignmentId);
  assert.deepEqual(delivery.checkers, [reviewer.handle]);
  assert.equal(env.store.workflow.getAssignment(taskId, job.assignmentId)?.state, 'in_review');
});

test('an author can replace a candidate under review until a reviewer reports', async (t) => {
  const { env, taskId, lead, reviewer, assign, tree, submit } = await preflightTask(t, 'node check.cjs');
  await env.orch.handleMcpTool(lead, 'set_task_contract', { doneCriteria: ['完成'], deliveryChecks: [] });
  const assignmentId = await assign('审查中补一处');
  const write = (text: string) => fs.writeFileSync(path.join(tree, 'feature.txt'), text);
  const verdict = (d: CheckedDelivery, verdict: string) =>
    env.orch.handleMcpTool({ taskId, seatId: reviewer.id, role: 'member' }, 'review_verdict', {
      assignmentId,
      round: d.reviewRound,
      reviewedSha: d.deliverySha,
      verdict,
      ...(verdict === 'approve' ? {} : { blockers: [{ file: 'feature.txt', line: 1, why: '功能错误', repro: '打开文件' }] }),
    });
  write('one');
  const first = await submit(assignmentId);
  await assert.rejects(submit(assignmentId), /没有新改动/);
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'in_review');

  write('two');
  const second = await submit(assignmentId);
  assert.equal(second.reviewRound, 2);
  assert.notEqual(second.deliverySha, first.deliverySha);
  const [request] = env.store.board.reviewRoundEvents(taskId, assignmentId, 2);
  assert.match(request!.body, /取代第 1 轮/);
  const firstRequest = env.store.board.reviewRoundEvents(taskId, assignmentId, 1)[0]!;
  assert.ok(!env.store.board.deliveriesFor(taskId, reviewer.id, ['pending']).some((d) => d.seq === firstRequest.seq));
  await assert.rejects(verdict(first, 'approve'), /轮次或提交已变化/);
  await verdict(second, 'approve');
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'accepted');
});

test('a candidate cannot be replaced once one of its reviewers has reported', async (t) => {
  const { env, taskId, lead, reviewer, tree, submit } = await preflightTask(t, 'node check.cjs');
  await env.orch.handleMcpTool(lead, 'set_task_contract', { doneCriteria: ['完成'], deliveryChecks: [] });
  const staffing = env.orch.proposeStaffing(taskId, lead.seatId, '再加一位', [staff('复审', 'read')]);
  await env.orch.decideStaffing({ taskId, proposalSeq: staffing.proposalSeq, decision: 'approve' });
  const { assignmentId } = (await env.orch.handleMcpTool(lead, 'assign', {
    title: '双人审查',
    seatHandle: '作者',
    brief: '实现功能',
    checkers: ['审查', '复审'],
  })) as { assignmentId: Assignment['id'] };
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'one');
  const first = await submit(assignmentId);
  await env.orch.handleMcpTool({ taskId, seatId: reviewer.id, role: 'member' }, 'review_verdict', {
    assignmentId,
    round: 1,
    reviewedSha: first.deliverySha,
    verdict: 'approve',
  });
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'two');
  await assert.rejects(submit(assignmentId), /已有审查人给出结论/);
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.deliverySha, first.deliverySha);
});

test('checkCandidate gives each script its own timeout while honoring batch timeout and external cancel', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-batch-check-'));
  const env = makeEnv();
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  await gitOrThrow(repo, ['init', '-b', 'main']);
  await gitOrThrow(repo, ['config', 'user.name', 'T']);
  await gitOrThrow(repo, ['config', 'user.email', 't@e.invalid']);
  const scripts: Record<string, string> = {
    fast1: 'setTimeout(() => console.log("ok1"), 120)',
    fast2: 'setTimeout(() => console.log("ok2"), 120)',
    slow: 'setTimeout(() => console.log("late"), 10000)',
  };
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'batch-check', version: '1.0.0', scripts }));
  await gitOrThrow(repo, ['add', '.']);
  await gitOrThrow(repo, ['commit', '-m', 'init']);
  const sha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
  const ctx = { worktrees: env.worktrees } as unknown as Parameters<typeof checkCandidate>[0];

  // Runs real Node child processes via spawnCapturedProcess (avoids nested sandbox-exec inside sandboxed agents).
  const runCheck: NonNullable<Parameters<typeof checkCandidate>[7]>['runCheck'] = async (
    _repo,
    _sha,
    script,
    signal,
    _clone,
    options = {},
  ) => {
    const timeoutMs = options.timeoutMs ?? PER_CHECK_TIMEOUT_MS;
    const command = reviewCheckCommand(script, options);
    const res = await spawnCapturedProcess(process.execPath, ['-e', scripts[script] ?? ''], {
      cwd: repo,
      env: process.env,
      timeoutMs,
      outputBytes: 4_096,
      signal,
    });
    if (res.timedOut) {
      const seconds = Math.max(1, Math.round(timeoutMs / 1_000));
      return { command, status: 'timed_out', exitCode: null, output: [`检查超时（${seconds} 秒）。`, res.logs].filter(Boolean).join('\n') };
    }
    if (signal.aborted) return { command, status: 'unavailable', exitCode: null, output: '检查已取消。' };
    return { command, status: res.exitCode === 0 ? 'passed' : 'failed', exitCode: res.exitCode, output: res.logs };
  };

  // 1. Two scripts share a batch budget while each gets its own per-check timeout.
  const bothPass = await checkCandidate(ctx, repo, sha, sha, ['fast1', 'fast2'], [repo], undefined, {
    perCheckMs: 1_500,
    batchMs: 5_000,
    runCheck,
  });
  assert.deepEqual(
    bothPass.map((r) => r.status),
    ['passed', 'passed'],
  );

  // 2. Single-script timeout does not silently pass and does not block subsequent scripts when batch budget remains.
  const singleTimeout = await checkCandidate(ctx, repo, sha, sha, ['slow', 'fast1'], [repo], undefined, {
    perCheckMs: 300,
    batchMs: 5_000,
    runCheck,
  });
  assert.deepEqual(
    singleTimeout.map((r) => r.status),
    ['timed_out', 'passed'],
  );
  assert.match(singleTimeout[0]!.output, /检查超时（1 秒）。/);
  assert.doesNotMatch(singleTimeout[0]!.output, /120 秒/);

  // 3. Batch total timeout caps the entire run and marks remaining scripts as timed_out with batch seconds.
  const batchTimeout = await checkCandidate(ctx, repo, sha, sha, ['slow', 'fast1'], [repo], undefined, {
    perCheckMs: 5_000,
    batchMs: 300,
    runCheck,
  });
  assert.deepEqual(
    batchTimeout.map((r) => r.status),
    ['timed_out', 'timed_out'],
  );
  assert.doesNotMatch(batchTimeout[0]!.output, /检查已取消/);
  assert.match(batchTimeout[0]!.output, /提审检查已到总时间上限（1 秒）。/);
  assert.match(batchTimeout[1]!.output, /提审检查已到总时间上限（1 秒）。/);

  // 4. External cancel aborts immediately and stops running further scripts.
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  const cancelled = await checkCandidate(ctx, repo, sha, sha, ['slow', 'fast1'], [repo], ac.signal, {
    perCheckMs: 10_000,
    batchMs: 20_000,
    runCheck,
  });
  assert.equal(cancelled.length, 1);
  assert.equal(cancelled[0]!.status, 'unavailable');
  assert.match(cancelled[0]!.output, /检查已取消/);
});
