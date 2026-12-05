import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Seat, SeatId, TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { childEnv } from '../src/adapters/bins';
import { gitEnv, gitExec, gitOrThrow } from '../src/worktree/git';
import { WorktreeManager } from '../src/worktree/manager';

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
    charter: emptyCharter(),
    model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
    permission: 'ask',
    access,
    lifecycle: 'active',
    runtime: 'idle',
    checks: [],
    candidateId: null,
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: Date.now(),
    dismissedAt: null,
  };
}

test('real git repo: external worktrees, kernel auto-commit, conflict routed to author, stale HEAD re-integration, safe cleanup', async (t) => {
  const baseTmp = makeTempDir(t, 'swarmide-wt-test-');
  const repoDir = path.join(baseTmp, 'repo');
  const wtRoot = path.join(baseTmp, 'external-worktrees');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(wtRoot, { recursive: true });

  const store = new Store(':memory:');
  try {
    const baseSha = await initTempRepo(repoDir);
    // Add an untracked/dirty file in main workspace to verify it is recorded & never overwritten
    fs.writeFileSync(path.join(repoDir, 'user-notes.txt'), 'keep my local notes\n', 'utf8');

    const wtMgr = new WorktreeManager(store, { worktreeRoot: wtRoot });
    const taskId = 'tsk_git1' as TaskId;
    const leadId = 'seat_lead' as SeatId;
    const seatA = makeSeat(taskId, 'seat_a' as SeatId, '作者A', 'member', 'write');
    const seatB = makeSeat(taskId, 'seat_b' as SeatId, '作者B', 'member', 'write');

    store.tx(() => {
      store.insertTask({
        id: taskId,
        title: 'Git 联调测试',
        projectId: null,
        projectDir: repoDir,
        status: 'active',
        leadSeatId: leadId,
        createdAt: 1000,
        updatedAt: 1000,
      });
      store.insertSeat(makeSeat(taskId, leadId, '主控', 'lead', 'write'));
      store.insertSeat(seatA);
      store.insertSeat(seatB);
    });

    // 1. Create external worktrees for seatA & seatB
    const wtA = await wtMgr.createSeatWorktree(taskId, seatA);
    const wtB = await wtMgr.createSeatWorktree(taskId, seatB);
    assert.ok(wtA && wtB);
    assert.ok(wtA.path.startsWith(wtRoot), 'worktree must live outside the repo under worktreeRoot');
    assert.equal(store.taskExt(taskId).mainDirtyAtStart, true);
    assert.equal(store.getTask(taskId)!.baseSha, baseSha);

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
    const integrationWt = store.worktree(taskId, null)!;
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
    assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), 'user uncommitted edit\n', 'user uncommitted edit must NEVER be overwritten');

    // Revert user's overlapping edit -> now merge/apply succeeds cleanly while preserving unrelated untracked notes!
    await gitOrThrow(repoDir, ['checkout', '--', 'shared.txt']);
    const mergedApply = await wtMgr.mergeApply(taskId, preview2.targetHead, preview2.candidateSha);
    assert.equal(mergedApply.status, 'merged');
    assert.ok(mergedApply.mergedSha);

    // Main repo has both user's untracked notes, user's commit, AND Seat A's feature!
    assert.equal(fs.readFileSync(path.join(repoDir, 'user-notes.txt'), 'utf8'), 'keep my local notes\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'feature-a.txt'), 'utf8'), 'hello from A\n');
    assert.equal(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8'), 'line1-from-A\nline2\n');
  } finally {
    store.close();
  }
});

test('non-git directory degrades to single write seat lock', async (t) => {
  const nonGitDir = makeTempDir(t, 'swarmide-nongit-');
  const store = new Store(':memory:');
  try {
    const wtMgr = new WorktreeManager(store);
    const taskId = 'tsk_ng' as TaskId;
    const leadId = 'seat_l' as SeatId;
    const w1 = makeSeat(taskId, 'seat_w1' as SeatId, '写岗1', 'member', 'write');
    const w2 = makeSeat(taskId, 'seat_w2' as SeatId, '写岗2', 'member', 'write');

    store.tx(() => {
      store.insertTask({
        id: taskId,
        title: '非 Git 目录',
        projectId: null,
        projectDir: nonGitDir,
        status: 'active',
        leadSeatId: leadId,
        createdAt: 1000,
        updatedAt: 1000,
      });
      store.insertSeat(makeSeat(taskId, leadId, '主控', 'lead', 'write'));
      store.insertSeat(w1);
    });

    // First write seat allowed (no worktree created)
    const r1 = await wtMgr.createSeatWorktree(taskId, w1);
    assert.equal(r1, null);
    assert.equal(store.taskExt(taskId).nonGit, true);

    // Second write seat rejected by single-write-seat lock
    store.insertSeat(w2);
    await assert.rejects(() => wtMgr.createSeatWorktree(taskId, w2), /单写岗锁/);
  } finally {
    store.close();
  }
});

test('detectForeignCommit: warns once when an agent commits on its own; kernel commits and clean worktrees stay silent', async (t) => {
  const baseTmp = makeTempDir(t, 'swarmide-wt-foreign-');
  const repoDir = path.join(baseTmp, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const store = new Store(':memory:');
  try {
    await initTempRepo(repoDir);
    const wtMgr = new WorktreeManager(store, { worktreeRoot: path.join(baseTmp, 'wts') });
    const taskId = 'tsk_foreign' as TaskId;
    const leadId = 'seat_lead' as SeatId;
    const seat = makeSeat(taskId, 'seat_f' as SeatId, '作者F', 'member', 'write');
    store.tx(() => {
      store.insertTask({ id: taskId, title: 't', projectId: null, projectDir: repoDir, status: 'active', leadSeatId: leadId, createdAt: 1, updatedAt: 1 });
      store.insertSeat(makeSeat(taskId, leadId, '主控', 'lead', 'write'));
      store.insertSeat(seat);
    });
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
  } finally {
    store.close();
  }
});

test('gitExec passes an explicit environment through to git', async (t) => {
  const dir = makeTempDir(t, 'swarmide-wt-explicit-env-');
  // A Git shim observes the environment before real Git can interpret it.
  fs.writeFileSync(path.join(dir, 'git'), [
    '#!/bin/sh',
    'printf "%s\\n" "$PATH" "$LC_ALL" "$GIT_TERMINAL_PROMPT" "$GIT_CONFIG_COUNT" "${SWARMIDE_TEST_INHERITED-unset}"',
    '',
  ].join('\n'), { mode: 0o700 });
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
    store.tx(() => {
      store.insertTask({ id: taskId, title: 'gitenv', projectId: null, projectDir: repoDir, status: 'active', leadSeatId: leadId, createdAt: 1, updatedAt: 1 });
      store.insertSeat(makeSeat(taskId, leadId, '主控', 'lead', 'write'));
      store.insertSeat(w1);
      store.insertSeat(w2);
    });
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
