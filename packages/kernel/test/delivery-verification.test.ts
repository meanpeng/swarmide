import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Assignment, BoardRecord, BoardSeq, DeliveryPreflightResult, ReviewCheckResultPayload, RpcEvents, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import type { CheckedDelivery } from '../src/orchestrator/assignments/delivery-verification';
import { formatMailboxBatch } from '../src/orchestrator/prompts';
import { gitOrThrow } from '../src/worktree/git';
import { waitFor } from './helpers/adapters';
import { makeEnv } from './helpers/flow';

function staff(handle: string, access: 'read' | 'write'): StaffingRow {
  return {
    handle, charter: { ...emptyCharter(), responsibility: handle },
    model: { backend: 'antigravity', modelId: 'm', effort: null },
    permission: access === 'write' ? 'ask' : 'read_only', access, checks: [],
  };
}

function runCheck(cwd: string) {
  const result = spawnSync(process.execPath, ['check.cjs'], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.notEqual(result.status, null);
  return { command: 'node check.cjs', exitCode: result.status!, output: [result.stdout, result.stderr].join('').trim() };
}

test('verified candidates preserve exact SHA and log, return failures, and open review only after a fresh pass', async (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-delivery-check-'));
  const env = makeEnv();
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  await gitOrThrow(repo, ['init', '-b', 'main']);
  await gitOrThrow(repo, ['config', 'user.name', 'Test']);
  await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
  const script = "const fs = require('node:fs'); if (fs.readFileSync('feature.txt', 'utf8').trim() !== 'fixed') { console.error('feature is broken'); process.exitCode = 3; } else { console.log('feature passes'); }\n";
  fs.writeFileSync(path.join(repo, 'check.cjs'), script);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  const lock = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages });
  fs.writeFileSync(path.join(repo, 'package-lock.json'), lock({}));
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    workspaces: ['packages/checks', './plugins/*', 'packages/empty', '@fixture/checks/*'],
    scripts: {
      test: 'node reviewer.cjs',
      'test:failure': 'node check.cjs && exit 7',
      'test:missing': 'node missing-dep.cjs',
      dev: 'node reviewer.cjs',
    },
  }));
  for (const [dir, name, scripts] of [
    ['packages/checks', '@fixture/checks', { 'test:readonly': 'node runner.cjs', lint: '  ', start: 'node runner.cjs' }],
    ['packages/empty', 'empty', {}],
    ['@fixture/checks/other', 'other', { 'test:readonly': 'exit 7' }],
  ] as const) {
    fs.mkdirSync(path.join(repo, dir), { recursive: true });
    fs.writeFileSync(path.join(repo, dir, 'package.json'), JSON.stringify({ name, scripts }));
  }
  fs.writeFileSync(path.join(repo, 'packages/checks/runner.cjs'), [
    "require('review-check-fixture');",
    'console.log(JSON.stringify(process.argv.slice(2)));',
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'missing-dep.cjs'), "require('swarmide-review-check-missing-package');\n");
  fs.writeFileSync(path.join(repo, 'reviewer.cjs'), [
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    "const net = require('node:net');",
    "assert.equal(fs.readFileSync('feature.txt', 'utf8').trim(), 'fixed');",
    "assert.match(fs.readFileSync('.git/HEAD', 'utf8').trim(), /^[a-f0-9]{40}$/);",
    "assert.equal(process.env.SWARMIDE_REVIEW_TEST_SECRET, undefined);",
    "fs.writeFileSync('review-output.txt', 'inside the snapshot');",
    "fs.writeFileSync(process.env.TMPDIR + '/check.log', 'sandbox scratch');",
    "const original = " + JSON.stringify(repo) + ";",
    "assert.throws(() => fs.readFileSync(original + '/feature.txt'), /EACCES|EPERM/);",
    "assert.throws(() => fs.writeFileSync(original + '/review-output.txt', 'outside'), /EACCES|EPERM/);",
    "const server = net.createServer();",
    "server.on('error', (error) => { assert.match(error.code, /EACCES|EPERM/); console.log('review passed in isolation'); });",
    "server.listen(0, '127.0.0.1', () => { server.close(); assert.fail('network was available'); });",
  ].join('\n'));
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'base\n');
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-m', 'base']);
  const baseSha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
  fs.mkdirSync(path.join(repo, 'node_modules'));

  const snap = await env.orch.createTask({
    title: '验证交付', projectDir: repo, lead: { backend: 'codex', modelId: 'm', effort: null }, permission: 'ask',
  });
  const { id: taskId, leadSeatId } = snap.task;
  const lead = { taskId, seatId: leadSeatId, role: 'lead' as const };
  const writer = staff('作者', 'write');
  writer.charter.ownedPaths = ['feature.txt', '.env.local', '/private/path', ...Array.from({ length: 9 }, (_, i) => `src/part-${i}.ts`)];
  const staffing = env.orch.proposeStaffing(taskId, leadSeatId, '测试', [writer, staff('审查', 'read')]);
  const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: staffing.proposalSeq, decision: 'approve' });
  const author = { taskId, seatId: seats.find((seat) => seat.handle === '作者')!.id, role: 'member' as const };
  const reviewer = { taskId, seatId: seats.find((seat) => seat.handle === '审查')!.id, role: 'member' as const };
  const { assignmentId, seq } = await env.orch.handleMcpTool(lead, 'assign', { title: '测试派活',
    seatHandle: '作者', brief: '实现功能', checkers: ['审查'],
  }) as { assignmentId: Assignment['id']; seq: BoardSeq };
  const assignmentMail = formatMailboxBatch(env.store, taskId, [seq]).text;
  assert.match(assignmentMail, new RegExp(assignmentId));
  assert.ok(assignmentMail.includes(`worktreeStartSha=${baseSha}`));
  assert.match(assignmentMail, /派活范围.*"feature\.txt".*另有 2 项/);
  assert.doesNotMatch(assignmentMail, /\.env\.local|\/private\/path/);

  const worktree = env.store.runtime.worktree(taskId, author.seatId)!.path;
  const prepare = (summary: string) => env.orch.handleMcpTool(author, 'prepare_delivery_check', { assignmentId, summary }) as
    Promise<{ preparedSeq: BoardSeq; deliverySha: string; baseSha: string; worktree: string }>;
  const submit = (preparedSeq: BoardSeq, checks = [runCheck(worktree)]) =>
    env.orch.handleMcpTool(author, 'submit_for_review', { assignmentId, verification: { preparedSeq, checks } }) as Promise<CheckedDelivery>;
  await assert.rejects(env.orch.handleMcpTool(reviewer, 'prepare_delivery_check', { assignmentId }), /不属于/);

  const unchanged = await prepare('empty candidate');
  assert.equal(unchanged.deliverySha, unchanged.baseSha);
  fs.writeFileSync(path.join(worktree, 'feature.txt'), 'broken\n');
  const broken = await prepare('broken candidate');
  const prepared = env.orch.getTaskSnapshot(taskId).assignments!.find((a) => a.id === assignmentId)!.rounds[0]!;
  assert.deepEqual([prepared.preparedSeq, prepared.requestSeq, prepared.deliverySha], [broken.preparedSeq, null, broken.deliverySha]);
  assert.ok(env.emitted.some(({ event, payload }) => event === 'assignment/updated'
    && (payload as RpcEvents['assignment/updated']).assignment.rounds[0]?.preparedSeq === broken.preparedSeq));
  await assert.rejects(submit(unchanged.preparedSeq), /验证记录已过期/);
  assert.equal(broken.baseSha, baseSha);
  assert.equal(fs.realpathSync(broken.worktree), fs.realpathSync(worktree));
  assert.equal((await prepare('retry existing preparation')).preparedSeq, broken.preparedSeq);
  await assert.rejects(env.orch.handleMcpTool(author, 'submit_for_review', { assignmentId }), /本轮已准备验证/);
  const failed = await submit(broken.preparedSeq);
  assert.equal(failed.status, 'verification_failed');
  assert.equal(failed.reviewRound, 0);
  assert.equal(failed.deliverySha, broken.deliverySha);
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)!.state, 'working');
  assert.deepEqual(await submit(broken.preparedSeq), failed);
  const failedEvent = env.store.board.getEvent(taskId, failed.verificationSeq!)!;
  assert.deepEqual([...failedEvent.to].sort(), [author.seatId, leadSeatId].sort());
  assert.deepEqual(failedEvent.payload && (failedEvent.payload as { verification: unknown }).verification, {
    preparedSeq: broken.preparedSeq, source: 'author_reported',
    checks: [{ command: 'node check.cjs', exitCode: 3, output: 'feature is broken' }],
  });

  const sameShaRetry = await prepare('same commit verification retry');
  assert.equal(sameShaRetry.deliverySha, broken.deliverySha);
  assert.notEqual(sameShaRetry.preparedSeq, broken.preparedSeq);
  const failedAgain = await submit(sameShaRetry.preparedSeq);
  assert.equal(failedAgain.status, 'verification_failed');
  assert.deepEqual(env.store.board.getEvent(taskId, failedAgain.verificationSeq!)!.to, []);

  fs.writeFileSync(path.join(worktree, 'feature.txt'), 'fixed\n');
  fs.mkdirSync(path.join(worktree, 'plugins/checker'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'plugins/checker/package.json'), JSON.stringify({ name: 'checker', scripts: { lint: 'node --version' } }));
  const candidateLock = lock({ 'node_modules/review-check-fixture': { version: '1.0.0' } });
  fs.writeFileSync(path.join(worktree, 'package-lock.json'), candidateLock);
  const fixed = await prepare('fixed candidate');
  assert.notEqual(fixed.deliverySha, broken.deliverySha);
  fs.writeFileSync(path.join(worktree, 'untracked.txt'), 'not in the prepared candidate\n');
  await assert.rejects(submit(fixed.preparedSeq), /工作树干净/);
  fs.unlinkSync(path.join(worktree, 'untracked.txt'));
  await assert.rejects(submit(fixed.preparedSeq, [{ command: 'node check.cjs', exitCode: -1, output: 'cancelled' }]), /exit code/);
  const passed = await submit(fixed.preparedSeq);
  assert.equal(passed.status, undefined);
  assert.equal(passed.reviewRound, 1);
  assert.equal(passed.deliverySha, fixed.deliverySha);
  assert.ok(!env.store.board.deliveriesFor(taskId, author.seatId, ['pending']).some((entry) => entry.seq === failedEvent.seq));
  assert.deepEqual(await submit(fixed.preparedSeq), passed);
  const review = env.store.board.getEvent(taskId, passed.verificationSeq!)!;
  assert.equal(review.kind, 'review_request');
  assert.deepEqual((review.payload as { checkerHandles: string[] }).checkerHandles, ['审查']);
  assert.equal(Object.hasOwn(review.payload as object, 'checkers'), false);
  assert.deepEqual(review.to, [reviewer.seatId]);
  const reviewText = formatMailboxBatch(env.store, taskId, [review.seq]).text;
  assert.ok(reviewText.includes(`diffBaseSha=${baseSha}`));
  assert.ok(reviewText.includes(`reviewedSha=${fixed.deliverySha}`));
  assert.match(reviewText, /node check.cjs \(exit 0\)/);
  assert.match(reviewText, /改动路径.*"feature\.txt"/);
  const read = await env.orch.handleMcpTool(reviewer, 'board_read', { seqs: [review.seq] }) as { events: typeof review[] };
  assert.deepEqual((read.events[0]!.payload as { changedPaths: unknown }).changedPaths, {
    paths: ['feature.txt', 'package-lock.json', 'plugins/checker/package.json'], total: 3,
  });
  assert.deepEqual((read.events[0]!.payload as { verification: unknown }).verification, {
    preparedSeq: fixed.preparedSeq, source: 'author_reported',
    checks: [{ command: 'node check.cjs', exitCode: 0, output: 'feature passes' }],
  });

  const reviewArgs = { assignmentId, round: 1, reviewedSha: fixed.deliverySha };
  const runReview = (script?: string, options: { workspace?: string; filter?: string } = {}) =>
    env.orch.handleMcpTool(reviewer, 'run_review_check', { ...reviewArgs, script, ...options });
  const approve = () => env.orch.handleMcpTool(reviewer, 'review_verdict', { ...reviewArgs, verdict: 'approve' }) as Promise<{ state: string }>;
  await assert.rejects(env.orch.handleMcpTool(author, 'run_review_check', reviewArgs), /只有本轮指定审查人/);
  await assert.rejects(env.orch.handleMcpTool(reviewer, 'run_review_check', { ...reviewArgs, reviewedSha: broken.deliverySha }), /审查轮次或提交已变化/);
  await assert.rejects(runReview('test; whoami'), /脚本名/);
  assert.deepEqual(await runReview(), {
    status: 'available_scripts', scripts: ['test', 'test:failure', 'test:missing'],
    workspaces: [
      { name: 'other', dir: '@fixture/checks/other', scripts: ['test:readonly'] },
      { name: '@fixture/checks', dir: 'packages/checks', scripts: ['test:readonly'] },
      { name: 'checker', dir: 'plugins/checker', scripts: ['lint'] },
    ],
  });
  for (const workspace of ['@fixture/checks', 'packages/checks']) {
    assert.deepEqual(await runReview(undefined, { workspace }), { status: 'available_scripts', workspace: '@fixture/checks', scripts: ['test:readonly'] });
  }
  assert.deepEqual(await runReview(undefined, { workspace: 'empty' }), { status: 'available_scripts', workspace: 'empty', scripts: [] });
  for (const workspace of ['../checks', 'packages/../checks', '-ws', '/checks', '~/checks', 'packages/*', 'foo bar', 'foo;bar', 'foo\n', 'packages', 'missing']) {
    await assert.rejects(runReview(undefined, { workspace }), /workspace/);
  }
  await assert.rejects(runReview(undefined, { workspace: 'z'.repeat(101) }), /workspace/);
  await assert.rejects(runReview('test', { workspace: '@fixture/checks' }), /没有配置此检查脚本/);
  await assert.rejects(runReview('test:readonly'), /没有配置此检查脚本/);
  assert.match(reviewText, /run_review_check/);

  const resultRefs: BoardSeq[] = [];
  if (process.platform === 'darwin') {
    const integration = env.store.runtime.worktree(taskId, null)!.path;
    const installed = path.join(integration, 'node_modules/review-check-fixture');
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(integration, 'package-lock.json'), candidateLock);
    fs.writeFileSync(path.join(installed, 'package.json'), JSON.stringify({ name: 'review-check-fixture', version: '1.0.0' }));
    fs.writeFileSync(path.join(installed, 'index.js'), 'module.exports = true;\n');
    // The author may edit their working copy after submission. The reviewer should still run the frozen revision.
    fs.writeFileSync(path.join(worktree, 'feature.txt'), 'unsubmitted edit\n');
    fs.writeFileSync(path.join(worktree, 'packages/checks/runner.cjs'), "throw new Error('unsubmitted script');\n");
    process.env.SWARMIDE_REVIEW_TEST_SECRET = 'do not inherit';
    t.after(() => { delete process.env.SWARMIDE_REVIEW_TEST_SECRET; });
    const reviewerTurns = () => env.agy.sent.filter(({ handle }) => env.store.runtime.getSession(handle.sessionId)?.seatId === reviewer.seatId);
    async function expectResult(name: string, checkBlockWhileRunning = false, options: { workspace?: string; filter?: string } = {}) {
      let releaseClone: (() => void) | undefined;
      const clone = env.worktrees.cloneDependencies.bind(env.worktrees);
      const held = checkBlockWhileRunning ? new Promise<void>((resolve) => { releaseClone = resolve; }) : null;
      const cloneMock = held && t.mock.method(env.worktrees, 'cloneDependencies', async (source: string, target: string) => {
        assert.equal(source, fs.realpathSync(integration));
        await held;
        return clone(source, target);
      });
      let resolve!: (event: BoardRecord | null) => void;
      const promise = new Promise<BoardRecord | null>((done) => { resolve = done; });
      const off = env.orch.onEvent((event, payload) => {
        if (event !== 'board/appended') return;
        const row = (payload as { event: BoardRecord }).event;
        if ((row.payload as ReviewCheckResultPayload | null)?.type === 'review_check_result') resolve(row);
      });
      const timer = setTimeout(() => resolve(null), 15_000);
      try {
        const note = '请立即结束当前回合，勿轮询 board_read。补测完成后 review_check_result 会自动唤醒你。';
        const request = await runReview(name, options);
        const running = { status: 'running', script: name, ...options, reviewSeq: review.seq, note };
        assert.deepEqual(request, { ...running, requested: true });
        if (checkBlockWhileRunning) {
          assert.deepEqual(await runReview(name), { status: 'running', script: name, requested: false, reviewSeq: review.seq, note });
          assert.deepEqual(await runReview('test:readonly', { workspace: 'packages/checks' }), { ...running, requested: false });
          await assert.rejects(approve(), /本轮补测仍在运行.*立即结束当前回合.*勿轮询 board_read.*review_check_result 会自动唤醒.*再提交审查结论/);
          await waitFor(() => reviewerTurns().length === 1, 'review request reaches the reviewer');
          env.agy.finish(reviewerTurns()[0]!.handle);
          await waitFor(() => env.store.tasks.getSeat(taskId, reviewer.seatId)?.runtime === 'idle', 'reviewer ends the first turn');
        }
        releaseClone?.();
        const row = await promise;
        assert.ok(row, 'review check did not complete');
        assert.deepEqual(row.refs, [review.seq]);
        assert.deepEqual(row.to, [reviewer.seatId]);
        const payload = row.payload as ReviewCheckResultPayload;
        assert.equal(payload.deliverySha, fixed.deliverySha);
        assert.equal(payload.round, 1);
        assert.equal(payload.checkerSeatId, reviewer.seatId);
        if (checkBlockWhileRunning) {
          await waitFor(() => reviewerTurns().length === 2, 'check result wakes the reviewer');
          assert.ok(reviewerTurns()[1]!.input.text.includes(row.body));
        }
        resultRefs.push(row.seq);
        return payload.result;
      } finally {
        releaseClone?.();
        cloneMock && cloneMock.mock.restore();
        clearTimeout(timer);
        off();
      }
    }
    const success = await expectResult('test', true);
    assert.equal(success.status, 'passed', success.output);
    assert.equal(success.exitCode, 0);
    assert.match(success.output, /review passed in isolation/);
    const workspaceCheck = await expectResult('test:readonly', false, { workspace: 'packages/checks', filter: 'only-me next.test.ts' });
    assert.equal(workspaceCheck.status, 'passed', workspaceCheck.output);
    assert.equal(workspaceCheck.command, 'npm run test:readonly --workspace=packages/checks -- only-me next.test.ts');
    assert.match(workspaceCheck.output, /\["only-me","next.test.ts"\]/);
    const failure = await expectResult('test:failure');
    assert.equal(failure.status, 'failed', failure.output);
    assert.equal(failure.exitCode, 7);
    assert.match(failure.output, /feature passes/);
    const missing = await expectResult('test:missing');
    assert.equal(missing.status, 'unavailable', missing.output);
    assert.match(missing.output, /Cannot find module/);
    assert.ok(!fs.existsSync(path.join(repo, 'review-output.txt')));
    assert.ok(!fs.existsSync(path.join(worktree, 'review-output.txt')));
    assert.equal(fs.readFileSync(path.join(worktree, 'feature.txt'), 'utf8'), 'unsubmitted edit\n');
  }

  const verdict = await approve();
  assert.equal(verdict.state, 'accepted');
  const verdictEvent = env.store.board.page(taskId, undefined, 40).find((event) => event.kind === 'review_verdict')!;
  assert.deepEqual(verdictEvent.refs, [review.seq, ...resultRefs]);
  assert.ok(formatMailboxBatch(env.store, taskId, [verdictEvent.seq], true).text.includes(`#${review.seq}`));
  assert.equal((await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim(), baseSha);
});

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
  fs.writeFileSync(path.join(repo, 'check.cjs'), "const value = require('node:fs').readFileSync('feature.txt', 'utf8').trim(); if (value !== 'fixed') { console.log('feature is broken'); process.exitCode = 1; }");
  fs.writeFileSync(path.join(repo, 'feature.txt'), 'base');
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-m', 'base']);

  const { task } = await env.orch.createTask({
    title: '提审前检查', projectDir: repo, lead: { backend: 'codex', modelId: 'm', effort: null }, permission: 'ask',
  });
  const taskId = task.id, lead = { taskId, seatId: task.leadSeatId, role: 'lead' as const };
  await env.orch.handleMcpTool(lead, 'set_task_contract', { doneCriteria: ['功能通过检查'], deliveryChecks: ['test'] });
  const staffing = env.orch.proposeStaffing(taskId, lead.seatId, '测试', [staff('作者', 'write'), staff('审查', 'read')]);
  const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: staffing.proposalSeq, decision: 'approve' });
  const author = { taskId, seatId: seats.find((seat) => seat.handle === '作者')!.id, role: 'member' as const };
  const reviewer = seats.find((seat) => seat.handle === '审查')!;
  const assign = async (title: string) => (await env.orch.handleMcpTool(lead, 'assign', {
    title, seatHandle: '作者', brief: '实现功能', checkers: ['审查'],
  }) as { assignmentId: Assignment['id'] }).assignmentId;
  const tree = env.store.runtime.worktree(taskId, author.seatId)!.path;
  const submit = (assignmentId: Assignment['id']) => env.orch.handleMcpTool(author, 'submit_for_review', { assignmentId }) as Promise<CheckedDelivery>;
  const returned = () => env.store.board.eventsAfter(taskId, 0, 1000).filter((event) =>
    event.kind === 'handoff' && (event.payload as { type?: string } | null)?.type === 'delivery_preflight_failed');
  return { env, taskId, author, reviewer, assign, tree, submit, returned };
}

