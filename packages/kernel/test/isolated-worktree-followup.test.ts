import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { presentationKeyOf, type AbsPath, type BoardEventMeta, type TaskId } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import type { Confine } from '../src/orchestrator/environment-runner';
import { leadIntegrationWorktree, leadUsesIntegrationWorktree } from '../src/util/lead-worktree';
import { gitExec, gitOrThrow } from '../src/worktree/git';
import { marker, sendLead, until } from './helpers/checkpoint';
import { makeFakeAdapters } from './helpers/flow';

const unconfined: Confine = (argv) => ({ argv });
const LEAD_MODEL = { backend: 'claude-code' as const, modelId: 'sonnet', effort: null };

async function makeGitRepo(t: TestContext, files: Record<string, string> = { 'a.ts': 'export const a = 1;\n' }, branch = 'main') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-iso-followup-')));
  const repo = path.join(root, 'repo') as AbsPath;
  const wtRoot = path.join(root, 'wt') as AbsPath;
  fs.mkdirSync(repo, { recursive: true });
  await gitOrThrow(repo, ['init', '-b', branch]);
  await gitOrThrow(repo, ['config', 'user.name', 'Test']);
  await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  await gitOrThrow(repo, ['add', '-A']);
  await gitOrThrow(repo, ['commit', '-m', 'init']);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return { root, repo, wtRoot };
}

async function mergeTask(k: Awaited<ReturnType<typeof createKernel>>, taskId: TaskId) {
  const preview = await k.rpc.call('merge/preview', { taskId });
  return k.rpc.call('merge/apply', {
    taskId,
    expectedTargetHead: preview.targetHead,
    expectedCandidateSha: preview.candidateSha,
  });
}

