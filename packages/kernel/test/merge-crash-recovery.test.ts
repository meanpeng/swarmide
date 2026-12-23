import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AbsPath } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { gitExec, gitOrThrow } from '../src/worktree/git';
import { mergeStashRef, readPrivateStashSha } from '../src/worktree/merge-apply';
import { waitFor } from './helpers/adapters';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

function initTempRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@swarmide.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SwarmIDE Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('a merged task can continue chatting with its lead without starting member work', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-merge-chat-'));
  const repoDir = path.join(base, 'repo') as AbsPath;
  const dataDir = path.join(base, 'data') as AbsPath;
  const adapters = makeFakeAdapters();
  let kernel: Awaited<ReturnType<typeof createKernel>> | undefined;
  t.after(async () => {
    await kernel?.close();
    fs.rmSync(base, { recursive: true, force: true });
  });
  initTempRepo(repoDir);
  const k = await createKernel({
    dataDir,
    worktreeRoot: path.join(dataDir, 'worktrees') as AbsPath,
    startMcp: false,
    adapters,
  });
  kernel = k;
  const { task } = await k.orchestrator.createTask({
    title: '合入后继续对话',
    projectDir: repoDir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const { id: taskId, leadSeatId } = task;
  const [dev] = await hireSeats(k.orchestrator, taskId, leadSeatId, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const worktree = await k.worktrees.createSeatWorktree(taskId, dev!);
  assert.ok(worktree);
  fs.writeFileSync(path.join(worktree.path, 'feature.txt'), 'merged change\n');
  await k.worktrees.commitSeatWork(taskId, dev!, 'add feature');
  await k.worktrees.integrateSeatBranch(taskId, dev!.id);
  const preview = await k.orchestrator.mergePreview(taskId);
  const result = await k.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha);
  assert.equal(result.status, 'merged');
  const receipt = k.store.board.lastSystemEvent(taskId, 'merge_applied');
  assert.ok(receipt);

  const notification = k.store.board.appendEvent({
    taskId,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: dev!.id },
    body: '旧任务通知',
    createdAt: Date.now(),
  });
  k.store.board.insertDelivery(taskId, notification.seq, leadSeatId, 'lead');
  await waitFor(() => k.store.tasks.getSeat(taskId, leadSeatId)?.runtime === 'idle', 'lead is idle');
  const lead = adapters['claude-code'];
  lead.autoFinish = false;
  const send = (text: string, focusSeatId: typeof leadSeatId | null = null) =>
    k.rpc.call('composer/send', { taskId, clientMessageId: text, text, mentions: [], focusSeatId, followUpMode: 'queue' });
  await assert.rejects(() => send('继续派活', dev!.id), /请把后续消息发给主控/);
  const first = await send('合入后请确认版本');
  assert.ok(first.ok && first.seq);
  const firstTurn = () => lead.sent.find(({ input }) => input.text.includes('合入后请确认版本'));
  await waitFor(() => firstTurn() !== undefined, 'lead receives post-merge message');
  assert.doesNotMatch(firstTurn()!.input.text, /旧任务通知/);

  const followUp = await send('再确认一次');
  assert.ok(followUp.ok && followUp.delivery === 'queued');
  lead.text(firstTurn()!.handle, '合入版本已确认');
  lead.finish(firstTurn()!.handle);
  const secondTurn = () => lead.sent.find(({ input }) => input.text.includes('再确认一次'));
  await waitFor(() => secondTurn() !== undefined, 'lead receives queued follow-up');
  lead.text(secondTurn()!.handle, '再次确认');
  lead.finish(secondTurn()!.handle);
  await waitFor(
    () => k.store.board.page(taskId, undefined, 100).some((event) => event.kind === 'agent_message' && event.body === '再次确认'),
    'lead reply is persisted',
  );

  assert.equal(k.store.tasks.getTask(taskId)?.status, 'completed');
  assert.equal(k.store.board.lastSystemEvent(taskId, 'merge_applied')?.seq, receipt.seq);
  assert.deepEqual(
    k.store.board.deliveriesFor(taskId, leadSeatId, ['pending']).map((delivery) => delivery.seq),
    [notification.seq],
  );
});

