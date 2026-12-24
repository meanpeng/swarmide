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

async function makeGitRepo(t: TestContext, files: Record<string, string> = { 'app.ts': 'export const v = 0;\n' }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-iso-test-')));
  const repo = path.join(root, 'repo') as AbsPath;
  const wtRoot = path.join(root, 'wt') as AbsPath;
  fs.mkdirSync(repo, { recursive: true });
  await gitOrThrow(repo, ['init', '-b', 'main']);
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

test('two isolated tasks edit the same file independently while main directory stays untouched and lead cwd persists across restarts', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t);
  // Leave an uncommitted edit in main: isolated worktrees must cut from HEAD without bringing it in or touching main.
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const v = "main-dirty";\n');
  fs.writeFileSync(path.join(repo, 'untracked-main.txt'), 'stay-in-main\n');

  const dbPath = path.join(root, 'kernel.sqlite');
  const openKernel = (adapters = makeFakeAdapters(false)) =>
    createKernel({
      dataDir: root,
      dbPath,
      worktreeRoot: wtRoot,
      startMcp: false,
      sweepOrphans: false,
      adapters,
      worktree: { cloneDepDirs: [] },
      orchestrator: { environmentConfine: unconfined },
    });

  const adapters1 = makeFakeAdapters(false);
  const k1 = await openKernel(adapters1);
  t.after(() => k1.close());

  const [t1, t2] = await Promise.all([
    k1.rpc.call('task/create', {
      title: '隔离任务一',
      projectDir: repo,
      lead: LEAD_MODEL,
      permission: 'auto_edit',
      isolatedWorktree: true,
    }),
    k1.rpc.call('task/create', {
      title: '隔离任务二',
      projectDir: repo,
      lead: LEAD_MODEL,
      permission: 'auto_edit',
      isolatedWorktree: true,
    }),
  ]);

  assert.equal(t1.task.isolatedWorktree, true);
  assert.equal(t1.task.targetBranch, 'main');
  assert.equal(t2.task.isolatedWorktree, true);
  assert.equal(t2.task.targetBranch, 'main');
  assert.equal(leadUsesIntegrationWorktree(k1.store, t1.task.id), true);
  assert.equal(leadUsesIntegrationWorktree(k1.store, t2.task.id), true);

  const wt1 = leadIntegrationWorktree(k1.store, t1.task.id)!;
  const wt2 = leadIntegrationWorktree(k1.store, t2.task.id)!;
  assert.ok(wt1 && wt2);
  assert.notEqual(wt1.path, wt2.path);
  assert.notEqual(wt1.path, repo);

  // Both cut cleanly from HEAD (neither inherits main's dirty/untracked files)
  assert.equal(fs.readFileSync(path.join(wt1.path, 'app.ts'), 'utf8'), 'export const v = 0;\n');
  assert.equal(fs.readFileSync(path.join(wt2.path, 'app.ts'), 'utf8'), 'export const v = 0;\n');
  assert.equal(fs.existsSync(path.join(wt1.path, 'untracked-main.txt')), false);

  // Declared system fact on board; changing body never changes classification
  const fact = k1.store.board.lastSystemEvent(t1.task.id, 'isolated_worktree')!;
  assert.ok(fact);
  assert.equal(presentationKeyOf(fact.kind, fact.payload), 'system:isolated_worktree');
  const page = await k1.rpc.call('board/page', { taskId: t1.task.id, limit: 20 });
  const wireFact = page.find((e) => e.seq === fact.seq)!;
  assert.ok(wireFact);
  const metaWithoutBody: BoardEventMeta = { ...wireFact };
  assert.equal(presentationKeyOf(metaWithoutBody.kind, metaWithoutBody.payload), 'system:isolated_worktree');
  assert.equal(
    presentationKeyOf(wireFact.kind, { ...wireFact.payload }),
    presentationKeyOf(wireFact.kind, { ...(wireFact.payload as Record<string, unknown>) }),
  );

  // Lead turns open in each task's own isolated worktree and receive worktree prompt context
  const lead1 = await sendLead(k1, adapters1['claude-code'], t1.task.id, 'm1', '修改任务一', 'lead1 turn');
  const opened1 = adapters1['claude-code'].opened.find((o) => o.handle.sessionId === lead1.handle.sessionId)!;
  assert.equal(opened1.opts.cwd, wt1.path);
  assert.match(opened1.opts.systemAppend ?? '', new RegExp(wt1.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(opened1.opts.systemAppend ?? '', /目标分支 main/);
  fs.writeFileSync(path.join(wt1.path, 'app.ts'), 'export const v = "task-1";\n');
  adapters1['claude-code'].finish(lead1.handle);

  const lead2 = await sendLead(k1, adapters1['claude-code'], t2.task.id, 'm2', '修改任务二', 'lead2 turn');
  const opened2 = adapters1['claude-code'].opened.find((o) => o.handle.sessionId === lead2.handle.sessionId)!;
  assert.equal(opened2.opts.cwd, wt2.path);
  fs.writeFileSync(path.join(wt2.path, 'app.ts'), 'export const v = "task-2";\n');
  adapters1['claude-code'].finish(lead2.handle);

  // Each task only sees its own edit; main directory stays completely untouched
  assert.equal(fs.readFileSync(path.join(wt1.path, 'app.ts'), 'utf8'), 'export const v = "task-1";\n');
  assert.equal(fs.readFileSync(path.join(wt2.path, 'app.ts'), 'utf8'), 'export const v = "task-2";\n');
  assert.equal(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8'), 'export const v = "main-dirty";\n');
  assert.equal(fs.readFileSync(path.join(repo, 'untracked-main.txt'), 'utf8'), 'stay-in-main\n');

  // Built-in terminal for the isolated task opens in the isolated worktree
  const term = k1.orchestrator.openTerminal({ taskId: t1.task.id });
  assert.equal(term.cwd, wt1.path);
  await k1.orchestrator.terminals.close(term.id);

  // Reset session and reopen after kernel restart: lead cwd is STILL wt1.path
  await k1.rpc.call('session/reset', { taskId: t1.task.id, seatId: t1.task.leadSeatId });
  await k1.close();

  const adapters2 = makeFakeAdapters(false);
  const k2 = await openKernel(adapters2);
  t.after(() => k2.close());
  assert.equal(leadUsesIntegrationWorktree(k2.store, t1.task.id), true);
  assert.equal(k2.store.tasks.getTask(t1.task.id)?.isolatedWorktree, true);
  const lead1Again = await sendLead(k2, adapters2['claude-code'], t1.task.id, 'm3', '重启后续聊', 'lead1 after restart');
  const reopened1 = adapters2['claude-code'].opened.find((o) => o.handle.sessionId === lead1Again.handle.sessionId)!;
  assert.equal(reopened1.opts.cwd, wt1.path);
  adapters2['claude-code'].finish(lead1Again.handle);
});

test('isolated task creation failure leaves no leftover task, branch or directory and never falls back to projectDir', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-iso-fail-')));
  const nonGitDir = path.join(root, 'plain') as AbsPath;
  const emptyRepo = path.join(root, 'empty-repo') as AbsPath;
  const validRepo = path.join(root, 'valid-repo') as AbsPath;
  const wtRoot = path.join(root, 'wt') as AbsPath;
  fs.mkdirSync(nonGitDir, { recursive: true });
  fs.mkdirSync(emptyRepo, { recursive: true });
  fs.mkdirSync(validRepo, { recursive: true });
  await gitOrThrow(emptyRepo, ['init', '-b', 'main']);
  await gitOrThrow(validRepo, ['init', '-b', 'main']);
  await gitOrThrow(validRepo, ['config', 'user.name', 'Test']);
  await gitOrThrow(validRepo, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(path.join(validRepo, 'README.md'), 'ok\n');
  await gitOrThrow(validRepo, ['add', '-A']);
  await gitOrThrow(validRepo, ['commit', '-m', 'init']);
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters: makeFakeAdapters(false),
    worktree: { cloneDepDirs: [] },
  });
  t.after(() => k.close());

  // 1. Projectless -> rejected, zero tasks
  await assert.rejects(
    k.rpc.call('task/create', { title: '无目录', projectDir: null, lead: LEAD_MODEL, permission: 'auto_edit', isolatedWorktree: true }),
    /绑定本地 Git 项目目录/,
  );
  // 2. Non-Git directory -> rejected, zero tasks
  await assert.rejects(
    k.rpc.call('task/create', {
      title: '非 Git',
      projectDir: nonGitDir,
      lead: LEAD_MODEL,
      permission: 'auto_edit',
      isolatedWorktree: true,
    }),
    /不是 Git 仓库/,
  );
  // 3. Git repo with no commits -> rejected, zero tasks
  await assert.rejects(
    k.rpc.call('task/create', {
      title: '空仓库',
      projectDir: emptyRepo,
      lead: LEAD_MODEL,
      permission: 'auto_edit',
      isolatedWorktree: true,
    }),
    /尚无任何提交/,
  );
  // 4. Failure mid-creation (e.g. cloneDependencies throws after worktree add) -> rolls back branch, directory and DB task
  const origClone = k.worktrees.cloneDependencies.bind(k.worktrees);
  k.worktrees.cloneDependencies = async () => {
    throw new Error('simulated clone failure');
  };
  await assert.rejects(
    k.rpc.call('task/create', {
      title: '中途失败',
      projectDir: validRepo,
      lead: LEAD_MODEL,
      permission: 'auto_edit',
      isolatedWorktree: true,
    }),
    /simulated clone failure/,
  );
  k.worktrees.cloneDependencies = origClone;

  assert.deepEqual(k.store.tasks.listTasks(true), []);
  const branches = (await gitOrThrow(validRepo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/swarm/'])).trim();
  assert.equal(branches, '');
  const wtList = (await gitOrThrow(validRepo, ['worktree', 'list', '--porcelain'])).trim();
  assert.equal(wtList.split('worktree ').length - 1, 1); // only validRepo itself
  // No leftover empty task folder under wtRoot
  if (fs.existsSync(wtRoot)) {
    const repoDirs = fs.readdirSync(wtRoot);
    for (const rd of repoDirs) assert.deepEqual(fs.readdirSync(path.join(wtRoot, rd)), []);
  }
});

test('project environment initialization (local files & init command) runs for isolated lead before its first turn and stays out of merge commits', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, {
    '.gitignore': '.env.local\n.init-done\n',
    'app.ts': 'export const x = 1;\n',
  });
  fs.writeFileSync(path.join(repo, '.env.local'), 'SECRET_TOKEN=local-only-999\n');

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

  await k.rpc.call('projectEnv/set', {
    projectDir: repo,
    initCommand: 'echo ready > .init-done',
    files: ['.env.local'],
  });

  const created = await k.rpc.call('task/create', {
    title: '环境初始化隔离任务',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt = leadIntegrationWorktree(k.store, created.task.id)!;
  assert.ok(wt);

  // Send first message immediately: lead's first turn must wait until init completes!
  let envReadyWhenTurnOpened = false;
  const origSend = adapters['claude-code'].send.bind(adapters['claude-code']);
  adapters['claude-code'].send = async (handle, input) => {
    envReadyWhenTurnOpened = fs.existsSync(path.join(wt.path, '.env.local')) && fs.existsSync(path.join(wt.path, '.init-done'));
    return origSend(handle, input);
  };

  const sent = await sendLead(k, adapters['claude-code'], created.task.id, 'env-m1', '开工', 'lead first turn');
  assert.equal(envReadyWhenTurnOpened, true, 'local files and init command must finish before lead first turn');
  assert.equal(fs.readFileSync(path.join(wt.path, '.env.local'), 'utf8'), 'SECRET_TOKEN=local-only-999\n');
  assert.equal(fs.readFileSync(path.join(wt.path, '.init-done'), 'utf8').trim(), 'ready');

  // Lead modifies app.ts; merge preview commits app.ts but MUST NOT commit .env.local or .init-done
  fs.writeFileSync(path.join(wt.path, 'app.ts'), 'export const x = 2;\n');
  adapters['claude-code'].finish(sent.handle);
  await until(() => k.store.tasks.getSeat(created.task.id, created.task.leadSeatId)?.runtime === 'idle' || undefined, 'lead idle');

  const preview = await k.rpc.call('merge/preview', { taskId: created.task.id });
  assert.equal(preview.diffStats.files, 1);
  const committedFiles = (await gitOrThrow(wt.path, ['diff', '--name-only', `${preview.targetHead}..${preview.candidateSha}`])).trim();
  assert.equal(committedFiles, 'app.ts');

  const applied = await k.rpc.call('merge/apply', {
    taskId: created.task.id,
    expectedTargetHead: preview.targetHead,
    expectedCandidateSha: preview.candidateSha,
  });
  assert.equal(applied.status, 'merged');
  assert.equal(fs.readFileSync(path.join(repo, 'app.ts'), 'utf8'), 'export const x = 2;\n');
  // Cleanup removes worktree cleanly despite copied .env.local and .init-done (registered in clonedDeps)
  assert.equal(fs.existsSync(wt.path), false);
});

test('solo isolated task: uncommitted lead edits merge without loss, late edits mark stale, and unmerged archive retains worktree', async (t) => {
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

  // Part A: solo isolated task edits -> merge/preview commits -> late edit triggers stale -> refresh -> merge/apply -> cleanup
  const solo = await k.rpc.call('task/create', {
    title: '单聊合入测试',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const soloWt = leadIntegrationWorktree(k.store, solo.task.id)!;
  fs.writeFileSync(path.join(soloWt.path, 'a.ts'), 'export const a = 2;\n');
  fs.writeFileSync(path.join(soloWt.path, 'b.ts'), 'export const b = 3;\n');

  const preview1 = await k.rpc.call('merge/preview', { taskId: solo.task.id });
  assert.equal(preview1.targetBranch, 'main');
  assert.equal(preview1.diffStats.files, 2);

  // Additional uncommitted edit AFTER preview1 must cause merge/apply to return stale instead of losing it
  fs.writeFileSync(path.join(soloWt.path, 'c.ts'), 'export const c = 4;\n');
  const staleRes = await k.rpc.call('merge/apply', {
    taskId: solo.task.id,
    expectedTargetHead: preview1.targetHead,
    expectedCandidateSha: preview1.candidateSha,
  });
  assert.equal(staleRes.status, 'stale');

  // Refresh preview picks up c.ts too; merge/apply lands all three files cleanly
  const preview2 = await k.rpc.call('merge/preview', { taskId: solo.task.id });
  assert.equal(preview2.diffStats.files, 3);
  assert.notEqual(preview2.candidateSha, preview1.candidateSha);

  const merged = await k.rpc.call('merge/apply', {
    taskId: solo.task.id,
    expectedTargetHead: preview2.targetHead,
    expectedCandidateSha: preview2.candidateSha,
  });
  assert.equal(merged.status, 'merged');
  assert.equal(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8'), 'export const a = 2;\n');
  assert.equal(fs.readFileSync(path.join(repo, 'b.ts'), 'utf8'), 'export const b = 3;\n');
  assert.equal(fs.readFileSync(path.join(repo, 'c.ts'), 'utf8'), 'export const c = 4;\n');
  assert.equal(fs.existsSync(soloWt.path), false);
  assert.equal((await gitExec(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${soloWt.branch}`])).code, 1);

  await k.rpc.call('task/archive', { taskId: solo.task.id });
  assert.equal(k.store.tasks.getTask(solo.task.id)?.status, 'archived');

  // Part B: archiving an isolated task with unmerged/uncommitted edits MUST retain its worktree & branch
  const unmerged = await k.rpc.call('task/create', {
    title: '未合入归档保护',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const unmergedWt = leadIntegrationWorktree(k.store, unmerged.task.id)!;
  fs.writeFileSync(path.join(unmergedWt.path, 'a.ts'), 'export const a = 999;\n');
  await k.rpc.call('task/archive', { taskId: unmerged.task.id });
  assert.equal(fs.existsSync(unmergedWt.path), true, 'unmerged dirty isolated worktree must not be silently deleted on archive');
  assert.equal(fs.readFileSync(path.join(unmergedWt.path, 'a.ts'), 'utf8'), 'export const a = 999;\n');
  assert.equal((await gitExec(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${unmergedWt.branch}`])).code, 0);
  assert.equal(fs.readFileSync(path.join(repo, 'a.ts'), 'utf8'), 'export const a = 2;\n');
});

test('checkpoint rollback restores lead edits in isolated task while ordinary non-isolated task keeps existing behavior', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, { 'tracked.txt': 'v0\n' });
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

  // 1. Isolated task: lead edits tracked.txt during turn, checkpoint rollback restores it; main stays untouched
  const iso = await k.rpc.call('task/create', {
    title: '隔离回退测试',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt = leadIntegrationWorktree(k.store, iso.task.id)!;
  const turn = await sendLead(k, adapters['claude-code'], iso.task.id, 'rb-1', '改一下 tracked.txt', 'isolated lead turn');
  fs.writeFileSync(path.join(wt.path, 'tracked.txt'), 'v1-by-lead\n');
  adapters['claude-code'].text(turn.handle, '已修改 tracked.txt');
  adapters['claude-code'].finish(turn.handle);

  const turnEv = await until(
    () => k.store.board.page(iso.task.id, undefined, 20).find((e) => marker(e)?.scope === 'task'),
    'isolated lead checkpoint event',
  );
  const info = await k.rpc.call('checkpoint/get', { taskId: iso.task.id, turnSeq: turnEv.seq });
  assert.equal(info.before, true);
  assert.equal(info.after, true);
  assert.equal(info.rollbackImpact?.restoreIntegration, true);
  assert.equal(info.rollbackImpact?.leadUsesProjectDir, false);
  assert.equal(info.rollbackImpact?.restoreBlockedReason, null);

  await k.rpc.call('checkpoint/rollback', {
    taskId: iso.task.id,
    turnSeq: turnEv.seq,
    mode: 'restore_files',
    confirmed: true,
    expectedStateToken: info.stateToken,
  });
  assert.equal(fs.readFileSync(path.join(wt.path, 'tracked.txt'), 'utf8'), 'v0\n');
  assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'v0\n');

  // 2. Ordinary non-isolated task: lead runs in repo directly, no integration worktree created at start, leadUsesProjectDir=true
  const normal = await k.rpc.call('task/create', {
    title: '普通任务不回归',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
  });
  assert.equal(normal.task.isolatedWorktree, false);
  assert.equal(leadUsesIntegrationWorktree(k.store, normal.task.id), false);
  assert.equal(k.store.runtime.worktree(normal.task.id, null), null);

  const normalTurn = await sendLead(k, adapters['claude-code'], normal.task.id, 'norm-1', '普通任务消息', 'normal lead turn');
  const normalOpen = adapters['claude-code'].opened.find((o) => o.handle.sessionId === normalTurn.handle.sessionId)!;
  assert.equal(normalOpen.opts.cwd, repo);
  assert.doesNotMatch(normalOpen.opts.systemAppend ?? '', /独立 Git 工作树/);
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'main-edited\n');
  adapters['claude-code'].finish(normalTurn.handle);

  const normalEv = await until(
    () => k.store.board.page(normal.task.id, undefined, 20).find((e) => marker(e)?.scope === 'task'),
    'normal lead checkpoint event',
  );
  const normalInfo = await k.rpc.call('checkpoint/get', { taskId: normal.task.id, turnSeq: normalEv.seq });
  assert.equal(normalInfo.rollbackImpact?.leadUsesProjectDir, true);
  assert.equal(normalInfo.rollbackImpact?.restoreIntegration, false);
  // Rolling back an ordinary task never touches the user's main directory files
  await k.rpc.call('checkpoint/rollback', {
    taskId: normal.task.id,
    turnSeq: normalEv.seq,
    mode: 'restore_files',
    confirmed: true,
    expectedStateToken: normalInfo.stateToken,
  });
  assert.equal(fs.readFileSync(path.join(repo, 'tracked.txt'), 'utf8'), 'main-edited\n');
});

test('approval policy grants writableRoot to isolated worktree rather than main projectDir', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t);
  const adapters = makeFakeAdapters(false);
  const k = await createKernel({
    dataDir: root,
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    sweepOrphans: false,
    adapters,
    worktree: { cloneDepDirs: [] },
  });
  t.after(() => k.close());

  const iso = await k.rpc.call('task/create', {
    title: '审批根路径检查',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const wt = leadIntegrationWorktree(k.store, iso.task.id)!;
  const sent = await sendLead(k, adapters['claude-code'], iso.task.id, 'apr-1', '测试编辑审批', 'lead turn');
  const sessionId = sent.handle.sessionId;

  // Editing inside the isolated worktree is auto-approved under auto_edit
  const responses: Array<{ reqId: string; decision: string }> = [];
  const origRespond = adapters['claude-code'].respondApproval.bind(adapters['claude-code']);
  adapters['claude-code'].respondApproval = async (handle, reqId, dec) => {
    responses.push({ reqId, decision: dec.decision });
    return origRespond(handle, reqId, dec);
  };

  k.orchestrator.approvals.handleRequest(iso.task.id as TaskId, iso.task.leadSeatId, {
    type: 'approval_request',
    sessionId,
    turnId: null,
    backend: 'claude-code',
    nativeRequestId: 'req-in-wt',
    toolCallId: null,
    title: 'Edit app.ts',
    command: null,
    paths: [path.join(wt.path, 'app.ts')],
    rawInput: { kind: 'file_edit', input: { file_path: path.join(wt.path, 'app.ts') } },
    options: [],
    at: Date.now(),
  });
  await until(() => responses.find((r) => r.reqId === 'req-in-wt'), 'in-worktree edit auto-approved');
  assert.equal(responses.find((r) => r.reqId === 'req-in-wt')?.decision, 'allow');

  // Editing the main project directory is OUTSIDE writableRoot and requires manual approval (stays pending)
  k.orchestrator.approvals.handleRequest(iso.task.id as TaskId, iso.task.leadSeatId, {
    type: 'approval_request',
    sessionId,
    turnId: null,
    backend: 'claude-code',
    nativeRequestId: 'req-in-main',
    toolCallId: null,
    title: 'Edit main app.ts',
    command: null,
    paths: [path.join(repo, 'app.ts')],
    rawInput: { kind: 'file_edit', input: { file_path: path.join(repo, 'app.ts') } },
    options: [],
    at: Date.now(),
  });
  const pending = k.store.workflow.pendingApprovals(iso.task.id);
  assert.equal(
    pending.some((a) => a.nativeRequestId === 'req-in-main'),
    true,
  );
  adapters['claude-code'].finish(sent.handle);
});

test('archiving and unarchiving a clean isolated task rebuilds its worktree, re-runs environment init, and never falls back to projectDir when missing', async (t) => {
  const { root, repo, wtRoot } = await makeGitRepo(t, {
    '.gitignore': '.env.local\n.init-done\n',
    'app.ts': 'export const v = 0;\n',
  });
  fs.writeFileSync(path.join(repo, '.env.local'), 'SECRET=unarchive-ok\n');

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

  await k.rpc.call('projectEnv/set', {
    projectDir: repo,
    initCommand: 'echo rebuilt > .init-done',
    files: ['.env.local'],
  });

  // Create clean isolated task (no edits), archive -> cleanup removes the clean worktree
  const created = await k.rpc.call('task/create', {
    title: '归档恢复隔离任务',
    projectDir: repo,
    lead: LEAD_MODEL,
    permission: 'auto_edit',
    isolatedWorktree: true,
  });
  const taskId = created.task.id;
  const origWt = leadIntegrationWorktree(k.store, taskId)!;
  assert.ok(origWt && fs.existsSync(origWt.path));

  await k.rpc.call('task/archive', { taskId });
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'archived');
  assert.equal(k.store.runtime.worktree(taskId, null), null);
  assert.equal(fs.existsSync(origWt.path), false);

  // If main switched away from targetBranch, unarchive fails cleanly and leaves task archived
  await gitOrThrow(repo, ['checkout', '-b', 'other-branch']);
  await assert.rejects(k.rpc.call('task/unarchive', { taskId }), /目标分支/);
  assert.equal(k.store.tasks.getTask(taskId)?.status, 'archived');
  assert.equal(k.store.runtime.worktree(taskId, null), null);

  // Switch back to main -> unarchive rebuilds the isolated worktree and re-runs project environment init
  await gitOrThrow(repo, ['checkout', 'main']);
  const restored = await k.rpc.call('task/unarchive', { taskId });
  assert.equal(restored.status, 'active');
  assert.equal(restored.isolatedWorktree, true);
  const rebuiltWt = leadIntegrationWorktree(k.store, taskId)!;
  assert.ok(rebuiltWt && fs.existsSync(rebuiltWt.path));
  assert.equal(restored.integrationBranch, rebuiltWt.branch);

  // Lead turn waits for environment init and opens in rebuilt isolated worktree (never repo)
  const sent = await sendLead(k, adapters['claude-code'], taskId, 'unarch-1', '恢复后继续工作', 'lead after unarchive');
  const opened = adapters['claude-code'].opened.find((o) => o.handle.sessionId === sent.handle.sessionId)!;
  assert.equal(opened.opts.cwd, rebuiltWt.path);
  assert.equal(fs.readFileSync(path.join(rebuiltWt.path, '.env.local'), 'utf8'), 'SECRET=unarchive-ok\n');
  assert.equal(fs.readFileSync(path.join(rebuiltWt.path, '.init-done'), 'utf8').trim(), 'rebuilt');
  adapters['claude-code'].finish(sent.handle);

  // Terminal opens in rebuilt isolated worktree
  const term = k.orchestrator.openTerminal({ taskId });
  assert.equal(term.cwd, rebuiltWt.path);
  await k.orchestrator.terminals.close(term.id);

  // If an active isolated task's worktree is externally missing, terminal & session & approvals NEVER fall back to projectDir
  fs.rmSync(rebuiltWt.path, { recursive: true, force: true });
  assert.throws(() => k.orchestrator.openTerminal({ taskId }), /独立工作树已不可用/);
  k.store.runtime.updateWorktree(rebuiltWt.path, { state: 'removed' });
  await assert.rejects(k.orchestrator.ensureSessionHandle(k.store.tasks.getSeat(taskId, created.task.leadSeatId)!), /独立工作树已不可用/);
  // Approval policy with missing isolated worktree must NOT treat main projectDir as writableRoot
  k.orchestrator.approvals.handleRequest(taskId, created.task.leadSeatId, {
    type: 'approval_request',
    sessionId: sent.handle.sessionId,
    turnId: null,
    backend: 'claude-code',
    nativeRequestId: 'req-missing-wt-main',
    toolCallId: null,
    title: 'Edit main app.ts',
    command: null,
    paths: [path.join(repo, 'app.ts')],
    rawInput: { kind: 'file_edit', input: { file_path: path.join(repo, 'app.ts') } },
    options: [],
    at: Date.now(),
  });
  assert.equal(
    k.store.workflow.pendingApprovals(taskId).some((a) => a.nativeRequestId === 'req-missing-wt-main'),
    true,
  );
});