test('post-merge follow-up lazily rebuilds from latest target HEAD, reruns env init, updates status, supports round 2 merge & preserves round 1 checkpoint protection', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, {
    '.gitignore': '.env.local\n.env-init-stamp\n',
    'a.ts': 'export const a = 1;\n',
  });
  fs.writeFileSync(path.join(repo, '.env.local'), 'TOKEN=round-secret\n');
  const dbPath = path.join(root, 'kernel.db');
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath,
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  await k.rpc.call('projectEnv/set', {
    projectDir: repo,
    initCommand: 'printf "env-ok" > .env-init-stamp',
    files: ['.env.local'],
  });

  const created = await k.rpc.call('task/create', {
    title: '多轮合入隔离任务',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const taskId = created.task.id;
  const wt1 = leadIntegrationWorktree(k.store, taskId)!;

  // Round 1 turn (captures Round 1 checkpoint) + edit + merge
  const turn1 = await sendLead(k, adapters['claude-code'], taskId, 'r1-msg', '第一轮改动', 'round 1 lead turn');
  assert.equal(fs.readFileSync(path.join(wt1.path, '.env.local'), 'utf8'), 'TOKEN=round-secret\n');
  assert.equal(fs.readFileSync(path.join(wt1.path, '.env-init-stamp'), 'utf8'), 'env-ok');
  fs.writeFileSync(path.join(wt1.path, 'a.ts'), 'export const a = 2;\n');
  adapters['claude-code'].text(turn1.handle, '第一轮已完成');
  adapters['claude-code'].finish(turn1.handle);
  const turn1Ev = await until(
    () => k.store.board.page(taskId, undefined, 20).find((e) => marker(e)?.scope === 'task'),
    'round 1 checkpoint',
  );

  const m1 = await mergeTask(k, taskId);
  assert.equal(m1.status, 'merged');
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'completed');
  assert.equal(leadIntegrationWorktree(k.store, taskId), null);
  assert.equal(fs.existsSync(wt1.path), false);

  // Lazy guarantee: reading snapshot, history, and git status must NOT rebuild the worktree
  await k.rpc.call('task/get', { taskId });
  await k.rpc.call('board/page', { taskId, limit: 50 });
  await k.rpc.call('git/status', { projectDir: repo });
  assert.equal(leadIntegrationWorktree(k.store, taskId), null, 'browsing history/diff must not trigger rebuild');
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'completed');

  // Target branch advances with an external commit before Round 2 starts
  fs.writeFileSync(path.join(repo, 'external.ts'), 'export const ext = true;\n');
  await gitOrThrow(repo, ['add', 'external.ts']);
  await gitOrThrow(repo, ['commit', '-m', 'external main commit']);
  const latestMainSha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();

  // Round 2 follow-up message: rebuilds lazily from latestMainSha, reruns env init, resumes session & notifies lead
  const turn2 = await sendLead(k, adapters['claude-code'], taskId, 'r2-msg', '请继续第二轮改动', 'round 2 lead turn');
  const wt2 = leadIntegrationWorktree(k.store, taskId)!;
  assert.ok(wt2 && fs.existsSync(wt2.path));
  assert.equal(wt2.baseSha, latestMainSha);
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'active');
  assert.equal(k.store.tasks.getTask(taskId)?.baseSha, latestMainSha);
  assert.equal(fs.readFileSync(path.join(wt2.path, 'external.ts'), 'utf8'), 'export const ext = true;\n');
  assert.equal(fs.readFileSync(path.join(wt2.path, 'a.ts'), 'utf8'), 'export const a = 2;\n');
  assert.equal(fs.readFileSync(path.join(wt2.path, '.env.local'), 'utf8'), 'TOKEN=round-secret\n');
  assert.equal(fs.readFileSync(path.join(wt2.path, '.env-init-stamp'), 'utf8'), 'env-ok');

  const open2 = adapters['claude-code'].opened.find((o) => o.handle.sessionId === turn2.handle.sessionId)!;
  assert.equal(open2.opts.cwd, wt2.path);
  assert.notEqual(open2.opts.cwd, repo);
  assert.ok(open2.opts.resumeNativeId, 'same-path rebuild keeps native session continuation');
  assert.match(turn2.input.text, /上一轮改动已合入目标分支 main/);
  assert.match(turn2.input.text, new RegExp(latestMainSha.slice(0, 7)));

  // Timeline contains declared system:isolated_worktree_rebuilt process row (body-independent classification)
  const rebuiltEv = k.store.board.lastSystemEvent(taskId, 'isolated_worktree_rebuilt')!;
  assert.ok(rebuiltEv);
  assert.equal(presentationKeyOf(rebuiltEv.kind, rebuiltEv.payload), 'system:isolated_worktree_rebuilt');
  const wirePage = await k.rpc.call('board/page', { taskId, limit: 30 });
  const wireRebuilt = wirePage.find((e) => e.seq === rebuiltEv.seq)!;
  assert.ok(wireRebuilt);
  const metaWithoutBody: BoardEventMeta = { ...wireRebuilt };
  assert.equal(presentationKeyOf(metaWithoutBody.kind, metaWithoutBody.payload), 'system:isolated_worktree_rebuilt');
  assert.match(rebuiltEv.body, new RegExp(latestMainSha.slice(0, 7)));

  fs.writeFileSync(path.join(wt2.path, 'a.ts'), 'export const a = 3;\n');
  adapters['claude-code'].text(turn2.handle, '第二轮已完成');
  adapters['claude-code'].finish(turn2.handle);
  const turn2Ev = await until(
    () =>
      k.store.board
        .page(taskId, undefined, 30)
        .filter((e) => marker(e)?.scope === 'task')
        .find((e) => e.seq > turn1Ev.seq),
    'round 2 checkpoint',
  );

  // Subsequent turn in Round 2 does NOT repeat the rebuild notice
  const turn2b = await sendLead(k, adapters['claude-code'], taskId, 'r2-followup', '补充确认', 'round 2 second turn');
  assert.doesNotMatch(turn2b.input.text, /上一轮改动已合入目标分支/);
  adapters['claude-code'].text(turn2b.handle, '已确认');
  adapters['claude-code'].finish(turn2b.handle);
  await until(() => k.store.tasks.getSeat(taskId, created.task.leadSeatId)?.runtime === 'idle', 'turn2b idle');

  // Round 1 checkpoint MUST remain protected by mergedIntoTarget, while Round 2 checkpoint can restore_files
  const cp1 = await k.rpc.call('checkpoint/get', { taskId, turnSeq: turn1Ev.seq });
  assert.equal(cp1.rollbackImpact?.mergedIntoTarget, true);
  assert.ok(cp1.rollbackImpact?.restoreBlockedReason);
  await assert.rejects(
    k.rpc.call('checkpoint/rollback', {
      taskId,
      turnSeq: turn1Ev.seq,
      mode: 'restore_files',
      confirmed: true,
      expectedStateToken: cp1.stateToken,
    }),
    /已合入/,
  );

  const cp2 = await k.rpc.call('checkpoint/get', { taskId, turnSeq: turn2Ev.seq });
  assert.equal(cp2.rollbackImpact?.mergedIntoTarget, false);
  assert.equal(cp2.rollbackImpact?.restoreBlockedReason, null);
  await k.rpc.call('checkpoint/rollback', {
    taskId,
    turnSeq: turn2Ev.seq,
    mode: 'restore_files',
    confirmed: true,
    expectedStateToken: cp2.stateToken,
  });
  assert.equal(fs.readFileSync(path.join(wt2.path, 'a.ts'), 'utf8'), 'export const a = 2;\n');

  // Edit again and land Round 2 merge cleanly without interference from Round 1
  fs.writeFileSync(path.join(wt2.path, 'a.ts'), 'export const a = 4;\n');
  const m2 = await mergeTask(k, taskId);
  assert.equal(m2.status, 'merged');
  assert.equal(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8'), 'export const a = 4;\n');
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'completed');
  assert.equal(fs.existsSync(wt2.path), false);
  await k.close();

  // Path-changed continuation after restart (different worktreeRoot): opens fresh session with summary relay + rebuild notice
  const wtRoot2 = path.join(root, 'wt-alt') as AbsPath;
  const adapters2 = makeFakeAdapters(false);
  const k2 = await createKernel({
    dataDir: root,
    dbPath,
    worktreeRoot: wtRoot2,
    startMcp: false,
    sweepOrphans: false,
    adapters: adapters2,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k2.close());

  const turn3 = await sendLead(k2, adapters2['claude-code'], taskId, 'r3-msg', '第三轮换目录继续', 'round 3 lead turn');
  const wt3 = leadIntegrationWorktree(k2.store, taskId)!;
  assert.ok(wt3.path.startsWith(wtRoot2));
  assert.notEqual(wt3.path, wt2.path);
  const open3 = adapters2['claude-code'].opened.find((o) => o.handle.sessionId === turn3.handle.sessionId)!;
  assert.equal(open3.opts.cwd, wt3.path);
  assert.equal(open3.opts.resumeNativeId, null, 'changed worktree path must not native-resume old cwd session');
  assert.match(turn3.input.text, /上一轮改动已合入目标分支 main/);
  adapters2['claude-code'].finish(turn3.handle);
});

