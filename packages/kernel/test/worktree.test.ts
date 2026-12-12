import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AbsPath, Seat, SeatId, TaskId } from '@swarmide/shared';
import { childEnv } from '../src/util/bins';
import { emptyCharter, Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { summarizeSeatWorktree } from '../src/orchestrator/context';
import { isVerifiedProjectScript, systemProjectScriptEnv } from '../src/orchestrator/checks/project-scripts';
import { parseShellLine } from '../src/orchestrator/shell-safety';
import { gitEnv, gitExec, gitOrThrow } from '../src/worktree/git';
import { WorktreeManager } from '../src/worktree/manager';
import { getGitWorkspaceStatus, revertWorkspaceFile } from '../src/worktree/workspace';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function initTempRepo(dir: string): Promise<string> {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
  };
  const git = (args: string[]) => gitOrThrow(dir, args, 30_000, { env });

  await git(['init', '-b', 'main']);
  await git(['config', 'user.name', 'Test User']);
  await git(['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'line1\nline2\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n', 'utf8');
  await git(['add', '-A']);
  await git(['commit', '-m', 'initial commit']);
  return (await git(['rev-parse', 'HEAD'])).trim();
}

function makeSeat(taskId: TaskId, id: SeatId, handle: string, role: 'lead' | 'member', access: 'read' | 'write'): Seat {
  return {
    id,
    taskId,
    handle,
    role,
    roleCategory: role === 'lead' ? 'lead' : access === 'write' ? 'impl' : 'review',
    charter: emptyCharter(),
    model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
    permission: 'ask',
    access,
    lifecycle: 'active',
    runtime: 'idle',
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: Date.now(),
    dismissedAt: null,
  };
}

function insertWorktreeTask(store: Store, taskId: TaskId, leadId: SeatId, projectDir: string, title: string, time: number, seats: Seat[]) {
  store.tx(() => {
    store.tasks.insertTask({
      id: taskId,
      title,
      projectId: null,
      projectDir,
      status: 'active',
      leadSeatId: leadId,
      createdAt: time,
      updatedAt: time,
    });
    store.tasks.insertSeat(makeSeat(taskId, leadId, '主控', 'lead', 'write'));
    for (const seat of seats) store.tasks.insertSeat(seat);
  });
}

test('real git repo: external worktrees, kernel auto-commit, conflict routed to author, stale HEAD re-integration, safe cleanup', async (t) => {
  const baseTmp = makeTempDir(t, 'swarmide-wt-test-');
  const repoDir = path.join(baseTmp, 'repo');
  const wtRoot = path.join(baseTmp, 'external-worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  const store = new Store(':memory:');
  t.after(() => store.close());
  const baseSha = await initTempRepo(repoDir);
  // Add an untracked/dirty file in main workspace to verify it is recorded & never overwritten
  fs.writeFileSync(path.join(repoDir, 'user-notes.txt'), 'keep my local notes\n', 'utf8');

  const wtMgr = new WorktreeManager(store, { worktreeRoot: wtRoot });
  const taskId = 'tsk_git1' as TaskId;
  const leadId = 'seat_lead' as SeatId;
  const seatA = makeSeat(taskId, 'seat_a' as SeatId, '作者A', 'member', 'write');
  const seatB = makeSeat(taskId, 'seat_b' as SeatId, '作者B', 'member', 'write');

  insertWorktreeTask(store, taskId, leadId, repoDir, 'Git 联调测试', 1000, [seatA, seatB]);

  // 1. Create external worktrees for seatA & seatB
  const wtA = await wtMgr.createSeatWorktree(taskId, seatA);
  const wtB = await wtMgr.createSeatWorktree(taskId, seatB);
  assert.ok(wtA && wtB);
  assert.ok(wtA.path.startsWith(wtRoot), 'worktree must live outside the repo under worktreeRoot');
  assert.equal(store.tasks.taskExt(taskId).mainDirtyAtStart, true);
  assert.equal(store.tasks.getTask(taskId)!.baseSha, baseSha);

  // 2. Seat A edits `shared.txt` + adds `feature-a.txt` -> kernel auto-commits with Co-authored-by
  fs.writeFileSync(path.join(wtA.path, 'shared.txt'), 'line1-from-A\nline2\n', 'utf8');
  fs.writeFileSync(path.join(wtA.path, 'feature-a.txt'), 'hello from A\n', 'utf8');
  const commitA = await wtMgr.commitSeatWork(taskId, seatA, '实现功能 A');
  assert.ok(commitA && commitA.committed);
  const logA = await gitOrThrow(wtA.path, ['log', '-1', '--pretty=%B']);
  assert.match(logA, /Co-authored-by: 作者A \(gpt-6\.2-astra\)/);

  // Integrate Seat A cleanly into `_integration`
  const intA = await wtMgr.integrateSeatBranch(taskId, seatA.id);
  assert.equal(intA.status, 'merged');

  // 3. Seat B makes a conflicting edit to `shared.txt` -> kernel commits -> integrateSeatBranch detects conflict
  fs.writeFileSync(path.join(wtB.path, 'shared.txt'), 'line1-from-B\nline2\n', 'utf8');
  await wtMgr.commitSeatWork(taskId, seatB, '修改 shared.txt');
  const intB = await wtMgr.integrateSeatBranch(taskId, seatB.id);
  assert.equal(intB.status, 'conflict');
  assert.ok(intB.conflictFiles.includes('shared.txt'));

  // Conflict markers MUST be routed to Seat B's worktree; `_integration` & main repo stay clean!
  const seatBContent = fs.readFileSync(path.join(wtB.path, 'shared.txt'), 'utf8');
  assert.match(seatBContent, /<<<<<<<|=======|>>>>>>>/);
  const integrationWt = store.runtime.worktree(taskId, null)!;
  const intStatus = (await gitOrThrow(integrationWt.path, ['status', '--porcelain'])).trim();
  assert.equal(intStatus, '', 'integration worktree must remain clean after conflict abort');
  assert.equal(fs.readFileSync(path.join(repoDir, 'user-notes.txt'), 'utf8'), 'keep my local notes\n');

  // Unmerged Seat B cannot be removed without discardUnmergedWork: true
  await assert.rejects(() => wtMgr.removeSeatWorktree(taskId, seatB.id, { discardUnmergedWork: false }), /未合入/);
  await wtMgr.removeSeatWorktree(taskId, seatB.id, { discardUnmergedWork: true });
  assert.equal(fs.existsSync(wtB.path), false);

  // 4. merge/preview -> advance target HEAD on main -> merge/apply MUST return `stale` and re-integrate!
  const preview1 = await wtMgr.mergePreview(taskId);
  assert.equal(preview1.targetBranch, 'main');
  assert.equal(preview1.targetHead, baseSha);

  // User makes a separate commit on `main` (non-conflicting file)
  fs.writeFileSync(path.join(repoDir, 'user-commit.txt'), 'user moved HEAD\n', 'utf8');
  await gitOrThrow(repoDir, ['add', 'user-commit.txt']);
  await gitOrThrow(repoDir, ['commit', '-m', 'user advances main']);
  const newMainHead = (await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim();
  assert.notEqual(newMainHead, baseSha);

  const staleApply = await wtMgr.mergeApply(taskId, preview1.targetHead, preview1.candidateSha);
  assert.equal(staleApply.status, 'stale');
  assert.equal(staleApply.mergedSha, null);

  // 5. Unstaged local edit to overlapping file `shared.txt` in main repo MUST return `conflict` without overwriting it!
  const preview2 = await wtMgr.mergePreview(taskId);
  assert.equal(preview2.targetHead, newMainHead);
  fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'user uncommitted edit\n', 'utf8');
  const dirtyConflict = await wtMgr.mergeApply(taskId, preview2.targetHead, preview2.candidateSha);
  assert.equal(dirtyConflict.status, 'conflict');
  assert.ok(dirtyConflict.conflictFiles?.includes('shared.txt'));
  assert.equal(
    fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'),
    'user uncommitted edit\n',
    'user uncommitted edit must NEVER be overwritten',
  );

  // Revert user's overlapping edit -> now merge/apply succeeds cleanly while preserving unrelated untracked notes!
  await gitOrThrow(repoDir, ['checkout', '--', 'shared.txt']);
  const mergedApply = await wtMgr.mergeApply(taskId, preview2.targetHead, preview2.candidateSha);
  assert.equal(mergedApply.status, 'merged');
  assert.ok(mergedApply.mergedSha);

  // Main repo has both user's untracked notes, user's commit, AND Seat A's feature!
  assert.equal(fs.readFileSync(path.join(repoDir, 'user-notes.txt'), 'utf8'), 'keep my local notes\n');
  assert.equal(fs.readFileSync(path.join(repoDir, 'feature-a.txt'), 'utf8'), 'hello from A\n');
  assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), 'line1-from-A\nline2\n');
});

test('non-git directory degrades to single write seat lock', async (t) => {
  const nonGitDir = makeTempDir(t, 'swarmide-nongit-');
  const store = new Store(':memory:');
  t.after(() => store.close());
  const wtMgr = new WorktreeManager(store);
  const taskId = 'tsk_ng' as TaskId;
  const leadId = 'seat_l' as SeatId;
  const w1 = makeSeat(taskId, 'seat_w1' as SeatId, '写岗1', 'member', 'write');
  const w2 = makeSeat(taskId, 'seat_w2' as SeatId, '写岗2', 'member', 'write');

  insertWorktreeTask(store, taskId, leadId, nonGitDir, '非 Git 目录', 1000, [w1]);

  // First write seat allowed (no worktree created)
  const r1 = await wtMgr.createSeatWorktree(taskId, w1);
  assert.equal(r1, null);
  assert.equal(store.tasks.taskExt(taskId).nonGit, true);

  // Second write seat rejected by single-write-seat lock
  store.tasks.insertSeat(w2);
  await assert.rejects(() => wtMgr.createSeatWorktree(taskId, w2), /单写岗锁/);
});

test('detectForeignCommit: warns once when an agent commits on its own; kernel commits and clean worktrees stay silent', async (t) => {
  const baseTmp = makeTempDir(t, 'swarmide-wt-foreign-');
  const repoDir = path.join(baseTmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = new Store(':memory:');
  t.after(() => store.close());
  await initTempRepo(repoDir);
  const wtMgr = new WorktreeManager(store, { worktreeRoot: path.join(baseTmp, 'wts') });
  const taskId = 'tsk_foreign' as TaskId;
  const leadId = 'seat_lead' as SeatId;
  const seat = makeSeat(taskId, 'seat_f' as SeatId, '作者F', 'member', 'write');
  insertWorktreeTask(store, taskId, leadId, repoDir, 't', 1, [seat]);
  const wt = await wtMgr.createSeatWorktree(taskId, seat);
  assert.ok(wt);
  assert.equal(await wtMgr.detectForeignCommit(taskId, seat.id), null);

  // kernel commit moves HEAD but records it -> silent
  fs.writeFileSync(path.join(wt.path, 'a.txt'), 'a\n');
  await wtMgr.commitSeatWork(taskId, seat, '内核提交');
  assert.equal(await wtMgr.detectForeignCommit(taskId, seat.id), null);

  // agent commit behind the kernel's back -> reported once with both SHAs
  const before = (await gitOrThrow(wt.path, ['rev-parse', 'HEAD'])).trim();
  fs.writeFileSync(path.join(wt.path, 'b.txt'), 'b\n');
  await gitOrThrow(wt.path, ['add', '-A']);
  await gitOrThrow(wt.path, ['-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-m', 'agent']);
  const after = (await gitOrThrow(wt.path, ['rev-parse', 'HEAD'])).trim();
  assert.deepEqual(await wtMgr.detectForeignCommit(taskId, seat.id), { from: before, to: after });
  assert.equal(await wtMgr.detectForeignCommit(taskId, seat.id), null, 'warns once');
});

test('gitExec passes an explicit environment through to git', async (t) => {
  const dir = makeTempDir(t, 'swarmide-wt-explicit-env-');
  // A Git shim observes the environment before real Git can interpret it.
  fs.writeFileSync(
    path.join(dir, 'git'),
    [
      '#!/bin/sh',
      'printf "%s\\n" "$PATH" "$LC_ALL" "$GIT_TERMINAL_PROMPT" "$GIT_CONFIG_COUNT" "${SWARMIDE_TEST_INHERITED-unset}"',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  const env = { PATH: dir, LC_ALL: 'POSIX', GIT_TERMINAL_PROMPT: '1', GIT_CONFIG_COUNT: '7' };
  const oldValue = process.env.SWARMIDE_TEST_INHERITED;
  try {
    process.env.SWARMIDE_TEST_INHERITED = 'host-only';
    const result = await gitExec(dir, ['version'], 30_000, { env });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, [dir, 'POSIX', '1', '7', 'unset', ''].join('\n'));
  } finally {
    if (oldValue === undefined) delete process.env.SWARMIDE_TEST_INHERITED;
    else process.env.SWARMIDE_TEST_INHERITED = oldValue;
  }
});

test('broken inherited Git overrides do not affect worktrees or remove unrelated environment values', async (t) => {
  const baseTmp = makeTempDir(t, 'swarmide-wt-gitenv-');
  const repoDir = path.join(baseTmp, 'repo');
  const wtRoot = path.join(baseTmp, 'wts');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  const repoOverrides = {
    GIT_DIR: path.join(baseTmp, 'missing-git-dir'),
    GIT_WORK_TREE: path.join(baseTmp, 'missing-work-tree'),
    GIT_COMMON_DIR: path.join(baseTmp, 'missing-common-dir'),
    GIT_INDEX_FILE: path.join(baseTmp, 'missing-index'),
    GIT_OBJECT_DIRECTORY: path.join(baseTmp, 'missing-objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(baseTmp, 'missing-alternates'),
  };
  const gitConfig = {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.https://example.invalid/.helper',
    GIT_CONFIG_VALUE_0: undefined,
    GIT_CONFIG_VALUE_1: 'fixture-value',
    GIT_CONFIG_PARAMETERS: "'invalid",
  };
  const unrelated = {
    GIT_NAMESPACE: 'worktree-regression',
    GIT_PREFIX: 'fixture/',
    GIT_CONFIG_KEY_CUSTOM: 'retained',
    SWARMIDE_TEST_ENV_SENTINEL: 'retained',
  };
  const inherited = { ...repoOverrides, ...gitConfig, ...unrelated };
  const prev = Object.fromEntries(Object.keys(inherited).map((key) => [key, process.env[key]]));
  const store = new Store(':memory:');
  try {
    // A host can drop an empty config value while retaining its key and count.
    for (const [key, value] of Object.entries(inherited)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const baseSha = await initTempRepo(repoDir);

    const cleanedChild = childEnv(process.env);
    const cleanedGit = gitEnv(process.env);
    for (const key of Object.keys(gitConfig)) {
      assert.equal(Object.hasOwn(cleanedChild, key), false, key);
      assert.equal(Object.hasOwn(cleanedGit, key), false, key);
    }
    for (const key of Object.keys(repoOverrides)) {
      assert.equal(Object.hasOwn(cleanedGit, key), false, key);
    }
    for (const [key, value] of Object.entries(unrelated)) {
      assert.equal(cleanedChild[key], value, key);
      assert.equal(cleanedGit[key], value, key);
    }
    assert.equal((await gitOrThrow(repoDir, ['rev-parse', 'HEAD'])).trim(), baseSha);

    const wtMgr = new WorktreeManager(store, { worktreeRoot: wtRoot });
    const inspected = await wtMgr.inspectProject(repoDir);
    assert.equal(inspected.isGit, true);
    assert.equal(inspected.repoRoot, fs.realpathSync(repoDir));
    assert.equal(inspected.baseSha, baseSha);

    const taskId = 'tsk_gitenv' as TaskId;
    const leadId = 'seat_l' as SeatId;
    const w1 = makeSeat(taskId, 'seat_w1' as SeatId, '写岗1', 'member', 'write');
    const w2 = makeSeat(taskId, 'seat_w2' as SeatId, '写岗2', 'member', 'write');
    insertWorktreeTask(store, taskId, leadId, repoDir, 'gitenv', 1, [w1, w2]);
    const wt1 = await wtMgr.createSeatWorktree(taskId, w1);
    const wt2 = await wtMgr.createSeatWorktree(taskId, w2);
    assert.ok(wt1 && wt2, 'both write seats should get isolated worktrees despite broken outer GIT_CONFIG_*');
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    store.close();
  }
});

function initWorkspaceRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@swarmide.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SwarmIDE Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.ts'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('gitExec handles early-exiting child stdin EPIPE cleanly without crashing the kernel', async () => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-git-epipe-'));
  try {
    // Build a >350 KiB NUL-separated payload exceeding OS pipe buffer capacity so early child exit triggers EPIPE
    const bigPayload = Array.from({ length: 12_000 }, (_, i) => `nested/dir/path/file-${String(i).padStart(5, '0')}.txt`).join('\0') + '\0';
    assert.ok(Buffer.byteLength(bigPayload) > 300_000);
    const res = await gitExec(nonGitDir, ['update-index', '--add', '-z', '--stdin'], 30_000, { input: bigPayload });
    assert.notEqual(
      res.code,
      0,
      'git update-index in non-git dir must resolve with non-zero exit code instead of crashing with uncaught EPIPE',
    );
    assert.match(res.stderr, /not a git repository/i);
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test('async git helpers (summarizeSeatWorktree & systemProjectScriptEnv) work on real Git repos without sync blocking', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-async-git-'));
  try {
    const repoDir = path.join(base, 'repo') as AbsPath;
    initWorkspaceRepo(repoDir);
    fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }), 'utf8');
    execFileSync('git', ['add', 'package.json'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'add pkg'], { cwd: repoDir });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();

    const parsed = parseShellLine('npm test');
    assert.ok(parsed.ok);
    assert.equal(
      await isVerifiedProjectScript(parsed.segments[0]!, { cwd: repoDir, root: repoDir, baseSha }, systemProjectScriptEnv),
      true,
    );

    // Editing package.json invalidates pristine check asynchronously
    fs.writeFileSync(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ name: 'demo', scripts: { test: 'node --test', extra: 'echo 1' } }),
      'utf8',
    );
    assert.equal(
      await isVerifiedProjectScript(parsed.segments[0]!, { cwd: repoDir, root: repoDir, baseSha }, systemProjectScriptEnv),
      false,
    );

    // summarizeSeatWorktree async check
    const k = await createKernel({
      dbPath: ':memory:',
      worktreeRoot: path.join(base, 'wt') as AbsPath,
      startMcp: false,
      adapters: makeFakeAdapters(),
    });
    try {
      const snap = await k.orchestrator.createTask({
        title: '异步摘要测试',
        projectDir: repoDir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      });
      const [dev] = await hireSeats(k.orchestrator, snap.task.id, snap.task.leadSeatId, [
        { handle: '异步开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      ]);
      const wt = await k.worktrees.createSeatWorktree(snap.task.id, dev!);
      assert.ok(wt);
      const clean = await summarizeSeatWorktree(k.store, snap.task.id, dev!.id);
      assert.equal(clean?.dirty, false);
      fs.writeFileSync(path.join(wt.path, 'dirty.txt'), 'changed\n', 'utf8');
      const dirty = await summarizeSeatWorktree(k.store, snap.task.id, dev!.id);
      assert.equal(dirty?.dirty, true);
      assert.ok(dirty?.files.includes('dirty.txt'));
    } finally {
      await k.close();
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('git/status fingerprint & git/revert expectedFingerprint guard on real Git repo', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-git-fp-'));
  try {
    const repoDir = path.join(base, 'repo') as AbsPath;
    initWorkspaceRepo(repoDir);

    // Modify tracked file & create untracked file
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'new.ts'), 'export const n = 1;\n', 'utf8');

    const st1 = await getGitWorkspaceStatus(repoDir);
    const appFile1 = st1.files.find((f) => f.path === 'app.ts');
    const newFile1 = st1.files.find((f) => f.path === 'new.ts');
    assert.ok(appFile1?.fingerprint && appFile1.fingerprint.startsWith('fp_'));
    assert.ok(newFile1?.fingerprint && newFile1.fingerprint.startsWith('fp_'));

    // Edit both files after viewing git/status -> stale fingerprint MUST reject with conflict and NOT touch files
    fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 3;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'new.ts'), 'export const n = 2;\n', 'utf8');

    await assert.rejects(
      () => revertWorkspaceFile(repoDir, 'app.ts', appFile1.fingerprint),
      (err: { code?: string }) => err.code === 'conflict',
    );
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'app.ts'), 'utf8'),
      'export const v = 3;\n',
      'stale revert must not overwrite tracked file',
    );

    await assert.rejects(
      () => revertWorkspaceFile(repoDir, 'new.ts', newFile1.fingerprint),
      (err: { code?: string }) => err.code === 'conflict',
    );
    assert.equal(
      fs.readFileSync(path.join(repoDir, 'new.ts'), 'utf8'),
      'export const n = 2;\n',
      'stale revert must not delete untracked file',
    );

    // Refresh status and revert with matching fingerprint -> succeeds
    const st2 = await getGitWorkspaceStatus(repoDir);
    const appFile2 = st2.files.find((f) => f.path === 'app.ts')!;
    const newFile2 = st2.files.find((f) => f.path === 'new.ts')!;
    assert.notEqual(appFile2.fingerprint, appFile1.fingerprint);
    assert.notEqual(newFile2.fingerprint, newFile1.fingerprint);

    await revertWorkspaceFile(repoDir, 'app.ts', appFile2.fingerprint);
    assert.equal(fs.readFileSync(path.join(repoDir, 'app.ts'), 'utf8'), 'export const v = 1;\n');
    await revertWorkspaceFile(repoDir, 'new.ts', newFile2.fingerprint);
    assert.equal(fs.existsSync(path.join(repoDir, 'new.ts')), false);

    // Concurrent edit during the ls-files Git wait in revertWorkspaceFile MUST reject with conflict and keep new content
    const racePath = path.join(repoDir, 'race.txt');
    fs.writeFileSync(racePath, 'initial untracked\n', 'utf8');
    const stRace = await getGitWorkspaceStatus(repoDir);
    const raceFp = stRace.files.find((f) => f.path === 'race.txt')!.fingerprint!;
    let releaseLsFiles!: () => void;
    const lsFilesGate = new Promise<void>((r) => {
      releaseLsFiles = r;
    });
    let lsFilesStarted!: () => void;
    const lsFilesStartedP = new Promise<void>((r) => {
      lsFilesStarted = r;
    });
    const racePromise = revertWorkspaceFile(repoDir, 'race.txt', raceFp, async (cwd, args) => {
      if (args[0] === 'ls-files') {
        lsFilesStarted();
        await lsFilesGate;
      }
      return gitExec(cwd, args);
    });
    await lsFilesStartedP;
    fs.writeFileSync(racePath, 'concurrent user edit\n', 'utf8');
    releaseLsFiles();
    await assert.rejects(racePromise, (err: { code?: string }) => err.code === 'conflict');
    assert.equal(fs.readFileSync(racePath, 'utf8'), 'concurrent user edit\n', 'concurrent edit during ls-files must not be deleted');

    // Large file (> 2 MiB): same-size middle-byte edit with preserved mtime MUST be detected
    const largePath = path.join(repoDir, 'large.bin');
    const buf = Buffer.alloc(2_500_000, 0x41);
    fs.writeFileSync(largePath, buf);
    const origStat = fs.statSync(largePath);
    const stLarge = await getGitWorkspaceStatus(repoDir);
    const largeFp = stLarge.files.find((f) => f.path === 'large.bin')!.fingerprint!;

    // Flip 1 byte in the exact middle without changing size or mtime
    buf[1_250_000] = 0x5a;
    fs.writeFileSync(largePath, buf);
    fs.utimesSync(largePath, origStat.atime, origStat.mtime);
    await assert.rejects(
      () => revertWorkspaceFile(repoDir, 'large.bin', largeFp),
      (err: { code?: string }) => err.code === 'conflict',
    );
    assert.equal(fs.readFileSync(largePath)[1_250_000], 0x5a, 'middle-byte edit in >2MiB file must be detected & preserved');

    // Executable mode bit change on an already-dirty file MUST change fingerprint and reject stale revert
    const scriptPath = path.join(repoDir, 'run.sh');
    fs.writeFileSync(scriptPath, '#!/bin/sh\necho hi\n', { mode: 0o644 });
    const stExec1 = await getGitWorkspaceStatus(repoDir);
    const execFp1 = stExec1.files.find((f) => f.path === 'run.sh')!.fingerprint!;
    fs.chmodSync(scriptPath, 0o755);
    await assert.rejects(
      () => revertWorkspaceFile(repoDir, 'run.sh', execFp1),
      (err: { code?: string }) => err.code === 'conflict',
    );
    assert.equal(fs.existsSync(scriptPath), true, 'chmod +x drift must reject stale revert');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
