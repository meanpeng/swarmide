import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Assignment, BoardEvent, BoardSeq, ReviewCheckResultPayload, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import type { CheckedDelivery } from '../src/orchestrator/delivery-verification';
import { formatMailboxBatch } from '../src/orchestrator/prompts';
import { gitOrThrow } from '../src/worktree/git';
import { makeEnv } from './helpers/flow';

function staff(handle: string, access: 'read' | 'write'): StaffingRow {
  return {
    handle, charter: { ...emptyCharter(), responsibility: handle },
    model: { backend: 'antigravity', modelId: 'm', effort: null },
    permission: access === 'write' ? 'ask' : 'read_only', access, checks: [], candidateId: null,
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
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
    scripts: {
      test: 'node reviewer.cjs',
      'test:failure': 'node check.cjs && exit 7',
      'test:missing': 'node missing-dep.cjs',
      dev: 'node reviewer.cjs',
    },
  }));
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

  const snap = await env.orch.createTask({
    title: '验证交付', projectDir: repo, lead: { backend: 'codex', modelId: 'm', effort: null }, permission: 'ask',
  });
  const { id: taskId, leadSeatId } = snap.task;
  const lead = { taskId, seatId: leadSeatId, role: 'lead' as const };
  const staffing = env.orch.proposeStaffing(taskId, leadSeatId, '测试', [staff('作者', 'write'), staff('审查', 'read')]);
  const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: staffing.proposalSeq, decision: 'approve' });
  const author = { taskId, seatId: seats.find((seat) => seat.handle === '作者')!.id, role: 'member' as const };
  const reviewer = { taskId, seatId: seats.find((seat) => seat.handle === '审查')!.id, role: 'member' as const };
  const { assignment, seq } = await env.orch.handleMcpTool(lead, 'assign', {
    seatHandle: '作者', brief: '实现功能', checkers: ['审查'],
  }) as { assignment: Assignment; seq: BoardSeq };
  const { id: assignmentId } = assignment;
  assert.match(formatMailboxBatch(env.store, taskId, [seq]).text, new RegExp(assignmentId));

  const worktree = env.store.worktree(taskId, author.seatId)!.path;
  const prepare = (summary: string) => env.orch.handleMcpTool(author, 'prepare_delivery_check', { assignmentId, summary }) as
    Promise<{ preparedSeq: BoardSeq; deliverySha: string; baseSha: string; worktree: string }>;
  const submit = (preparedSeq: BoardSeq, checks = [runCheck(worktree)]) =>
    env.orch.handleMcpTool(author, 'submit_for_review', { assignmentId, verification: { preparedSeq, checks } }) as Promise<CheckedDelivery>;
  await assert.rejects(env.orch.handleMcpTool(reviewer, 'prepare_delivery_check', { assignmentId }), /不属于/);

  const unchanged = await prepare('empty candidate');
  assert.equal(unchanged.deliverySha, unchanged.baseSha);
  fs.writeFileSync(path.join(worktree, 'feature.txt'), 'broken\n');
  const broken = await prepare('broken candidate');
  await assert.rejects(submit(unchanged.preparedSeq), /验证记录已过期/);
  assert.equal(broken.baseSha, baseSha);
  assert.equal(fs.realpathSync(broken.worktree), fs.realpathSync(worktree));
  assert.equal((await prepare('retry existing preparation')).preparedSeq, broken.preparedSeq);
  await assert.rejects(env.orch.handleMcpTool(author, 'submit_for_review', { assignmentId }), /本轮已准备验证/);
  const failed = await submit(broken.preparedSeq);
  assert.equal(failed.status, 'verification_failed');
  assert.equal(failed.reviewRound, 0);
  assert.equal(failed.deliverySha, broken.deliverySha);
  assert.equal(env.store.getAssignment(taskId, assignmentId)!.state, 'working');
  assert.deepEqual(await submit(broken.preparedSeq), failed);
  const failedEvent = env.store.getEvent(taskId, failed.verificationSeq!)!;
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
  assert.deepEqual(env.store.getEvent(taskId, failedAgain.verificationSeq!)!.to, []);

  fs.writeFileSync(path.join(worktree, 'feature.txt'), 'fixed\n');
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
  assert.ok(!env.store.deliveriesFor(taskId, author.seatId, ['pending']).some((entry) => entry.seq === failedEvent.seq));
  assert.deepEqual(await submit(fixed.preparedSeq), passed);
  const review = env.store.getEvent(taskId, passed.verificationSeq!)!;
  assert.equal(review.kind, 'review_request');
  assert.deepEqual(review.to, [reviewer.seatId]);
  const reviewText = formatMailboxBatch(env.store, taskId, [review.seq]).text;
  assert.ok(reviewText.includes(`diffBaseSha=${baseSha}`));
  assert.ok(reviewText.includes(`reviewedSha=${fixed.deliverySha}`));
  assert.match(reviewText, /node check.cjs \(exit 0\)/);
  const read = await env.orch.handleMcpTool(reviewer, 'board_read', { seqs: [review.seq] }) as { events: typeof review[] };
  assert.deepEqual((read.events[0]!.payload as { verification: unknown }).verification, {
    preparedSeq: fixed.preparedSeq, source: 'author_reported',
    checks: [{ command: 'node check.cjs', exitCode: 0, output: 'feature passes' }],
  });

  const reviewArgs = { assignmentId, round: 1, reviewedSha: fixed.deliverySha };
  const runReview = (script?: string) => env.orch.handleMcpTool(reviewer, 'run_review_check', { ...reviewArgs, script });
  const approve = () => env.orch.handleMcpTool(reviewer, 'review_verdict', { ...reviewArgs, verdict: 'approve' }) as Promise<{ state: string }>;
  await assert.rejects(env.orch.handleMcpTool(author, 'run_review_check', reviewArgs), /只有本轮指定审查人/);
  await assert.rejects(env.orch.handleMcpTool(reviewer, 'run_review_check', { ...reviewArgs, reviewedSha: broken.deliverySha }), /审查轮次或提交已变化/);
  await assert.rejects(runReview('test; whoami'), /脚本名/);
  assert.deepEqual(await runReview(), { status: 'available_scripts', scripts: ['test', 'test:failure', 'test:missing'] });
  assert.match(reviewText, /run_review_check/);

  const resultRefs: BoardSeq[] = [];
  if (process.platform === 'darwin') {
    // The author may edit their working copy after submission. The reviewer should still run the frozen revision.
    fs.writeFileSync(path.join(worktree, 'feature.txt'), 'unsubmitted edit\n');
    process.env.SWARMIDE_REVIEW_TEST_SECRET = 'do not inherit';
    t.after(() => { delete process.env.SWARMIDE_REVIEW_TEST_SECRET; });
    async function expectResult(name: string, checkBlockWhileRunning = false) {
      let resolve!: (event: BoardEvent | null) => void;
      const promise = new Promise<BoardEvent | null>((done) => { resolve = done; });
      const off = env.orch.onEvent((event, payload) => {
        if (event !== 'board/appended') return;
        const row = (payload as { event: BoardEvent }).event;
        if ((row.payload as ReviewCheckResultPayload | null)?.type === 'review_check_result') resolve(row);
      });
      const timer = setTimeout(() => resolve(null), 15_000);
      try {
        assert.deepEqual(await runReview(name), { status: 'running', script: name, requested: true, reviewSeq: review.seq });
        if (checkBlockWhileRunning) {
          assert.deepEqual(await runReview(name), { status: 'running', script: name, requested: false, reviewSeq: review.seq });
          await assert.rejects(approve(), /补测仍在运行/);
        }
        const row = await promise;
        assert.ok(row, 'review check did not complete');
        assert.deepEqual(row.refs, [review.seq]);
        assert.deepEqual(row.to, [reviewer.seatId]);
        const payload = row.payload as ReviewCheckResultPayload;
        assert.equal(payload.deliverySha, fixed.deliverySha);
        assert.equal(payload.round, 1);
        assert.equal(payload.checkerSeatId, reviewer.seatId);
        resultRefs.push(row.seq);
        return payload.result;
      } finally {
        clearTimeout(timer);
        off();
      }
    }
    const success = await expectResult('test', true);
    assert.equal(success.status, 'passed', success.output);
    assert.equal(success.exitCode, 0);
    assert.match(success.output, /review passed in isolation/);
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
  const verdictEvent = env.store.page(taskId, undefined, 40).find((event) => event.kind === 'review_verdict')!;
  assert.deepEqual(verdictEvent.refs, [review.seq, ...resultRefs]);
  assert.ok(formatMailboxBatch(env.store, taskId, [verdictEvent.seq], true).text.includes(`#${review.seq}`));
  assert.equal((await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim(), baseSha);
});