test('archived merged task unarchives lazily and rebuilds on chat; dirty archive keeps edits; unmerged round 2 unarchive restores active', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, { 'a.ts': 'export const a = 1;\n' });
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  // 1. Merged -> archive -> unarchive stays completed without eager rebuild, then follow-up chat rebuilds lazily
  const tMerged = await k.rpc.call('task/create', {
    title: '合入后归档恢复',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  fs.writeFileSync(path.join(leadIntegrationWorktree(k.store, tMerged.task.id)!.path, 'a.ts'), 'export const a = 2;\n');
  assert.equal((await mergeTask(k, tMerged.task.id)).status, 'merged');
  await k.rpc.call('task/archive', { taskId: tMerged.task.id });
  const unarchived = await k.rpc.call('task/unarchive', { taskId: tMerged.task.id });
  assert.equal(unarchived.status, 'completed');
  assert.equal(leadIntegrationWorktree(k.store, tMerged.task.id), null, 'unarchiving a merged task must not eagerly rebuild');

  const followTurn = await sendLead(k, adapters['claude-code'], tMerged.task.id, 'p2-chat', '恢复后继续', 'unarchived merged follow-up');
  const wtAfterUnarchive = leadIntegrationWorktree(k.store, tMerged.task.id)!;
  assert.ok(wtAfterUnarchive && fs.existsSync(wtAfterUnarchive.path));
  assert.equal(k.store.tasks.getTask(tMerged.task.id)?.status, 'active');
  const followOpen = adapters['claude-code'].opened.find((o) => o.handle.sessionId === followTurn.handle.sessionId)!;
  assert.equal(followOpen.opts.cwd, wtAfterUnarchive.path);
  adapters['claude-code'].finish(followTurn.handle);
  await until(() => k.store.tasks.getSeat(tMerged.task.id, tMerged.task.leadSeatId)?.runtime === 'idle', 'followTurn idle');

  // 2. Round 2 unmerged dirty edit -> archive (retains) -> unarchive MUST restore active (not completed from Round 1's merge!)
  fs.writeFileSync(path.join(wtAfterUnarchive.path, 'a.ts'), 'export const a = 22;\n');
  await k.rpc.call('task/archive', { taskId: tMerged.task.id });
  assert.equal(fs.existsSync(wtAfterUnarchive.path), true);
  const unarchivedR2 = await k.rpc.call('task/unarchive', { taskId: tMerged.task.id });
  assert.equal(unarchivedR2.status, 'active', 'unmerged round 2 must restore active even though round 1 merged');
  assert.equal(fs.readFileSync(path.join(wtAfterUnarchive.path, 'a.ts'), 'utf8'), 'export const a = 22;\n');

  // 3. Unmerged dirty archive -> unarchive preserves edits and resumes lead turn in the same worktree
  const tDirty = await k.rpc.call('task/create', {
    title: '未合入脏归档恢复',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const dirtyWt = leadIntegrationWorktree(k.store, tDirty.task.id)!;
  fs.writeFileSync(path.join(dirtyWt.path, 'a.ts'), 'export const a = 7;\n');
  await k.rpc.call('task/archive', { taskId: tDirty.task.id });
  await k.rpc.call('task/unarchive', { taskId: tDirty.task.id });
  const dirtyTurn = await sendLead(k, adapters['claude-code'], tDirty.task.id, 'p3-chat', '继续编辑', 'dirty unarchive turn');
  const dirtyOpen = adapters['claude-code'].opened.find((o) => o.handle.sessionId === dirtyTurn.handle.sessionId)!;
  assert.equal(dirtyOpen.opts.cwd, dirtyWt.path);
  assert.equal(fs.readFileSync(path.join(dirtyWt.path, 'a.ts'), 'utf8'), 'export const a = 7;\n');
  adapters['claude-code'].finish(dirtyTurn.handle);
});

test('missing target branch, switched main branch, and non-git repo block rebuild without projectDir fallback and recover via retry or new message', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, { 'a.ts': 'export const a = 1;\n' }, 'feature-a');
  await gitOrThrow(repo, ['branch', 'other']);
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  const created = await k.rpc.call('task/create', {
    title: '目标分支异常恢复',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const taskId = created.task.id;
  const leadId = created.task.leadSeatId;
  fs.writeFileSync(path.join(leadIntegrationWorktree(k.store, taskId)!.path, 'a.ts'), 'export const a = 2;\n');
  assert.equal((await mergeTask(k, taskId)).status, 'merged');

  // Case A: main checkout switched to another branch -> fails clearly, does not touch repo, recovers via seat/retry
  await gitOrThrow(repo, ['checkout', 'other']);
  const sentBeforeA = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({ taskId, text: '切错分支后继续', mentions: [], focusSeatId: null, clientMessageId: 'err-branch' });
  await until(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'failed', 'lead fails on wrong branch');
  assert.equal(adapters['claude-code'].sent.length, sentBeforeA);
  assert.match(k.store.tasks.getSeat(taskId, leadId)?.statusReason ?? '', /目标分支 feature-a 不一致.*切回 feature-a/);
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'completed');

  await gitOrThrow(repo, ['checkout', 'feature-a']);
  await k.rpc.call('seat/retry', { taskId, seatId: leadId });
  await until(() => adapters['claude-code'].sent.length === sentBeforeA + 1, 'retry starts turn after switching back');
  const turnA = adapters['claude-code'].sent.at(-1)!;
  assert.notEqual(adapters['claude-code'].opened.at(-1)!.opts.cwd, repo);
  adapters['claude-code'].finish(turnA.handle);
  await until(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turnA idle');

  fs.writeFileSync(path.join(leadIntegrationWorktree(k.store, taskId)!.path, 'a.ts'), 'export const a = 3;\n');
  assert.equal((await mergeTask(k, taskId)).status, 'merged');

  // Case B: target branch deleted -> fails clearly, recovers by sending a new message after branch is recreated
  await gitOrThrow(repo, ['checkout', 'other']);
  await gitOrThrow(repo, ['branch', '-D', 'feature-a']);
  const sentBeforeB = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({ taskId, text: '分支被删后继续', mentions: [], focusSeatId: null, clientMessageId: 'err-deleted' });
  await until(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'failed', 'lead fails on deleted target branch');
  assert.equal(adapters['claude-code'].sent.length, sentBeforeB);
  assert.match(k.store.tasks.getSeat(taskId, leadId)?.statusReason ?? '', /目标分支 feature-a 已不存在/);

  await gitOrThrow(repo, ['checkout', '-b', 'feature-a']);
  const turnB = await sendLead(k, adapters['claude-code'], taskId, 'recover-new-msg', '重建分支后重发消息', 'new msg recovers failed lead');
  assert.notEqual(adapters['claude-code'].opened.at(-1)!.opts.cwd, repo);
  adapters['claude-code'].finish(turnB.handle);
  await until(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'turnB idle');

  fs.writeFileSync(path.join(leadIntegrationWorktree(k.store, taskId)!.path, 'a.ts'), 'export const a = 4;\n');
  assert.equal((await mergeTask(k, taskId)).status, 'merged');

  // Case C: directory is no longer a Git repo -> fails clearly, recovers once .git returns
  const gitDir = path.join(repo, '.git');
  const gitBackup = path.join(root, '.git-backup');
  fs.renameSync(gitDir, gitBackup);
  const sentBeforeC = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({ taskId, text: '非 Git 后继续', mentions: [], focusSeatId: null, clientMessageId: 'err-nongit' });
  await until(() => k.store.tasks.getSeat(taskId, leadId)?.runtime === 'failed', 'lead fails when .git missing');
  assert.equal(adapters['claude-code'].sent.length, sentBeforeC);
  assert.match(k.store.tasks.getSeat(taskId, leadId)?.statusReason ?? '', /不再是 Git 仓库/);

  fs.renameSync(gitBackup, gitDir);
  await k.rpc.call('seat/retry', { taskId, seatId: leadId });
  await until(() => adapters['claude-code'].sent.length === sentBeforeC + 1, 'retry succeeds after .git restored');
  assert.notEqual(adapters['claude-code'].opened.at(-1)!.opts.cwd, repo);
  adapters['claude-code'].finish(adapters['claude-code'].sent.at(-1)!.handle);
});

test('externally lost unmerged worktree recovers from task branch when present and refuses when branch is also gone (active and retained-archive)', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, { 'a.ts': 'export const a = 1;\n' });
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  // 1. Active unmerged task: committed edits on branch survive external directory deletion
  const activeTask = await k.rpc.call('task/create', {
    title: '活跃任务目录外部丢失',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const activeWt = leadIntegrationWorktree(k.store, activeTask.task.id)!;
  fs.writeFileSync(path.join(activeWt.path, 'a.ts'), 'export const a = 100;\n');
  await k.rpc.call('merge/preview', { taskId: activeTask.task.id }); // auto-commits lead work on task branch
  fs.rmSync(activeWt.path, { recursive: true, force: true });

  const recoveredTurn = await sendLead(
    k,
    adapters['claude-code'],
    activeTask.task.id,
    'recover-active',
    '继续未合入工作',
    'active recovery turn',
  );
  const recoveredWt = leadIntegrationWorktree(k.store, activeTask.task.id)!;
  assert.equal(fs.existsSync(recoveredWt.path), true);
  assert.equal(fs.readFileSync(path.join(recoveredWt.path, 'a.ts'), 'utf8'), 'export const a = 100;\n');
  assert.match(recoveredTurn.input.text, /已从任务分支/);
  const rebuiltEv = k.store.board.lastSystemEvent(activeTask.task.id, 'isolated_worktree_rebuilt')!;
  assert.equal((rebuiltEv.payload as { reason?: string }).reason, 'branch_recovered');
  adapters['claude-code'].finish(recoveredTurn.handle);
  await until(() => k.store.tasks.getSeat(activeTask.task.id, activeTask.task.leadSeatId)?.runtime === 'idle', 'recovered idle');

  // 2. Active unmerged task: BOTH directory and branch deleted externally -> refuses instead of recreating from main
  fs.rmSync(recoveredWt.path, { recursive: true, force: true });
  await gitOrThrow(repo, ['worktree', 'prune']);
  await gitOrThrow(repo, ['branch', '-D', recoveredWt.branch]);
  const sentBeforeLost = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({
    taskId: activeTask.task.id,
    text: '分支也没了',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'both-gone',
  });
  await until(() => k.store.tasks.getSeat(activeTask.task.id, activeTask.task.leadSeatId)?.runtime === 'failed', 'fails when branch gone');
  assert.equal(adapters['claude-code'].sent.length, sentBeforeLost);
  assert.match(k.store.tasks.getSeat(activeTask.task.id, activeTask.task.leadSeatId)?.statusReason ?? '', /均已丢失.*无法自动找回/);
  assert.equal(fs.existsSync(recoveredWt.path), false, 'must not silently recreate from main');

  // 3. Reviewer case: archived task retained worktree record, then directory is moved externally
  // 3a: task branch still exists -> unarchive recovers from task branch (preserving branch commits)
  const archivedWithBranch = await k.rpc.call('task/create', {
    title: '归档保留后目录被移走-分支尚在',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt3a = leadIntegrationWorktree(k.store, archivedWithBranch.task.id)!;
  fs.writeFileSync(path.join(wt3a.path, 'a.ts'), 'export const a = 301;\n');
  await k.rpc.call('merge/preview', { taskId: archivedWithBranch.task.id });
  await k.rpc.call('task/archive', { taskId: archivedWithBranch.task.id });
  assert.equal(k.store.runtime.worktree(archivedWithBranch.task.id, null)?.state, 'ready', 'archive retains unmerged worktree record');
  fs.renameSync(wt3a.path, path.join(root, 'moved-wt-3a'));

  const unarchived3a = await k.rpc.call('task/unarchive', { taskId: archivedWithBranch.task.id });
  assert.equal(unarchived3a.status, 'active');
  assert.equal(fs.existsSync(wt3a.path), true);
  assert.equal(fs.readFileSync(path.join(wt3a.path, 'a.ts'), 'utf8'), 'export const a = 301;\n');

  // 3b: directory moved externally AND task branch deleted -> unarchive refuses and keeps task archived
  const archivedBothGone = await k.rpc.call('task/create', {
    title: '归档保留后目录与分支皆失',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt3b = leadIntegrationWorktree(k.store, archivedBothGone.task.id)!;
  fs.writeFileSync(path.join(wt3b.path, 'a.ts'), 'export const a = 302;\n');
  await k.rpc.call('task/archive', { taskId: archivedBothGone.task.id });
  assert.equal(k.store.runtime.worktree(archivedBothGone.task.id, null)?.state, 'ready');
  fs.renameSync(wt3b.path, path.join(root, 'moved-wt-3b'));
  await gitOrThrow(repo, ['worktree', 'prune']);
  await gitOrThrow(repo, ['branch', '-D', wt3b.branch]);

  await assert.rejects(k.rpc.call('task/unarchive', { taskId: archivedBothGone.task.id }), /均已丢失.*无法自动找回/);
  assert.equal(k.store.tasks.getTask(archivedBothGone.task.id)?.status, 'archived');
  assert.equal(fs.existsSync(wt3b.path), false);

  // 4. Blocker #2: external loss BEFORE archiveTask (directory + branch deleted first, then archive, then unarchive)
  // Cleanup must NOT mark the unverified missing worktree as `removed`, so unarchive refuses instead of recreating from main.
  const lostBeforeArchive = await k.rpc.call('task/create', {
    title: '先外部丢失再归档恢复-分支也失',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt4a = leadIntegrationWorktree(k.store, lostBeforeArchive.task.id)!;
  fs.writeFileSync(path.join(wt4a.path, 'a.ts'), 'export const a = 401;\n');
  await k.rpc.call('merge/preview', { taskId: lostBeforeArchive.task.id });
  fs.rmSync(wt4a.path, { recursive: true, force: true });
  await gitOrThrow(repo, ['worktree', 'prune']);
  await gitOrThrow(repo, ['branch', '-D', wt4a.branch]);

  await k.rpc.call('task/archive', { taskId: lostBeforeArchive.task.id });
  assert.equal(
    k.store.runtime.worktree(lostBeforeArchive.task.id, null)?.state,
    'ready',
    'missing unmerged worktree must not be marked removed',
  );
  await assert.rejects(k.rpc.call('task/unarchive', { taskId: lostBeforeArchive.task.id }), /均已丢失.*无法自动找回/);
  assert.equal(k.store.tasks.getTask(lostBeforeArchive.task.id)?.status, 'archived');
  assert.equal(fs.existsSync(wt4a.path), false);

  // 4b: external directory deletion BEFORE archiveTask while task branch still exists -> archive retains record & branch, unarchive recovers branch commits
  const dirLostBranchKept = await k.rpc.call('task/create', {
    title: '先删目录再归档恢复-分支尚在',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt4b = leadIntegrationWorktree(k.store, dirLostBranchKept.task.id)!;
  fs.writeFileSync(path.join(wt4b.path, 'a.ts'), 'export const a = 402;\n');
  await k.rpc.call('merge/preview', { taskId: dirLostBranchKept.task.id });
  fs.rmSync(wt4b.path, { recursive: true, force: true });

  await k.rpc.call('task/archive', { taskId: dirLostBranchKept.task.id });
  assert.equal(k.store.runtime.worktree(dirLostBranchKept.task.id, null)?.state, 'ready');
  const unarchived4b = await k.rpc.call('task/unarchive', { taskId: dirLostBranchKept.task.id });
  assert.equal(unarchived4b.status, 'active');
  assert.equal(fs.readFileSync(path.join(wt4b.path, 'a.ts'), 'utf8'), 'export const a = 402;\n');
});

test('forked task shares the same post-merge follow-up rebuild, round 2 merge, and unmerged loss handling', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, { 'a.ts': 'export const a = 1;\n' });
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  const src = await k.rpc.call('task/create', {
    title: '源任务',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
  });
  const srcTurn = await sendLead(k, adapters['claude-code'], src.task.id, 'src-1', '起点', 'source turn');
  adapters['claude-code'].text(srcTurn.handle, 'ok');
  adapters['claude-code'].finish(srcTurn.handle);
  const srcEv = await until(
    () => k.store.board.page(src.task.id, undefined, 20).find((e) => marker(e)?.scope === 'task'),
    'source checkpoint',
  );

  const forked = await k.rpc.call('checkpoint/fork', { taskId: src.task.id, turnSeq: srcEv.seq, phase: 'after' });
  const forkId = forked.task.id;
  assert.equal(leadUsesIntegrationWorktree(k.store, forkId), true);
  const forkWt1 = leadIntegrationWorktree(k.store, forkId)!;

  // Round 1 merge on forked task
  fs.writeFileSync(path.join(forkWt1.path, 'a.ts'), 'export const a = 10;\n');
  assert.equal((await mergeTask(k, forkId)).status, 'merged');
  assert.equal(k.store.tasks.getTask(forkId)?.status, 'completed');
  assert.equal(leadIntegrationWorktree(k.store, forkId), null);

  // Follow-up message rebuilds forked task's worktree lazily and allows Round 2 merge
  const forkTurn2 = await sendLead(k, adapters['claude-code'], forkId, 'fork-r2', '分叉任务第二轮', 'fork round 2');
  const forkWt2 = leadIntegrationWorktree(k.store, forkId)!;
  assert.ok(forkWt2 && fs.existsSync(forkWt2.path));
  assert.equal(k.store.tasks.getTask(forkId)?.status, 'active');
  assert.equal(adapters['claude-code'].opened.at(-1)!.opts.cwd, forkWt2.path);
  assert.match(forkTurn2.input.text, /上一轮改动已合入目标分支 main/);
  fs.writeFileSync(path.join(forkWt2.path, 'a.ts'), 'export const a = 20;\n');
  adapters['claude-code'].finish(forkTurn2.handle);
  await until(() => k.store.tasks.getSeat(forkId, forked.task.leadSeatId)?.runtime === 'idle', 'forkTurn2 idle');

  const forkM2 = await mergeTask(k, forkId);
  assert.equal(forkM2.status, 'merged');
  assert.equal(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8'), 'export const a = 20;\n');
  assert.equal(k.store.tasks.getTask(forkId)?.status, 'completed');

  // Unmerged forked task: losing BOTH directory and branch refuses without recreating from main
  const forked2 = await k.rpc.call('checkpoint/fork', { taskId: src.task.id, turnSeq: srcEv.seq, phase: 'after' });
  const fork2Id = forked2.task.id;
  const fork2Wt = leadIntegrationWorktree(k.store, fork2Id)!;
  fs.writeFileSync(path.join(fork2Wt.path, 'a.ts'), 'export const a = 99;\n');
  fs.rmSync(fork2Wt.path, { recursive: true, force: true });
  await gitOrThrow(repo, ['worktree', 'prune']);
  await gitOrThrow(repo, ['branch', '-D', fork2Wt.branch]);
  const sentBeforeForkLost = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({
    taskId: fork2Id,
    text: '分叉目录和分支都丢了',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'fork-both-gone',
  });
  await until(
    () => k.store.tasks.getSeat(fork2Id, forked2.task.leadSeatId)?.runtime === 'failed',
    'forked task fails when both dir and branch gone',
  );
  assert.equal(adapters['claude-code'].sent.length, sentBeforeForkLost);
  assert.match(k.store.tasks.getSeat(fork2Id, forked2.task.leadSeatId)?.statusReason ?? '', /均已丢失.*无法自动找回/);
  assert.equal(fs.existsSync(fork2Wt.path), false);
});

test('retained merged worktree never overwrites colliding ignored local files or silently runs on stale/dirty HEAD', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, {
    '.gitignore': 'local.json\n',
    'a.ts': 'export const a = 1;\n',
  });
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  // 1. Blocker #0: user-saved ignored local.json causes merge cleanup to retain worktree (`state === 'merged'`),
  //    then target branch starts tracking `local.json`. Follow-up MUST refuse and preserve local.json bytes.
  const t0 = await k.rpc.call('task/create', {
    title: '保留工作树忽略文件冲突保护',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt0 = leadIntegrationWorktree(k.store, t0.task.id)!;
  const userBytes = '{"secret":"user-kept-exact-bytes"}\n';
  fs.writeFileSync(path.join(wt0.path, 'local.json'), userBytes);
  fs.writeFileSync(path.join(wt0.path, 'a.ts'), 'export const a = 2;\n');
  assert.equal((await mergeTask(k, t0.task.id)).status, 'merged');
  assert.equal(k.store.runtime.worktree(t0.task.id, null)?.state, 'merged', 'ignored local.json retains merged worktree');
  assert.equal(fs.readFileSync(path.join(wt0.path, 'local.json'), 'utf8'), userBytes);

  // Target branch now force-tracks `local.json` with different content
  fs.writeFileSync(path.join(repo, 'local.json'), '{"from":"main-branch"}\n');
  await gitOrThrow(repo, ['add', '-f', 'local.json']);
  await gitOrThrow(repo, ['commit', '-m', 'track local.json on main']);
  const mainWithLocalSha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();

  const sentBefore0 = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({
    taskId: t0.task.id,
    text: '合入后续聊-忽略文件冲突',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'b0-collision',
  });
  await until(() => k.store.tasks.getSeat(t0.task.id, t0.task.leadSeatId)?.runtime === 'failed', 'refuses on ignored collision');
  assert.equal(adapters['claude-code'].sent.length, sentBefore0);
  assert.match(k.store.tasks.getSeat(t0.task.id, t0.task.leadSeatId)?.statusReason ?? '', /local\.json.*避免覆盖本地文件/);
  assert.equal(fs.readFileSync(path.join(wt0.path, 'local.json'), 'utf8'), userBytes, 'ignored local.json bytes MUST remain untouched');
  assert.equal(k.store.tasks.getTask(t0.task.id)?.status, 'completed');
  assert.equal(k.store.runtime.worktree(t0.task.id, null)?.state, 'merged');
  assert.notEqual((await gitOrThrow(wt0.path, ['rev-parse', 'HEAD'])).trim(), mainWithLocalSha);

  // 2. Blocker #1: retained `merged` worktree has dirty tracked edits while main advances -> MUST refuse (never lie about baseSha/active),
  //    then once dirty edit is cleaned and colliding ignored file moved aside, retry advances HEAD to latest main and succeeds.
  fs.unlinkSync(path.join(wt0.path, 'local.json'));
  fs.writeFileSync(path.join(wt0.path, 'a.ts'), 'export const a = 999;\n');
  fs.writeFileSync(path.join(repo, 'extra.ts'), 'export const extra = true;\n');
  await gitOrThrow(repo, ['add', 'extra.ts']);
  await gitOrThrow(repo, ['commit', '-m', 'advance main again']);
  const latestMainSha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
  const prevBaseSha = k.store.tasks.getTask(t0.task.id)!.baseSha;

  k.orchestrator.sendMessage({
    taskId: t0.task.id,
    text: '合入后续聊-保留树有脏改动',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'b1-dirty',
  });
  await until(() => k.store.tasks.getSeat(t0.task.id, t0.task.leadSeatId)?.runtime === 'failed', 'refuses on dirty retained worktree');
  assert.equal(adapters['claude-code'].sent.length, sentBefore0);
  assert.match(k.store.tasks.getSeat(t0.task.id, t0.task.leadSeatId)?.statusReason ?? '', /存在未提交改动.*保护本地改动/);
  assert.equal(k.store.tasks.getTask(t0.task.id)?.status, 'completed');
  assert.equal(k.store.tasks.getTask(t0.task.id)?.baseSha, prevBaseSha, 'baseSha must not advance when checkout did not happen');
  assert.equal(k.store.runtime.worktree(t0.task.id, null)?.state, 'merged');
  assert.equal(k.store.board.lastSystemEvent(t0.task.id, 'isolated_worktree_rebuilt'), null);
  assert.equal(fs.readFileSync(path.join(wt0.path, 'a.ts'), 'utf8'), 'export const a = 999;\n');

  // Clean local dirty edit -> seat/retry advances HEAD cleanly to latestMainSha and starts the turn
  await gitOrThrow(wt0.path, ['checkout', '--', 'a.ts']);
  await k.rpc.call('seat/retry', { taskId: t0.task.id, seatId: t0.task.leadSeatId });
  await until(() => adapters['claude-code'].sent.length === sentBefore0 + 1, 'retry advances retained worktree cleanly');
  assert.equal((await gitOrThrow(wt0.path, ['rev-parse', 'HEAD'])).trim(), latestMainSha);
  assert.equal(k.store.tasks.getTask(t0.task.id)?.status, 'active');
  assert.equal(k.store.tasks.getTask(t0.task.id)?.baseSha, latestMainSha);
  assert.equal(fs.readFileSync(path.join(wt0.path, 'extra.ts'), 'utf8'), 'export const extra = true;\n');
  adapters['claude-code'].finish(adapters['claude-code'].sent.at(-1)!.handle);
});

test('concurrent archiveTask during post-merge rebuild cancels rebuild, cleans created worktree/branch, and keeps task archived', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, { 'a.ts': 'export const a = 1;\n' });
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  const created = await k.rpc.call('task/create', {
    title: '并发归档取消重建',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const taskId = created.task.id;
  const wt1 = leadIntegrationWorktree(k.store, taskId)!;
  fs.writeFileSync(path.join(wt1.path, 'a.ts'), 'export const a = 2;\n');
  assert.equal((await mergeTask(k, taskId)).status, 'merged');
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'completed');

  // Pause inside cloneDependencies during Round 2 rebuild while archiveTask runs concurrently
  let enteredClone!: () => void;
  const cloneEntered = new Promise<void>((resolve) => {
    enteredClone = resolve;
  });
  let releaseClone!: () => void;
  const cloneGate = new Promise<void>((resolve) => {
    releaseClone = resolve;
  });
  const origClone = k.worktrees.cloneDependencies.bind(k.worktrees);
  let capturedPath: AbsPath | null = null;
  k.worktrees.cloneDependencies = async (repoRootArg, wtPathArg) => {
    capturedPath = wtPathArg;
    enteredClone();
    await cloneGate;
    return origClone(repoRootArg, wtPathArg);
  };

  k.orchestrator.sendMessage({
    taskId,
    text: '并发归档触发重建',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'concurrent-archive-msg',
  });
  await cloneEntered;
  assert.ok(capturedPath && fs.existsSync(capturedPath), 'rebuild created worktree before pause');

  const archivePromise = k.rpc.call('task/archive', { taskId });
  await until(() => k.store.tasks.getTask(taskId)?.status === 'archived', 'archive wrote archived status');
  releaseClone();
  const archived = await archivePromise;

  assert.equal(archived.status, 'archived');
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'archived', 'rebuild must not overwrite archived back to active');
  assert.equal(k.store.runtime.worktree(taskId, null), null);
  assert.equal(fs.existsSync(capturedPath!), false, 'aborted rebuild must clean up its created worktree directory');
  assert.equal(
    (await gitExec(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${wt1.branch}`])).code,
    1,
    'aborted rebuild must clean up its created branch',
  );
  assert.equal(k.store.board.lastSystemEvent(taskId, 'isolated_worktree_rebuilt'), null, 'aborted rebuild must emit no rebuild event');
  assert.equal(adapters['claude-code'].sent.length, 0, 'archived task must not start a turn');
});

test('retained merged worktree handles case-insensitive ignored collision, detached HEAD with unmerged task branch, and same-SHA foreign branch', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, {
    '.gitignore': 'local.json\nLOCAL.JSON\nkeep.local\n',
    'a.ts': 'export const a = 1;\n',
  });
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
    orchestrator: { environmentConfine: unconfined },
  });
  t.after(() => k.close());

  // 1. Round 2 BLOCKER #0: case-insensitive collision (`local.json` vs `LOCAL.JSON` on macOS core.ignorecase=true)
  const tCase = await k.rpc.call('task/create', {
    title: '大小写忽略冲突保护',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wtCase = leadIntegrationWorktree(k.store, tCase.task.id)!;
  const userCaseBytes = '{"secret":"case-sensitive-user-bytes"}\n';
  fs.writeFileSync(path.join(wtCase.path, 'local.json'), userCaseBytes);
  fs.writeFileSync(path.join(wtCase.path, 'a.ts'), 'export const a = 2;\n');
  assert.equal((await mergeTask(k, tCase.task.id)).status, 'merged');
  assert.equal(k.store.runtime.worktree(tCase.task.id, null)?.state, 'merged');
  const headBeforeCase = (await gitOrThrow(wtCase.path, ['rev-parse', 'HEAD'])).trim();

  // Target branch tracks `LOCAL.JSON` (different case)
  fs.writeFileSync(path.join(repo, 'LOCAL.JSON'), '{"from":"main-uppercase"}\n');
  await gitOrThrow(repo, ['add', '-f', 'LOCAL.JSON']);
  await gitOrThrow(repo, ['commit', '-m', 'track LOCAL.JSON on main']);

  const sentBeforeCase = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({
    taskId: tCase.task.id,
    text: '大小写冲突续聊',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'case-collision',
  });
  await until(
    () => k.store.tasks.getSeat(tCase.task.id, tCase.task.leadSeatId)?.runtime === 'failed',
    'refuses case-insensitive collision',
  );
  assert.equal(adapters['claude-code'].sent.length, sentBeforeCase);
  assert.match(k.store.tasks.getSeat(tCase.task.id, tCase.task.leadSeatId)?.statusReason ?? '', /local\.json.*避免覆盖本地文件/);
  assert.equal(fs.readFileSync(path.join(wtCase.path, 'local.json'), 'utf8'), userCaseBytes, 'local.json bytes must stay intact');
  assert.equal((await gitOrThrow(wtCase.path, ['rev-parse', 'HEAD'])).trim(), headBeforeCase, 'HEAD must stay unchanged');

  // 2. Round 2 BLOCKER #1a: detached HEAD on old merged commit while task branch holds unmerged commit -> refuse & never reset branch
  const tBranch = await k.rpc.call('task/create', {
    title: '保留工作树分支保护',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wtBranch = leadIntegrationWorktree(k.store, tBranch.task.id)!;
  fs.writeFileSync(path.join(wtBranch.path, 'keep.local'), 'keep\n');
  fs.writeFileSync(path.join(wtBranch.path, 'a.ts'), 'export const a = 3;\n');
  assert.equal((await mergeTask(k, tBranch.task.id)).status, 'merged');
  assert.equal(k.store.runtime.worktree(tBranch.task.id, null)?.state, 'merged');
  const mergedWtHead = (await gitOrThrow(wtBranch.path, ['rev-parse', 'HEAD'])).trim();

  // User commits an unmerged change on the task branch, then detaches HEAD to the older merged commit
  fs.writeFileSync(path.join(wtBranch.path, 'branch-only.ts'), 'export const kept = 1;\n');
  await gitOrThrow(wtBranch.path, ['add', 'branch-only.ts']);
  await gitOrThrow(wtBranch.path, ['commit', '-m', 'unmerged commit on task branch']);
  const unmergedBranchSha = (await gitOrThrow(wtBranch.path, ['rev-parse', `refs/heads/${wtBranch.branch}`])).trim();
  await gitOrThrow(wtBranch.path, ['checkout', '--detach', mergedWtHead]);

  // Main advances with a new commit
  fs.writeFileSync(path.join(repo, 'main-next.ts'), 'export const next = 1;\n');
  await gitOrThrow(repo, ['add', 'main-next.ts']);
  await gitOrThrow(repo, ['commit', '-m', 'main next']);
  const mainNextSha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();

  const sentBeforeDetach = adapters['claude-code'].sent.length;
  k.orchestrator.sendMessage({
    taskId: tBranch.task.id,
    text: '游离 HEAD 续聊',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'detached-retained',
  });
  await until(() => k.store.tasks.getSeat(tBranch.task.id, tBranch.task.leadSeatId)?.runtime === 'failed', 'refuses detached HEAD');
  assert.equal(adapters['claude-code'].sent.length, sentBeforeDetach);
  assert.match(k.store.tasks.getSeat(tBranch.task.id, tBranch.task.leadSeatId)?.statusReason ?? '', /游离 HEAD.*切回/);
  assert.equal(
    (await gitOrThrow(repo, ['rev-parse', `refs/heads/${wtBranch.branch}`])).trim(),
    unmergedBranchSha,
    'task branch unmerged commit must NOT be reset',
  );
  assert.equal(k.store.tasks.getTask(tBranch.task.id)?.status, 'completed');
  assert.equal(k.store.runtime.worktree(tBranch.task.id, null)?.state, 'merged');

  // 3. Round 2 BLOCKER #1b: retained worktree switched to another branch at the EXACT same SHA as targetHead -> refuse & never start
  await gitOrThrow(wtBranch.path, ['checkout', '-b', 'foreign-same-sha', mainNextSha]);
  k.orchestrator.sendMessage({
    taskId: tBranch.task.id,
    text: '同 SHA 异分支续聊',
    mentions: [],
    focusSeatId: null,
    clientMessageId: 'foreign-same-sha',
  });
  await until(
    () => (k.store.tasks.getSeat(tBranch.task.id, tBranch.task.leadSeatId)?.statusReason ?? '').includes('foreign-same-sha'),
    'refuses foreign branch at same SHA',
  );
  assert.equal(k.store.tasks.getSeat(tBranch.task.id, tBranch.task.leadSeatId)?.runtime, 'failed');
  assert.equal(adapters['claude-code'].sent.length, sentBeforeDetach);
  assert.equal(k.store.tasks.getTask(tBranch.task.id)?.status, 'completed');
  assert.equal(k.store.runtime.worktree(tBranch.task.id, null)?.state, 'merged');
});