test('merge/apply crash consistency: restart after git merge (pre-DB) and after DB commit (pre-cleanup) preserves unique receipt, SHA & local edits', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-merge-crash-'));
  try {
    // Scenario A: Crash AFTER git merge succeeds, BEFORE DB finalization transaction
    {
      const repoDir = path.join(base, 'repo-a') as AbsPath;
      const dataDir = path.join(base, 'data-a') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      const wtRoot = path.join(dataDir, 'worktrees') as AbsPath;
      initTempRepo(repoDir);

      let crashedBeforeDb = false;
      const k1 = await createKernel({
        dataDir,
        dbPath,
        worktreeRoot: wtRoot,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterGitMerge: () => {
              crashedBeforeDb = true;
              throw new Error('SIMULATED_CRASH_BEFORE_DB_COMMIT');
            },
          },
        },
      });
      const snap = await k1.orchestrator.createTask({
        title: '崩溃一致测试A',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      const lead = snap.seats[0]!;
      const [dev, rev] = await hireSeats(k1.orchestrator, taskId, lead.id, [
        { handle: '开发A', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        { handle: '审查A', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
      ]);
      const asg = (await k1.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
        title: '测试派活',
        seatHandle: '开发A',
        brief: '新增 feature-a.txt',
        checkers: ['审查A'],
      })) as { assignmentId: string };
      const devWt = k1.store.runtime.worktree(taskId, dev!.id)!;
      fs.writeFileSync(path.join(devWt.path, 'feature-a.txt'), 'hello A\n', 'utf8');
      const sub = (await k1.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
        assignmentId: asg.assignmentId,
        summary: 'add feature-a',
      })) as { deliverySha: string };
      await k1.orchestrator.handleMcpTool({ taskId, seatId: rev!.id, role: 'member' }, 'review_verdict', {
        assignmentId: asg.assignmentId,
        round: 1,
        reviewedSha: sub.deliverySha,
        verdict: 'approve',
      });
      await k1.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'accept_and_merge', {
        assignmentId: asg.assignmentId,
      });

      // Add a non-overlapping local modification in the main repo before merge/apply
      fs.writeFileSync(path.join(repoDir, 'local-notes.txt'), 'keep me intact\n', 'utf8');
      const preview = await k1.orchestrator.mergePreview(taskId);
      await assert.rejects(
        () => k1.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha),
        /SIMULATED_CRASH_BEFORE_DB_COMMIT/,
      );
      assert.equal(crashedBeforeDb, true);
      assert.equal(k1.store.runtime.listMergeIntentsByState('pending').length, 1);
      assert.equal(k1.store.tasks.getTask(taskId)?.status, 'active');
      assert.equal(k1.store.board.lastSystemEvent(taskId, 'merge_applied'), null);
      const realMergedSha = (await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim();
      await k1.close();

      // Restart kernel -> reconcileOnStartup must detect confirmed merge, emit unique receipt, mark completed, and clean worktrees
      const k2 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
      try {
        assert.equal(k2.store.runtime.listMergeIntentsByState('pending').length, 0);
        const intents = k2.store.runtime.listMergeIntentsOfTask(taskId);
        assert.equal(intents.length, 1);
        assert.equal(intents[0]!.state, 'completed');
        assert.equal(intents[0]!.mergedSha, realMergedSha);
        assert.equal(intents[0]!.cleanupPending, false);
        assert.equal(k2.store.tasks.getTask(taskId)?.status, 'completed');

        const receipts = k2.store.board
          .page(taskId, undefined, 100)
          .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'merge_applied');
        assert.equal(receipts.length, 1, 'must have exactly ONE merge_applied receipt');
        assert.equal((receipts[0]!.payload as { mergedSha?: string }).mergedSha, realMergedSha);
        assert.equal(fs.readFileSync(path.join(repoDir, 'feature-a.txt'), 'utf8'), 'hello A\n');
        assert.equal(fs.readFileSync(path.join(repoDir, 'local-notes.txt'), 'utf8'), 'keep me intact\n');
        assert.equal(fs.existsSync(devWt.path), false, 'worktree should be cleaned up on restart');
        await k2.rpc.call('task/archive', { taskId });
        assert.equal((await k2.rpc.call('task/unarchive', { taskId })).status, 'completed');
      } finally {
        await k2.close();
      }
    }

    // Scenario B: Crash AFTER DB transaction commits, BEFORE post-commit cleanup
    {
      const repoDir = path.join(base, 'repo-b') as AbsPath;
      const dataDir = path.join(base, 'data-b') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      const wtRoot = path.join(dataDir, 'worktrees') as AbsPath;
      initTempRepo(repoDir);

      const k1 = await createKernel({
        dataDir,
        dbPath,
        worktreeRoot: wtRoot,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterDbCommit: () => {
              throw new Error('SIMULATED_CRASH_BEFORE_CLEANUP');
            },
          },
        },
      });
      const snap = await k1.orchestrator.createTask({
        title: '崩溃一致测试B',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      const lead = snap.seats[0]!;
      const [dev, rev] = await hireSeats(k1.orchestrator, taskId, lead.id, [
        { handle: '开发B', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        { handle: '审查B', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
      ]);
      const asg = (await k1.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
        title: '测试派活',
        seatHandle: '开发B',
        brief: '新增 feature-b.txt',
        checkers: ['审查B'],
      })) as { assignmentId: string };
      const devWt = k1.store.runtime.worktree(taskId, dev!.id)!;
      fs.writeFileSync(path.join(devWt.path, 'feature-b.txt'), 'hello B\n', 'utf8');
      const sub = (await k1.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'submit_for_review', {
        assignmentId: asg.assignmentId,
        summary: 'add feature-b',
      })) as { deliverySha: string };
      await k1.orchestrator.handleMcpTool({ taskId, seatId: rev!.id, role: 'member' }, 'review_verdict', {
        assignmentId: asg.assignmentId,
        round: 1,
        reviewedSha: sub.deliverySha,
        verdict: 'approve',
      });
      await k1.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'accept_and_merge', {
        assignmentId: asg.assignmentId,
      });

      fs.writeFileSync(path.join(repoDir, 'keep-b.txt'), 'untouched B\n', 'utf8');
      const preview = await k1.orchestrator.mergePreview(taskId);
      await assert.rejects(
        () => k1.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha),
        /SIMULATED_CRASH_BEFORE_CLEANUP/,
      );
      assert.equal(k1.store.tasks.getTask(taskId)?.status, 'completed');
      assert.equal(k1.store.runtime.listMergeIntentsNeedingCleanup().length, 1);
      assert.equal(fs.existsSync(devWt.path), true, 'worktree still present before cleanup retry');
      const realMergedSha = (await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim();
      await k1.close();

      // Restart -> finishes cleanup WITHOUT duplicating receipt
      const k2 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
      try {
        assert.equal(k2.store.runtime.listMergeIntentsNeedingCleanup().length, 0);
        const receipts = k2.store.board
          .page(taskId, undefined, 100)
          .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'merge_applied');
        assert.equal(receipts.length, 1, 'restart cleanup must NOT duplicate merge_applied receipt');
        assert.equal((receipts[0]!.payload as { mergedSha?: string }).mergedSha, realMergedSha);
        assert.equal(fs.existsSync(devWt.path), false, 'worktree cleaned on restart');
        assert.equal(fs.readFileSync(path.join(repoDir, 'keep-b.txt'), 'utf8'), 'untouched B\n');
      } finally {
        await k2.close();
      }
    }

    // Scenario C: Pending intent whose target branch diverged -> marked needs_reconcile with system notice, never re-runs Git
    {
      const repoDir = path.join(base, 'repo-c') as AbsPath;
      const dataDir = path.join(base, 'data-c') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      initTempRepo(repoDir);
      const initialHead = (await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim();

      const k1 = await createKernel({ dataDir, dbPath, startMcp: false, adapters: makeFakeAdapters() });
      const snap = await k1.orchestrator.createTask({
        title: '分叉待对账测试C',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      k1.store.runtime.insertMergeIntent({
        id: 'mi_diverged_test',
        taskId,
        repoRoot: repoDir,
        targetBranch: 'main',
        targetRef: 'refs/heads/main',
        expectedTargetHead: initialHead,
        candidateSha: '1'.repeat(40),
        integrationPath: path.join(base, 'missing-wt') as AbsPath,
        state: 'pending',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      await k1.close();

      // Advance main with an unrelated commit so targetRef diverged
      fs.writeFileSync(path.join(repoDir, 'diverged.txt'), 'other commit\n', 'utf8');
      execFileSync('git', ['add', 'diverged.txt'], { cwd: repoDir });
      execFileSync('git', ['commit', '-q', '-m', 'unrelated commit'], { cwd: repoDir });
      const divergedHead = (await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim();

      const k2 = await createKernel({ dataDir, dbPath, startMcp: false, adapters: makeFakeAdapters() });
      try {
        const intent = k2.store.runtime.getMergeIntent('mi_diverged_test')!;
        assert.equal(intent.state, 'needs_reconcile');
        assert.equal(k2.store.tasks.getTask(taskId)?.status, 'active', 'diverged intent must not mark task completed');
        assert.equal(k2.store.board.lastSystemEvent(taskId, 'merge_applied'), null);
        const reconcileEv = k2.store.board.lastSystemEvent(taskId, 'merge_needs_reconcile');
        assert.ok(reconcileEv, 'must append merge_needs_reconcile system event');
        await assert.rejects(k2.rpc.call('merge/resolveReconcile', { taskId, intentId: ' ' }), /intentId/);
        await assert.rejects(k2.rpc.call('merge/resolveReconcile', { taskId, intentId: 'missing' }), /未找到/);
        const note = '已核对目标分支';
        assert.deepEqual(await k2.rpc.call('merge/resolveReconcile', { taskId, intentId: intent.id, note }), { status: 'resolved' });
        assert.equal(k2.store.runtime.getMergeIntent(intent.id)?.state, 'aborted');
        await assert.rejects(k2.rpc.call('merge/resolveReconcile', { taskId, intentId: intent.id }), /无需人工对账解除/);
        assert.equal((await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim(), divergedHead, 'must not alter git HEAD');
      } finally {
        await k2.close();
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('merge/apply crash between git merge and stash pop (hasStaged=true): restart recovers stash with staged state, or marks needs_reconcile if unconfirmed', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-merge-stash-crash-'));
  try {
    // ---- Case A: Crash after git merge succeeds, BEFORE stash pop -> restart restores exact stash & staged state ----
    {
      const repoDir = path.join(base, 'repo-a') as AbsPath;
      const dataDir = path.join(base, 'data-a') as AbsPath;
      const wtRoot = path.join(base, 'wt-a') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      initTempRepo(repoDir);

      let crashedIntentId = '';
      let crashedMergedSha = '';
      let crashedStashSha = '';
      const k1 = await createKernel({
        dataDir,
        dbPath,
        worktreeRoot: wtRoot,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterGitMergeBeforeStashPop: ({ intentId, mergedSha, stashSha }) => {
              crashedIntentId = intentId;
              crashedMergedSha = mergedSha;
              crashedStashSha = stashSha ?? '';
              throw new Error('SIMULATED_CRASH_BEFORE_STASH_POP');
            },
          },
        },
      });
      const snap = await k1.orchestrator.createTask({
        title: '暂存合入中断恢复测试A',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      const [dev] = await hireSeats(k1.orchestrator, taskId, snap.task.leadSeatId, [
        { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      const devWt = await k1.worktrees.createSeatWorktree(taskId, dev!);
      assert.ok(devWt);
      fs.writeFileSync(path.join(devWt.path, 'feature-a.ts'), 'export const a = 1;\n', 'utf8');
      await k1.worktrees.commitSeatWork(taskId, dev!, 'feat A');
      await k1.worktrees.integrateSeatBranch(taskId, dev!.id);

      // Stage a non-overlapping file in main workspace (exercises hasStaged=true!)
      fs.writeFileSync(path.join(repoDir, 'staged-local.txt'), 'staged content must survive\n', 'utf8');
      execFileSync('git', ['add', 'staged-local.txt'], { cwd: repoDir });

      const preview = await k1.orchestrator.mergePreview(taskId);
      await assert.rejects(
        () => k1.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha),
        /SIMULATED_CRASH_BEFORE_STASH_POP/,
      );
      assert.ok(crashedIntentId);
      assert.ok(crashedStashSha, 'must persist stashSha before git merge');
      const preRestartIntent = k1.store.runtime.getMergeIntent(crashedIntentId)!;
      assert.equal(preRestartIntent.state, 'pending');
      assert.equal(preRestartIntent.stashSha, crashedStashSha);
      assert.equal(preRestartIntent.stashRestored, false);
      assert.equal(fs.existsSync(path.join(repoDir, 'staged-local.txt')), false, 'file should still be in stash before restart');
      await k1.close();

      // Restart kernel -> reconciler confirms merge + recovers exact stash with --index + commits unique receipt
      const k2 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
      try {
        assert.equal((await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim(), crashedMergedSha);
        assert.equal(fs.readFileSync(path.join(repoDir, 'feature-a.ts'), 'utf8'), 'export const a = 1;\n');
        assert.equal(fs.readFileSync(path.join(repoDir, 'staged-local.txt'), 'utf8'), 'staged content must survive\n');
        const stagedNames = (await gitOrThrow(repoDir, ['diff', '--cached', '--name-only'])).trim().split('\n').filter(Boolean);
        assert.ok(stagedNames.includes('staged-local.txt'), 'staged status must be restored via --index');
        assert.equal(await gitOrThrow(repoDir, ['show', ':staged-local.txt']), 'staged content must survive\n');
        assert.equal(
          await readPrivateStashSha(repoDir, mergeStashRef(crashedIntentId)),
          null,
          'private merge stash ref must be atomically deleted',
        );
        assert.equal((await gitOrThrow(repoDir, ['stash', 'list'])).trim(), '', 'shared refs/stash must never be polluted');

        const receipts = k2.store.board
          .page(taskId, undefined, 50)
          .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'merge_applied');
        assert.equal(receipts.length, 1, 'must produce exactly one merge_applied receipt');
        assert.equal((receipts[0]!.payload as { mergedSha?: string }).mergedSha, crashedMergedSha);
        assert.equal(k2.store.tasks.getTask(taskId)?.status, 'completed');
        const intentAfter = k2.store.runtime.getMergeIntent(crashedIntentId)!;
        assert.equal(intentAfter.state, 'completed');
        assert.equal(intentAfter.stashRestored, true);
      } finally {
        await k2.close();
      }
    }

    // ---- Case B: Crash before stash pop AND private stash ref removed externally -> marks needs_reconcile & resolveMergeReconcile unblocks ----
    {
      const repoDir = path.join(base, 'repo-b') as AbsPath;
      const dataDir = path.join(base, 'data-b') as AbsPath;
      const wtRoot = path.join(base, 'wt-b') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      initTempRepo(repoDir);

      let crashedIntentId = '';
      let crashedStashRef = '';
      const k1 = await createKernel({
        dataDir,
        dbPath,
        worktreeRoot: wtRoot,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterGitMergeBeforeStashPop: ({ intentId, stashRef }) => {
              crashedIntentId = intentId;
              crashedStashRef = stashRef ?? '';
              throw new Error('SIMULATED_CRASH_BEFORE_STASH_POP_B');
            },
          },
        },
      });
      const snap = await k1.orchestrator.createTask({
        title: '暂存丢失待对账测试B',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      const [dev] = await hireSeats(k1.orchestrator, taskId, snap.task.leadSeatId, [
        { handle: '开发B', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      const devWt = await k1.worktrees.createSeatWorktree(taskId, dev!);
      assert.ok(devWt);
      fs.writeFileSync(path.join(devWt.path, 'feature-b.ts'), 'export const b = 2;\n', 'utf8');
      await k1.worktrees.commitSeatWork(taskId, dev!, 'feat B');
      await k1.worktrees.integrateSeatBranch(taskId, dev!.id);

      fs.writeFileSync(path.join(repoDir, 'staged-b.txt'), 'staged b\n', 'utf8');
      execFileSync('git', ['add', 'staged-b.txt'], { cwd: repoDir });

      const preview = await k1.orchestrator.mergePreview(taskId);
      await assert.rejects(
        () => k1.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha),
        /SIMULATED_CRASH_BEFORE_STASH_POP_B/,
      );
      await k1.close();

      // Delete the private stash ref externally before restart so kernel CANNOT confirm restoration
      execFileSync('git', ['update-ref', '-d', crashedStashRef], { cwd: repoDir });

      const k2 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
      try {
        const intent = k2.store.runtime.getMergeIntent(crashedIntentId)!;
        assert.equal(intent.state, 'needs_reconcile', 'missing unconfirmed stash must stay needs_reconcile');
        assert.equal(k2.store.tasks.getTask(taskId)?.status, 'active', 'must not complete task when stash restoration is unconfirmed');
        assert.equal(k2.store.board.lastSystemEvent(taskId, 'merge_applied'), null);
        assert.ok(k2.store.board.lastSystemEvent(taskId, 'merge_needs_reconcile'));

        // Explicit manual resolution unblocks the intent
        const resolved = k2.orchestrator.resolveMergeReconcile(taskId, crashedIntentId, '人工核对完成');
        assert.equal(resolved.state, 'aborted');
      } finally {
        await k2.close();
      }
    }

    // ---- Case C: Sibling linked worktree pushes stash B onto shared refs/stash while main merge recovers A ----
    {
      const repoDir = path.join(base, 'repo-c') as AbsPath;
      const siblingDir = path.join(base, 'sibling-c') as AbsPath;
      const dataDir = path.join(base, 'data-c') as AbsPath;
      const wtRoot = path.join(base, 'wt-c') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      initTempRepo(repoDir);
      execFileSync('git', ['worktree', 'add', '-b', 'sibling-branch', siblingDir, 'HEAD'], { cwd: repoDir });

      let siblingStashSha = '';
      const k = await createKernel({
        dataDir,
        dbPath,
        worktreeRoot: wtRoot,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterGitMergeBeforeStashPop: () => {
              // Concurrent linked worktree pushes unrelated stash B onto shared refs/stash!
              fs.writeFileSync(path.join(siblingDir, 'sibling-b.txt'), 'foreign stash B\n', 'utf8');
              execFileSync('git', ['add', 'sibling-b.txt'], { cwd: siblingDir });
              execFileSync('git', ['stash', 'push', '-m', 'foreign-stash-B'], { cwd: siblingDir });
              siblingStashSha = execFileSync('git', ['rev-parse', 'refs/stash'], { cwd: siblingDir, encoding: 'utf8' }).trim();
            },
          },
        },
      });
      try {
        const snap = await k.orchestrator.createTask({
          title: '并发工作树暂存隔离测试C',
          projectDir: repoDir,
          lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
          permission: 'auto_edit',
        });
        const taskId = snap.task.id;
        const [dev] = await hireSeats(k.orchestrator, taskId, snap.task.leadSeatId, [
          { handle: '开发C', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        ]);
        const devWt = (await k.worktrees.createSeatWorktree(taskId, dev!))!;
        fs.writeFileSync(path.join(devWt.path, 'feature-c.ts'), 'export const c = 3;\n', 'utf8');
        await k.worktrees.commitSeatWork(taskId, dev!, 'feat C');
        await k.worktrees.integrateSeatBranch(taskId, dev!.id);

        fs.writeFileSync(path.join(repoDir, 'staged-a.txt'), 'main staged A\n', 'utf8');
        execFileSync('git', ['add', 'staged-a.txt'], { cwd: repoDir });

        const preview = await k.orchestrator.mergePreview(taskId);
        const res = await k.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha);
        assert.equal(res.status, 'merged');

        // Main workspace MUST have staged-a.txt (staged) and NEVER sibling-b.txt!
        assert.equal(fs.readFileSync(path.join(repoDir, 'staged-a.txt'), 'utf8'), 'main staged A\n');
        assert.equal(await gitOrThrow(repoDir, ['show', ':staged-a.txt']), 'main staged A\n');
        assert.equal(fs.existsSync(path.join(repoDir, 'sibling-b.txt')), false, 'foreign stash B must NEVER be applied to main workspace');
        // Foreign stash B MUST remain untouched at refs/stash!
        assert.equal(
          (await gitOrThrow(repoDir, ['rev-parse', 'refs/stash'])).trim(),
          siblingStashSha,
          'foreign stash B must stay intact in refs/stash',
        );

        // Also verify syncSeatWorktreeFromIntegration uses isolated private refs and NEVER touches shared refs/stash [B, C, D]
        for (const label of ['D', 'C', 'B']) {
          fs.writeFileSync(path.join(siblingDir, `shared-${label}.txt`), `stash ${label}\n`, 'utf8');
          execFileSync('git', ['add', `shared-${label}.txt`], { cwd: siblingDir });
          execFileSync('git', ['stash', 'push', '-m', `foreign-${label}`], { cwd: siblingDir });
        }
        const stashListBeforeSync = (await gitOrThrow(repoDir, ['stash', 'list', '--format=%H %gs'])).trim();
        const sSync = await k.orchestrator.createTask({
          title: '成员同步私有暂存隔离',
          projectDir: repoDir,
          lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
          permission: 'auto_edit',
        });
        const [dev1, dev2] = await hireSeats(k.orchestrator, sSync.task.id, sSync.task.leadSeatId, [
          { handle: '同步甲', access: 'write', backend: 'codex', modelId: 'gpt-5' },
          { handle: '同步乙', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        ]);
        const wt1 = (await k.worktrees.createSeatWorktree(sSync.task.id, dev1!))!;
        const wt2 = (await k.worktrees.createSeatWorktree(sSync.task.id, dev2!))!;
        fs.writeFileSync(path.join(wt1.path, 'upstream.ts'), 'export const up = 1;\n', 'utf8');
        await k.worktrees.commitSeatWork(sSync.task.id, dev1!, 'upstream commit');
        await k.worktrees.integrateSeatBranch(sSync.task.id, dev1!.id);
        // wt2 has both tracked modification and untracked file
        fs.writeFileSync(path.join(wt2.path, 'README.md'), 'local dirty wt2\n', 'utf8');
        fs.writeFileSync(path.join(wt2.path, 'untracked-wt2.txt'), 'untracked bytes wt2\n', 'utf8');
        const syncRes = await k.worktrees.syncSeatWorktreeFromIntegration(sSync.task.id, dev2!.id, { stashDirty: true });
        assert.ok(syncRes.status === 'fast_forward' || syncRes.status === 'merged');
        assert.equal(syncRes.stashed, true);
        assert.equal(fs.readFileSync(path.join(wt2.path, 'upstream.ts'), 'utf8'), 'export const up = 1;\n');
        assert.equal(fs.readFileSync(path.join(wt2.path, 'README.md'), 'utf8'), 'local dirty wt2\n');
        assert.equal(fs.readFileSync(path.join(wt2.path, 'untracked-wt2.txt'), 'utf8'), 'untracked bytes wt2\n');
        assert.equal(
          (await gitOrThrow(repoDir, ['stash', 'list', '--format=%H %gs'])).trim(),
          stashListBeforeSync,
          'shared refs/stash [B, C, D] must remain 100% untouched',
        );
        assert.equal(
          (await gitOrThrow(repoDir, ['for-each-ref', 'refs/swarmide/sync-stash/'])).trim(),
          '',
          'private sync-stash ref must be CAS-deleted',
        );
      } finally {
        await k.close();
      }
    }

    // ---- Case E (R3 Blocker 2): HEAD tracks `config`, user stages `git rm config` + creates untracked `config/settings.json` ----
    {
      const repoDir = path.join(base, 'repo-e') as AbsPath;
      const dataDir = path.join(base, 'data-e') as AbsPath;
      const wtRoot = path.join(base, 'wt-e') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      initTempRepo(repoDir);
      execFileSync('git', ['config', 'core.autocrlf', 'input'], { cwd: repoDir });
      fs.writeFileSync(path.join(repoDir, 'config'), 'old-config-file\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'docs.txt'), 'docs v1\n', 'utf8');
      execFileSync('git', ['add', 'config', 'docs.txt'], { cwd: repoDir });
      execFileSync('git', ['commit', '-q', '-m', 'add config and docs'], { cwd: repoDir });

      const k = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
      try {
        const snap = await k.orchestrator.createTask({
          title: '删文件建同名目录未跟踪保留测试E',
          projectDir: repoDir,
          lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
          permission: 'auto_edit',
        });
        const taskId = snap.task.id;
        const [dev] = await hireSeats(k.orchestrator, taskId, snap.task.leadSeatId, [
          { handle: '文档开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        ]);
        const devWt = (await k.worktrees.createSeatWorktree(taskId, dev!))!;
        fs.writeFileSync(path.join(devWt.path, 'docs.txt'), 'docs v2\n', 'utf8');
        await k.worktrees.commitSeatWork(taskId, dev!, 'update docs only');
        await k.worktrees.integrateSeatBranch(taskId, dev!.id);

        // User stages deletion of tracked `config` and creates untracked `config/settings.json` with CRLF bytes under core.autocrlf=input
        execFileSync('git', ['rm', '-q', 'config'], { cwd: repoDir });
        fs.mkdirSync(path.join(repoDir, 'config'), { recursive: true });
        const settingsBytes = '{"secret":42,"keep":"exact-bytes"}\r\nline2\r\n';
        fs.writeFileSync(path.join(repoDir, 'config', 'settings.json'), settingsBytes, 'utf8');

        const preview = await k.orchestrator.mergePreview(taskId);
        const res = await k.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha);
        assert.equal(res.status, 'merged');
        assert.equal(fs.readFileSync(path.join(repoDir, 'docs.txt'), 'utf8'), 'docs v2\n');
        assert.equal(
          fs.readFileSync(path.join(repoDir, 'config', 'settings.json'), 'utf8'),
          settingsBytes,
          'untracked config/settings.json bytes MUST survive merge/apply',
        );
        const stOut = await gitOrThrow(repoDir, ['status', '--porcelain', '-uall']);
        assert.match(stOut, /^D  config$/m, 'staged deletion of config MUST be preserved');
        assert.match(stOut, /^\?\? config\/settings\.json$/m, 'untracked config/settings.json MUST remain untracked');
        assert.equal((await gitOrThrow(repoDir, ['stash', 'list'])).trim(), '', 'shared refs/stash must stay empty');
        assert.equal(
          (await gitOrThrow(repoDir, ['for-each-ref', 'refs/swarmide/merge-stash/'])).trim(),
          '',
          'private merge-stash ref must be cleaned up',
        );

        // Also verify ignored-file path collision refuses merge BEFORE any reset --hard, keeping ignored file intact
        const repoIgn = path.join(base, 'repo-e-ign') as AbsPath;
        initTempRepo(repoIgn);
        fs.writeFileSync(path.join(repoIgn, '.gitignore'), '*.secret\n', 'utf8');
        fs.writeFileSync(path.join(repoIgn, 'cfg'), 'tracked cfg\n', 'utf8');
        fs.writeFileSync(path.join(repoIgn, 'doc.txt'), 'v1\n', 'utf8');
        execFileSync('git', ['add', '.gitignore', 'cfg', 'doc.txt'], { cwd: repoIgn });
        execFileSync('git', ['commit', '-q', '-m', 'init ign'], { cwd: repoIgn });
        const sIgn = await k.orchestrator.createTask({
          title: '忽略路径碰撞拦截测试',
          projectDir: repoIgn,
          lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
          permission: 'auto_edit',
        });
        const [devIgn] = await hireSeats(k.orchestrator, sIgn.task.id, sIgn.task.leadSeatId, [
          { handle: '开发Ign', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        ]);
        const wtIgn = (await k.worktrees.createSeatWorktree(sIgn.task.id, devIgn!))!;
        fs.writeFileSync(path.join(wtIgn.path, 'doc.txt'), 'v2\n', 'utf8');
        await k.worktrees.commitSeatWork(sIgn.task.id, devIgn!, 'doc v2');
        await k.worktrees.integrateSeatBranch(sIgn.task.id, devIgn!.id);
        execFileSync('git', ['rm', '-q', 'cfg'], { cwd: repoIgn });
        fs.mkdirSync(path.join(repoIgn, 'cfg'), { recursive: true });
        fs.writeFileSync(path.join(repoIgn, 'cfg', 'local.secret'), 'TOP_SECRET_IGNORED\n', 'utf8');
        const prevIgn = await k.orchestrator.mergePreview(sIgn.task.id);
        const resIgn = await k.orchestrator.mergeApply(sIgn.task.id, prevIgn.targetHead, prevIgn.candidateSha);
        assert.equal(resIgn.status, 'conflict', 'ignored-file prefix collision must refuse merge before reset --hard');
        assert.equal(
          fs.readFileSync(path.join(repoIgn, 'cfg', 'local.secret'), 'utf8'),
          'TOP_SECRET_IGNORED\n',
          'ignored file bytes must remain intact',
        );
        assert.match(await gitOrThrow(repoIgn, ['status', '--porcelain']), /^D  cfg$/m, 'staged deletion must remain untouched');
      } finally {
        await k.close();
      }
    }

    // ---- Case D: Crash AFTER private stash ref pinned, BEFORE DB recordMergeIntentStash -> reconciler discovers ref from intentId ----
    {
      const repoDir = path.join(base, 'repo-d') as AbsPath;
      const dataDir = path.join(base, 'data-d') as AbsPath;
      const wtRoot = path.join(base, 'wt-d') as AbsPath;
      const dbPath = path.join(dataDir, 'kernel.sqlite');
      initTempRepo(repoDir);

      let intentIdD = '';
      let pinnedShaD = '';
      const k1 = await createKernel({
        dataDir,
        dbPath,
        worktreeRoot: wtRoot,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterStashPinnedBeforeDbRecord: ({ intentId, stashSha }) => {
              intentIdD = intentId;
              pinnedShaD = stashSha;
              throw new Error('SIMULATED_CRASH_BEFORE_DB_STASH_RECORD');
            },
          },
        },
      });
      const snap = await k1.orchestrator.createTask({
        title: '暂存落库前中断测试D',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const taskId = snap.task.id;
      const [dev] = await hireSeats(k1.orchestrator, taskId, snap.task.leadSeatId, [
        { handle: '开发D', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      const devWt = (await k1.worktrees.createSeatWorktree(taskId, dev!))!;
      fs.writeFileSync(path.join(devWt.path, 'feature-d.ts'), 'export const d = 4;\n', 'utf8');
      await k1.worktrees.commitSeatWork(taskId, dev!, 'feat D');
      await k1.worktrees.integrateSeatBranch(taskId, dev!.id);

      fs.writeFileSync(path.join(repoDir, 'staged-d.txt'), 'staged D before db\n', 'utf8');
      execFileSync('git', ['add', 'staged-d.txt'], { cwd: repoDir });

      const preview = await k1.orchestrator.mergePreview(taskId);
      await assert.rejects(
        () => k1.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha),
        /SIMULATED_CRASH_BEFORE_DB_STASH_RECORD/,
      );
      assert.equal(
        k1.store.runtime.getMergeIntent(intentIdD)!.stashSha,
        null,
        'DB stashSha must still be null before recordMergeIntentStash',
      );
      assert.equal(
        await readPrivateStashSha(repoDir, mergeStashRef(intentIdD)),
        pinnedShaD,
        'private ref must be discoverable from intentId',
      );
      // Simulate that git reset + merge completed on disk while DB stashSha remained null
      execFileSync('git', ['reset', '--hard', 'HEAD'], { cwd: repoDir });
      execFileSync('git', ['merge', '--no-ff', preview.candidateSha, '-m', 'simulated merge D'], { cwd: repoDir });
      const mergedShaD = (await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim();
      await k1.close();

      // Restart -> reconciler derives refs/swarmide/merge-stash/<intentIdD>, restores staged-d.txt with --index, deletes ref & commits!
      const k2 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
      try {
        assert.equal((await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim(), mergedShaD);
        assert.equal(fs.readFileSync(path.join(repoDir, 'staged-d.txt'), 'utf8'), 'staged D before db\n');
        assert.equal(await gitOrThrow(repoDir, ['show', ':staged-d.txt']), 'staged D before db\n');
        assert.equal(await readPrivateStashSha(repoDir, mergeStashRef(intentIdD)), null);
        const intentAfter = k2.store.runtime.getMergeIntent(intentIdD)!;
        assert.equal(intentAfter.state, 'completed');
        assert.equal(intentAfter.stashSha, pinnedShaD);
        assert.equal(intentAfter.stashRestored, true);
      } finally {
        await k2.close();
      }
    }

    // ---- Case F (R4 Blocker 1): Concurrent edit of untracked file during private-stash window NEVER loses newer content B ----
    {
      // F1: Unrelated untracked file edited A -> B during onAfterStashPinnedBeforeDbRecord stays untouched on disk!
      const repoF1 = path.join(base, 'repo-f1') as AbsPath;
      const dataF1 = path.join(base, 'data-f1') as AbsPath;
      const wtF1 = path.join(base, 'wt-f1') as AbsPath;
      initTempRepo(repoF1);
      const kF1 = await createKernel({
        dataDir: dataF1,
        dbPath: path.join(dataF1, 'kernel.sqlite'),
        worktreeRoot: wtF1,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterStashPinnedBeforeDbRecord: () => {
              // User/editor updates unrelated untracked file from A -> B right after private stash is pinned!
              fs.writeFileSync(path.join(repoF1, 'user-notes.txt'), 'CONTENT_B_MUST_WIN\n', 'utf8');
            },
          },
        },
      });
      try {
        const snap = await kF1.orchestrator.createTask({
          title: '未跟踪并发更新保留测试F1',
          projectDir: repoF1,
          lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
          permission: 'auto_edit',
        });
        const [dev] = await hireSeats(kF1.orchestrator, snap.task.id, snap.task.leadSeatId, [
          { handle: '开发F1', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        ]);
        const wt = (await kF1.worktrees.createSeatWorktree(snap.task.id, dev!))!;
        fs.writeFileSync(path.join(wt.path, 'cand-f1.ts'), 'export const f1 = 1;\n', 'utf8');
        await kF1.worktrees.commitSeatWork(snap.task.id, dev!, 'feat f1');
        await kF1.worktrees.integrateSeatBranch(snap.task.id, dev!.id);

        fs.writeFileSync(path.join(repoF1, 'staged-trigger.txt'), 'staged\n', 'utf8');
        execFileSync('git', ['add', 'staged-trigger.txt'], { cwd: repoF1 });
        fs.writeFileSync(path.join(repoF1, 'user-notes.txt'), 'CONTENT_A_INITIAL\n', 'utf8');

        const prev = await kF1.orchestrator.mergePreview(snap.task.id);
        const res = await kF1.orchestrator.mergeApply(snap.task.id, prev.targetHead, prev.candidateSha);
        assert.equal(res.status, 'merged');
        assert.equal(
          fs.readFileSync(path.join(repoF1, 'user-notes.txt'), 'utf8'),
          'CONTENT_B_MUST_WIN\n',
          'unrelated untracked file updated to B must never be overwritten by A',
        );
      } finally {
        await kF1.close();
      }

      // F2: Colliding untracked file (config/settings.json) edited A -> B during onAfterStashPinnedBeforeDbRecord aborts with ZERO side effects and preserves B!
      const repoF2 = path.join(base, 'repo-f2') as AbsPath;
      const dataF2 = path.join(base, 'data-f2') as AbsPath;
      const wtF2 = path.join(base, 'wt-f2') as AbsPath;
      initTempRepo(repoF2);
      fs.writeFileSync(path.join(repoF2, 'config'), 'old-config\n', 'utf8');
      execFileSync('git', ['add', 'config'], { cwd: repoF2 });
      execFileSync('git', ['commit', '-q', '-m', 'add config'], { cwd: repoF2 });
      const kF2 = await createKernel({
        dataDir: dataF2,
        dbPath: path.join(dataF2, 'kernel.sqlite'),
        worktreeRoot: wtF2,
        startMcp: false,
        adapters: makeFakeAdapters(),
        worktree: {
          mergeTestHooks: {
            onAfterStashPinnedBeforeDbRecord: () => {
              // Editor updates colliding untracked file from A -> B before cleanup deletes it!
              fs.writeFileSync(path.join(repoF2, 'config', 'settings.json'), '{"ver":"B_NEWER"}\n', 'utf8');
            },
          },
        },
      });
      try {
        const snap = await kF2.orchestrator.createTask({
          title: '碰撞未跟踪并发漂移拒停测试F2',
          projectDir: repoF2,
          lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
          permission: 'auto_edit',
        });
        const [dev] = await hireSeats(kF2.orchestrator, snap.task.id, snap.task.leadSeatId, [
          { handle: '开发F2', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        ]);
        const wt = (await kF2.worktrees.createSeatWorktree(snap.task.id, dev!))!;
        fs.writeFileSync(path.join(wt.path, 'cand-f2.ts'), 'export const f2 = 2;\n', 'utf8');
        await kF2.worktrees.commitSeatWork(snap.task.id, dev!, 'feat f2');
        await kF2.worktrees.integrateSeatBranch(snap.task.id, dev!.id);

        execFileSync('git', ['rm', '-q', 'config'], { cwd: repoF2 });
        fs.mkdirSync(path.join(repoF2, 'config'), { recursive: true });
        fs.writeFileSync(path.join(repoF2, 'config', 'settings.json'), '{"ver":"A_OLD"}\n', 'utf8');

        const prev = await kF2.orchestrator.mergePreview(snap.task.id);
        const res = await kF2.orchestrator.mergeApply(snap.task.id, prev.targetHead, prev.candidateSha);
        assert.equal(res.status, 'conflict', 'drifted colliding untracked file must abort before any deletion or reset');
        assert.equal(
          fs.readFileSync(path.join(repoF2, 'config', 'settings.json'), 'utf8'),
          '{"ver":"B_NEWER"}\n',
          'newer colliding untracked content B must be preserved untouched',
        );
        assert.match(await gitOrThrow(repoF2, ['status', '--porcelain']), /^D  config$/m, 'staged deletion must remain untouched');
        assert.equal(
          (await gitOrThrow(repoF2, ['for-each-ref', 'refs/swarmide/merge-stash/'])).trim(),
          '',
          'aborted private stash ref must be cleaned up',
        );
      } finally {
        await kF2.close();
      }
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('merge cleanup distinguishes retryable failures (thrown error & git worktree lock) from intentional unmerged retention', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-merge-cleanup-retry-'));
  try {
    // ---- Part 1: Recoverable thrown exception & locked worktree (git worktree remove non-zero) keep cleanup_pending=1 and retry on restart ----
    const repoDir = path.join(base, 'repo-retry') as AbsPath;
    const dataDir = path.join(base, 'data-retry') as AbsPath;
    const wtRoot = path.join(base, 'wt-retry') as AbsPath;
    const dbPath = path.join(dataDir, 'kernel.sqlite');
    initTempRepo(repoDir);

    const k1 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
    const snap = await k1.orchestrator.createTask({
      title: '清理失败重试测试',
      projectDir: repoDir,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const taskId = snap.task.id;
    const [dev] = await hireSeats(k1.orchestrator, taskId, snap.task.leadSeatId, [
      { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const devWt = await k1.worktrees.createSeatWorktree(taskId, dev!);
    assert.ok(devWt);
    fs.writeFileSync(path.join(devWt.path, 'ok.ts'), 'export const ok = true;\n', 'utf8');
    await k1.worktrees.commitSeatWork(taskId, dev!, 'feat ok');
    await k1.worktrees.integrateSeatBranch(taskId, dev!.id);

    // Inject recoverable exception into cleanupTaskWorktrees on first mergeApply
    const origCleanup = k1.worktrees.cleanupTaskWorktrees.bind(k1.worktrees);
    k1.worktrees.cleanupTaskWorktrees = async () => {
      throw new Error('TRANSIENT_CLEANUP_IO_ERROR');
    };
    const preview = await k1.orchestrator.mergePreview(taskId);
    const applyRes = await k1.orchestrator.mergeApply(taskId, preview.targetHead, preview.candidateSha);
    assert.equal(applyRes.status, 'merged');
    assert.ok((applyRes.cleanup?.failed?.length ?? 0) > 0, 'thrown cleanup error must surface in report.failed');
    k1.worktrees.cleanupTaskWorktrees = origCleanup;

    const intentAfterThrow = k1.store.runtime.listMergeIntentsOfTask(taskId)[0]!;
    assert.equal(intentAfterThrow.cleanupPending, true, 'cleanup_pending must stay true after thrown cleanup error');
    assert.equal(fs.existsSync(devWt.path), true, 'worktree still present before retry');
    await k1.close();

    // Now lock the seat worktree with `git worktree lock` so `git worktree remove` returns non-zero!
    execFileSync('git', ['worktree', 'lock', '--reason', 'transient lock', devWt.path], { cwd: repoDir });

    // Restart 1: git worktree remove fails -> must land in failed (NOT clear cleanup_pending!)
    const k2 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
    assert.equal(
      k2.store.runtime.getMergeIntent(intentAfterThrow.id)!.cleanupPending,
      true,
      'cleanup_pending must stay true when git worktree remove returns non-zero',
    );
    assert.equal(fs.existsSync(devWt.path), true, 'locked worktree still present');
    await k2.close();

    // Unlock the worktree and restart 2 -> retry succeeds, removes worktree, and clears cleanup_pending!
    execFileSync('git', ['worktree', 'unlock', devWt.path], { cwd: repoDir });

    // Restart 2a: inject exit code 128 on target ref `rev-parse` -> MUST keep cleanup_pending=true & worktree intact!
    const k2a = await createKernel({
      dataDir,
      dbPath,
      worktreeRoot: wtRoot,
      startMcp: false,
      adapters: makeFakeAdapters(),
      worktree: {
        gitRunner: (cwd, args) =>
          args[0] === 'rev-parse' && args.includes('refs/heads/main')
            ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: simulated rev-parse failure', enoent: false })
            : gitExec(cwd, args),
      },
    });
    assert.equal(
      k2a.store.runtime.getMergeIntent(intentAfterThrow.id)!.cleanupPending,
      true,
      'target ref rev-parse failure must keep cleanup_pending=true',
    );
    assert.equal(k2a.store.runtime.worktrees(taskId).length >= 1, true, 'worktree must remain tracked for retry');
    await k2a.close();

    // Restart 2b: inject exit code 128 on `for-each-ref` -> MUST keep cleanup_pending=true so branch cleanup retries!
    const k2b = await createKernel({
      dataDir,
      dbPath,
      worktreeRoot: wtRoot,
      startMcp: false,
      adapters: makeFakeAdapters(),
      worktree: {
        gitRunner: (cwd, args) =>
          args[0] === 'for-each-ref'
            ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: simulated for-each-ref failure', enoent: false })
            : gitExec(cwd, args),
      },
    });
    assert.equal(
      k2b.store.runtime.getMergeIntent(intentAfterThrow.id)!.cleanupPending,
      true,
      'for-each-ref failure must keep cleanup_pending=true',
    );
    await k2b.close();

    // Restart 3 (healthy Git) -> retry finishes cleanup and clears cleanup_pending!
    const k3 = await createKernel({ dataDir, dbPath, worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
    try {
      assert.equal(
        k3.store.runtime.getMergeIntent(intentAfterThrow.id)!.cleanupPending,
        false,
        'cleanup_pending must clear once retry succeeds',
      );
      assert.equal(fs.existsSync(devWt.path), false, 'worktree must be removed after recovery');
      assert.equal(k3.store.runtime.worktrees(taskId).length, 0, 'all task worktrees cleaned');
    } finally {
      await k3.close();
    }

    // Entry check: missing repoRoot with tracked worktrees must report failed (not empty report)
    const missingRepo = path.join(base, 'repo-missing') as AbsPath;
    const kMiss = await createKernel({
      dbPath: ':memory:',
      worktreeRoot: path.join(base, 'wt-miss') as AbsPath,
      startMcp: false,
      adapters: makeFakeAdapters(),
    });
    try {
      initTempRepo(missingRepo);
      const sMiss = await kMiss.orchestrator.createTask({
        title: '仓库暂不可用测试',
        projectDir: missingRepo,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const [devM] = await hireSeats(kMiss.orchestrator, sMiss.task.id, sMiss.task.leadSeatId, [
        { handle: '开发M', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      await kMiss.worktrees.createSeatWorktree(sMiss.task.id, devM!);
      fs.rmSync(missingRepo, { recursive: true, force: true });
      const missReport = await kMiss.worktrees.cleanupTaskWorktrees(sMiss.task.id);
      assert.ok((missReport.failed?.length ?? 0) > 0, 'missing repoRoot must report failed so cleanup_pending is preserved');
    } finally {
      await kMiss.close();
    }

    // ---- Part 2: Intentional retention (unmerged dirty worktree) clears cleanup_pending while preserving user tree ----
    const repo2 = path.join(base, 'repo-retain') as AbsPath;
    const data2 = path.join(base, 'data-retain') as AbsPath;
    const wt2 = path.join(base, 'wt-retain') as AbsPath;
    initTempRepo(repo2);
    const kRet = await createKernel({
      dataDir: data2,
      dbPath: path.join(data2, 'kernel.sqlite'),
      worktreeRoot: wt2,
      startMcp: false,
      adapters: makeFakeAdapters(),
    });
    try {
      const s2 = await kRet.orchestrator.createTask({
        title: '保留未合入工作树测试',
        projectDir: repo2,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const [devA, devB] = await hireSeats(kRet.orchestrator, s2.task.id, s2.task.leadSeatId, [
        { handle: '开发甲', access: 'write', backend: 'codex', modelId: 'gpt-5' },
        { handle: '开发乙', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      const wtA = (await kRet.worktrees.createSeatWorktree(s2.task.id, devA!))!;
      const wtB = (await kRet.worktrees.createSeatWorktree(s2.task.id, devB!))!;
      fs.writeFileSync(path.join(wtA.path, 'merged.ts'), 'export const m = 1;\n', 'utf8');
      await kRet.worktrees.commitSeatWork(s2.task.id, devA!, 'merged work');
      await kRet.worktrees.integrateSeatBranch(s2.task.id, devA!.id);
      // Leave unmerged dirty edit in devB
      fs.writeFileSync(path.join(wtB.path, 'unmerged-draft.ts'), 'keep me\n', 'utf8');

      const prev2 = await kRet.orchestrator.mergePreview(s2.task.id);
      const res2 = await kRet.orchestrator.mergeApply(s2.task.id, prev2.targetHead, prev2.candidateSha);
      assert.equal(res2.status, 'merged');
      assert.equal(res2.cleanup?.failed?.length ?? 0, 0, 'intentional retention must not be classified as failure');
      assert.ok((res2.cleanup?.retained.length ?? 0) >= 1, 'dirty worktree must be reported in retained');
      assert.equal(fs.existsSync(wtB.path), true, 'dirty worktree must be preserved');
      assert.equal(
        kRet.store.runtime.listMergeIntentsOfTask(s2.task.id)[0]!.cleanupPending,
        false,
        'cleanup_pending clears when only intentional retentions remain',
      );
    } finally {
      await kRet.close();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