test('configured delivery checks run in the background and only clear a passing candidate for review', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const { env, taskId, author, reviewer, assign, tree, submit, returned } = await preflightTask(t, 'node check.cjs');
  const assignmentId = await assign('检查交付');
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'broken');
  const rejected = await submit(assignmentId);
  assert.equal(rejected.status, 'checking');
  assert.equal(rejected.reviewRound, 0);
  await assert.rejects(submit(assignmentId), /检查还在运行/);
  await waitFor(() => returned().length === 1, 'failed preflight handed back', 60_000);
  const failed = returned()[0]!;
  const failedPayload = failed.payload as { reason: string; assignmentId: string; deliverySha: string; preflight: Array<{ status: string; output?: string }> };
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
  await waitFor(() => env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length > 0, 'review request after passing checks', 60_000);
  const request = env.store.board.reviewRoundEvents(taskId, assignmentId, 1)[0]!;
  assert.ok(request.to.includes(reviewer.id));
  assert.match(request.body, /内核提审检查/);
  const requestPayload = request.payload as { deliverySha: string; preflight: Array<{ status: string }> };
  assert.equal(requestPayload.deliverySha, accepted.deliverySha);
  assert.equal(requestPayload.preflight[0]?.status, 'passed');
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.state, 'in_review');

  const followupId = await assign('修改检查入口');
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ scripts: { test: 'exit 0' } }));
  assert.equal((await submit(followupId)).status, 'checking');
  await waitFor(() => returned().length === 2, 'unavailable check handed back', 60_000);
  const unverified = returned().at(-1)!.payload as { reason: string; preflight: Array<{ status: string; output: string }> };
  assert.equal(unverified.reason, 'failed');
  assert.equal(unverified.preflight[0]?.status, 'unavailable');
  assert.match(unverified.preflight[0]!.output, /改写了检查入口/);
  assert.equal(env.store.board.reviewRoundEvents(taskId, followupId, 1).length, 0);
});

test('archiving a task cancels its running delivery checks without sending anything', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const { env, taskId, assign, tree, submit, returned } = await preflightTask(t, 'node -e "setTimeout(() => {}, 60000)"');
  const assignmentId = await assign('长检查');
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
  assert.equal((await submit(assignmentId)).status, 'checking');
  assert.equal(env.orch.assignments.hasPreflight(taskId), true);
  await env.orch.archiveTask(taskId);
  assert.equal(env.orch.assignments.hasPreflight(taskId), false);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(returned().length, 0);
  assert.equal(env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length, 0);
});

test('missing and timed-out delivery checks return to the author without opening review', async (t) => {
  const { env, taskId, assign, submit, returned } = await preflightTask(t, 'node check.cjs');
  const assignmentId = await assign('无法运行的检查');
  const task = env.store.tasks.getTask(taskId)!;
  env.store.tasks.updateTask(taskId, { contract: { ...task.contract!, deliveryChecks: ['missing'] } }, Date.now());
  assert.equal((await submit(assignmentId)).status, 'checking');
  await waitFor(() => returned().length === 1, 'missing check handed back');
  const status = () => (returned().at(-1)?.payload as { preflight: Array<{ status: string }> })?.preflight[0]?.status;
  assert.equal(status(), 'unavailable');
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 120_000 ? AbortSignal.abort() : timeout(ms));
  env.store.tasks.updateTask(taskId, { contract: task.contract }, Date.now());
  assert.equal((await submit(assignmentId)).status, 'checking');
  await waitFor(() => returned().length === 2, 'timed-out check handed back');
  assert.equal(status(), 'timed_out');
  assert.equal(env.store.workflow.getAssignment(taskId, assignmentId)?.reviewRound, 0);
});

test('preflight remains busy through candidateContext and reports recording errors as failures', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const { env, taskId, assign, tree, submit, returned, author } = await preflightTask(t, 'node check.cjs');
  const assignmentId = await assign('写盘错误恢复');
  fs.writeFileSync(path.join(tree, 'feature.txt'), 'fixed');
  let rejectContext!: (error: Error) => void;
  t.mock.method(console, 'error', () => {});
  const candidate = t.mock.method(env.orch.deliveries, 'candidateContext', () => new Promise((_resolve, reject) => {
    rejectContext = reject;
  }));
  assert.equal((await submit(assignmentId)).status, 'checking');
  await waitFor(() => Boolean(rejectContext), 'waiting for candidate context', 60_000);
  assert.equal(env.orch.assignments.hasPreflight(taskId), true);
  assert.equal(env.orch.rosterService.outstandingWorkReason(taskId, author.seatId), '正在执行提审检查');
  rejectContext(new Error('candidateContext fault'));
  await waitFor(() => returned().length === 1, 'internal recording fault handed back');
  const payload = returned()[0]!.payload as { reason: string; preflight: Array<{ command: string; status: string }> };
  assert.equal(payload.reason, 'failed');
  assert.deepEqual(payload.preflight.map((result) => [result.command, result.status]), [['npm run test', 'passed'], ['记录提审', 'unavailable']]);

  candidate.mock.restore();
  const append = env.store.board.appendEvent.bind(env.store.board);
  env.store.tasks.updateTask(taskId, { contract: { ...env.store.tasks.getTask(taskId)!.contract!, deliveryChecks: ['missing'] } }, Date.now());
  t.mock.method(env.store.board, 'appendEvent', (entry: Parameters<typeof append>[0]) => {
    if ((entry.payload as { type?: string })?.type === 'delivery_preflight_failed') throw new Error('returnPreflight fault');
    return append(entry);
  });
  assert.equal((await submit(assignmentId)).status, 'checking');
  await waitFor(() => env.emitted.some(({ event, payload }) => event === 'kernel/notice' && 'message' in payload && /提审检查结果未能写盘/.test(payload.message)), 'failed return surfaced');
  assert.equal(env.orch.assignments.hasPreflight(taskId), false);
  assert.equal(env.store.board.reviewRoundEvents(taskId, assignmentId, 1).length, 0);
});

test('only a recognized sandbox limitation permits an unavailable preflight to enter review', {
  skip: process.platform !== 'darwin',
}, async (t) => {
  const { env, taskId, assign, tree, submit, returned, reviewer } = await preflightTask(t, 'node check.cjs');
  const checkFile = path.join(tree, 'check.cjs');
  const loopbackCheck = [
    "const server = require('node:net').createServer();",
    "server.on('error', (error) => { console.error(error); process.exitCode = 1; });",
    "server.listen(0, 'localhost', () => server.close());",
  ];
  const missingDependency = await assign('缺失依赖仍须阻断');
  fs.writeFileSync(checkFile, loopbackCheck.join('\n').replace('process.exitCode = 1;', "require('missing-swarmide-test-dependency');"));
  assert.equal((await submit(missingDependency)).status, 'checking');
  await waitFor(() => returned().length === 1, 'missing dependency handed back', 60_000);
  const blocked = (returned()[0]!.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(blocked.status, 'unavailable');
  assert.equal(blocked.sandboxLimited, undefined);
  assert.match(blocked.output ?? '', /MODULE_NOT_FOUND/);
  assert.equal(env.store.workflow.getAssignment(taskId, missingDependency)?.reviewRound, 0);

  const sandboxLimited = await assign('隔离沙箱无法验证 loopback');
  fs.writeFileSync(checkFile, loopbackCheck.join('\n'));
  assert.equal((await submit(sandboxLimited)).status, 'checking');
  const reviewEvents = () => env.store.board.reviewRoundEvents(taskId, sandboxLimited, 1);
  await waitFor(() => reviewEvents().length > 0, 'sandbox-limited check handed to reviewer', 60_000);
  const request = reviewEvents()[0]!;
  const partial = (request.payload as { preflight: DeliveryPreflightResult[] }).preflight[0]!;
  assert.equal(partial.status, 'unavailable');
  assert.equal(partial.sandboxLimited, true);
  assert.match(partial.output ?? '', /沙箱环境限制.*localhost/);
  assert.match(request.body, /隔离沙箱受限，请复核/);
  assert.deepEqual(request.to, [reviewer.id]);
  assert.equal(returned().length, 1);
});
