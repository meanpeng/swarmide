import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AbsPath, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { KernelError } from '../src/errors';
import { createKernel } from '../src/kernel';
import { parseRpcParams } from '../src/rpc/schemas';
import { gitEnv, gitExec, gitOrThrow } from '../src/worktree/git';
import { applyGitInit, previewGitInit, type GitInitRunner } from '../src/worktree/git-init';
import { makeFakeAdapters } from './helpers/flow';

function mkTempDir(t: TestContext, prefix = 'swarmide-git-init-'): AbsPath {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir as AbsPath;
}

function writeFile(root: string, rel: string, content: string | Buffer): void {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

async function trackedFiles(dir: string): Promise<string[]> {
  const out = await gitOrThrow(dir, ['ls-tree', '-r', '--name-only', 'HEAD']);
  return out
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)
    .sort();
}

async function treeModes(dir: string): Promise<Array<{ mode: string; path: string }>> {
  const out = await gitOrThrow(dir, ['ls-tree', '-r', 'HEAD']);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [meta, p] = line.split('\t');
      return { mode: meta!.split(' ')[0]!, path: p! };
    });
}

function makeRow(handle: string, access: 'read' | 'write' = 'write'): StaffingRow {
  return {
    handle,
    charter: { ...emptyCharter(), responsibility: handle },
    model: { backend: 'codex', modelId: 'm', effort: null },
    access,
    checks: [],
  };
}

test('normal directory: preview + apply creates git repo, .gitignore, initial commit; excludes credentials, artifacts, large files, nested repos; keeps .env.example', async (t) => {
  const dir = mkTempDir(t);
  writeFile(dir, 'README.md', '# hello\n');
  writeFile(dir, 'src/index.ts', 'export const x = 1;\n');
  writeFile(dir, '.env', 'SECRET_KEY=top-secret\n');
  writeFile(dir, '.env.local', 'LOCAL_SECRET=1\n');
  writeFile(dir, '.env.example', 'SECRET_KEY=\n');
  writeFile(dir, '.npmrc', '//registry.npmjs.org/:_authToken=secret\n');
  writeFile(dir, 'certs/server.pem', 'PRIVATE KEY\n');
  writeFile(dir, '.ssh/id_rsa', 'PRIVATE\n');
  writeFile(dir, 'node_modules/pkg/index.js', 'module.exports = 1;\n');
  writeFile(dir, '.venv/lib/mod.py', 'x = 1\n');
  writeFile(dir, '__pycache__/a.cpython-312.pyc', 'bin');
  writeFile(dir, 'dist/bundle.js', 'bundled\n');
  writeFile(dir, '.DS_Store', 'mac');
  writeFile(dir, 'assets/huge.bin', Buffer.alloc(2048, 0x41));
  writeFile(dir, 'assets/optin.bin', Buffer.alloc(2048, 0x42));

  // Nested git repo inside project directory.
  const nested = path.join(dir, 'subrepo');
  fs.mkdirSync(nested, { recursive: true });
  await gitOrThrow(nested, ['init', '--template=']);
  writeFile(nested, 'a.txt', 'nested\n');
  await gitOrThrow(nested, ['-c', 'user.name=T', '-c', 'user.email=t@t', 'add', '-A']);
  await gitOrThrow(nested, ['-c', 'user.name=T', '-c', 'user.email=t@t', '-c', 'commit.gpgSign=false', 'commit', '-m', 'nested']);

  const preview = await previewGitInit(dir, { largeFileThresholdBytes: 1024 });
  assert.equal(preview.state, 'not_git');
  assert.equal(preview.canEnable, true);
  assert.equal(preview.emptyInitialCommit, false);
  assert.equal(preview.scanTruncated, false);
  // README.md, src/index.ts, .env.example
  assert.equal(preview.includedFileCount, 3);
  assert.ok(preview.excludedCredentials.includes('.env'));
  assert.ok(preview.excludedCredentials.includes('.env.local'));
  assert.ok(preview.excludedCredentials.includes('.npmrc'));
  assert.ok(preview.excludedCredentials.includes('certs/server.pem'));
  assert.ok(preview.excludedCredentials.includes('.ssh/'));
  assert.ok(!preview.excludedCredentials.includes('.env.example'));
  assert.ok(preview.excludedArtifacts.includes('node_modules/'));
  assert.ok(preview.excludedArtifacts.includes('.venv/'));
  assert.ok(preview.excludedArtifacts.includes('__pycache__/'));
  assert.ok(preview.excludedArtifacts.includes('dist/'));
  assert.ok(preview.excludedArtifacts.includes('.DS_Store'));
  assert.deepEqual(preview.largeFiles.map((f) => f.path).sort(), ['assets/huge.bin', 'assets/optin.bin']);
  assert.deepEqual(preview.nestedRepos, [{ path: 'subrepo' }]);
  assert.ok(preview.suggestedGitignoreEntries.includes('node_modules/'));
  assert.ok(preview.suggestedGitignoreEntries.includes('subrepo/'));
  assert.ok(preview.suggestedGitignoreEntries.includes('.env'));
  assert.ok(preview.suggestedGitignoreEntries.includes('!.env.example'));
  // Read-only preview must not create .git or .gitignore.
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
  assert.equal(fs.existsSync(path.join(dir, '.gitignore')), false);

  // Apply with opt-in for assets/optin.bin, plus an attempted credential override (must still be excluded!).
  const applied = await applyGitInit(
    dir,
    { previewToken: preview.previewToken, includeLargeFiles: ['assets/optin.bin', '.env'] },
    { largeFileThresholdBytes: 1024 },
  );
  assert.equal(applied.emptyCommit, false);
  assert.equal(applied.gitignoreUpdated, true);
  assert.match(applied.commitSha, /^[0-9a-f]{40}$/);

  const files = await trackedFiles(dir);
  assert.deepEqual(files, ['.env.example', '.gitignore', 'README.md', 'assets/optin.bin', 'src/index.ts']);

  // Ensure no gitlink (160000) was committed for nested repo.
  const modes = await treeModes(dir);
  assert.equal(
    modes.some((m) => m.mode === '160000' || m.path === 'subrepo'),
    false,
  );

  // Working tree should be completely clean after initial commit.
  const status = await gitOrThrow(dir, ['status', '--porcelain']);
  assert.equal(status.trim(), '');

  // No remotes added.
  const remotes = await gitOrThrow(dir, ['remote']);
  assert.equal(remotes.trim(), '');
});

test('empty directory creates an empty initial commit', async (t) => {
  const dir = mkTempDir(t);
  const preview = await previewGitInit(dir);
  assert.equal(preview.state, 'not_git');
  assert.equal(preview.canEnable, true);
  assert.equal(preview.emptyInitialCommit, true);
  assert.equal(preview.includedFileCount, 0);

  const applied = await applyGitInit(dir, { previewToken: preview.previewToken });
  assert.equal(applied.emptyCommit, true);
  assert.match(applied.commitSha, /^[0-9a-f]{40}$/);
  assert.deepEqual(await trackedFiles(dir), []);
});

test('already git-inited unborn repo (no commits) can be completed and preserves existing .gitignore lines', async (t) => {
  const dir = mkTempDir(t);
  await gitOrThrow(dir, ['init', '--template=']);
  writeFile(dir, '.gitignore', '# custom header\n*.log\nnode_modules/\n');
  writeFile(dir, 'app.ts', 'console.log(1);\n');
  writeFile(dir, 'node_modules/x.js', 'x\n');
  writeFile(dir, 'dist/out.js', 'out\n');
  writeFile(dir, '.env', 'API_KEY=secret\n');
  // Pre-stage a credential file to verify applyGitInit clears it before committing!
  await gitOrThrow(dir, ['add', '-f', '.env']);

  const preview = await previewGitInit(dir);
  assert.equal(preview.state, 'unborn_repo');
  assert.equal(preview.canEnable, true);
  assert.equal(preview.hasExistingGitignore, true);
  // node_modules/ already in .gitignore so not suggested again; dist/ and .env are suggested.
  assert.ok(!preview.suggestedGitignoreEntries.includes('node_modules/'));
  assert.ok(preview.suggestedGitignoreEntries.includes('dist/'));
  assert.ok(preview.suggestedGitignoreEntries.includes('.env'));

  const applied = await applyGitInit(dir, { previewToken: preview.previewToken });
  assert.equal(applied.emptyCommit, false);
  assert.match(applied.commitSha, /^[0-9a-f]{40}$/);

  const gitignoreContent = fs.readFileSync(path.join(dir, '.gitignore'), 'utf8');
  assert.ok(gitignoreContent.startsWith('# custom header\n*.log\nnode_modules/\n'));
  assert.ok(gitignoreContent.includes('dist/\n'));
  assert.ok(gitignoreContent.includes('.env\n'));

  const files = await trackedFiles(dir);
  assert.deepEqual(files, ['.gitignore', 'app.ts']);
});

test('refuses home directory, filesystem root, system directory, parent repo, non-writable dir, and missing git', async (t) => {
  const fakeHome = mkTempDir(t, 'swarmide-fake-home-');

  // 1. Home directory
  const homeRes = await previewGitInit(fakeHome, { homeDir: fakeHome });
  assert.equal(homeRes.canEnable, false);
  assert.equal(homeRes.blockedCode, 'unsafe_dir');

  // 2. Filesystem root
  const rootRes = await previewGitInit('/' as AbsPath, { homeDir: fakeHome });
  assert.equal(rootRes.canEnable, false);
  assert.equal(rootRes.blockedCode, 'unsafe_dir');

  // 3. System directory
  const sysRes = await previewGitInit('/etc' as AbsPath, { homeDir: fakeHome });
  assert.equal(sysRes.canEnable, false);
  assert.equal(sysRes.blockedCode, 'unsafe_dir');

  // 4. Inside another git repository
  const parentRepo = mkTempDir(t, 'swarmide-parent-repo-');
  await gitOrThrow(parentRepo, ['init', '--template=']);
  const childDir = path.join(parentRepo, 'packages', 'sub') as AbsPath;
  fs.mkdirSync(childDir, { recursive: true });
  const insideRes = await previewGitInit(childDir);
  assert.equal(insideRes.canEnable, false);
  assert.equal(insideRes.blockedCode, 'inside_parent_repo');

  // 5. No write permission (skip only if running as root where chmod 0555 is still writable)
  if (process.getuid?.() !== 0) {
    const roDir = mkTempDir(t, 'swarmide-ro-');
    fs.chmodSync(roDir, 0o555);
    try {
      const roRes = await previewGitInit(roDir);
      assert.equal(roRes.canEnable, false);
      assert.equal(roRes.blockedCode, 'not_writable');
    } finally {
      fs.chmodSync(roDir, 0o755);
    }
  }

  // 6. Missing git binary
  const normalDir = mkTempDir(t, 'swarmide-no-git-');
  const missingGitRunner: GitInitRunner = async () => ({ code: 1, stdout: '', stderr: 'spawn git ENOENT', enoent: true });
  const noGitRes = await previewGitInit(normalDir, { gitRunner: missingGitRunner });
  assert.equal(noGitRes.canEnable, false);
  assert.equal(noGitRes.blockedCode, 'git_missing');
});

test('commits without configured git identity without mutating global or local config, and skips hooks & GPG', async (t) => {
  const dir = mkTempDir(t);
  const isolatedHome = mkTempDir(t, 'swarmide-empty-home-');
  writeFile(dir, 'hello.txt', 'world\n');

  // Set up an unborn repo with a failing pre-commit hook and gpgSign=true in local config.
  await gitOrThrow(dir, ['init', '--template=']);
  const hookMarker = path.join(dir, 'hook-ran.txt');
  const hookPath = path.join(dir, '.git', 'hooks', 'pre-commit');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, `#!/bin/sh\necho ran > "${hookMarker}"\nexit 1\n`, { mode: 0o755 });
  await gitOrThrow(dir, ['config', 'commit.gpgSign', 'true']);

  // Isolated env with no user.name / user.email configured anywhere.
  const noIdEnv = { ...gitEnv(), HOME: isolatedHome, GIT_CONFIG_NOSYSTEM: '1', XDG_CONFIG_HOME: isolatedHome };
  const isolatedGit: GitInitRunner = (cwd, args, timeoutMs) => gitExec(cwd, args, timeoutMs, { env: noIdEnv });

  const preview = await previewGitInit(dir, { gitRunner: isolatedGit });
  assert.equal(preview.canEnable, true);
  assert.equal(preview.usesFallbackIdentity, true);

  const applied = await applyGitInit(dir, { previewToken: preview.previewToken }, { gitRunner: isolatedGit });
  assert.match(applied.commitSha, /^[0-9a-f]{40}$/);

  // Hook must NOT have run.
  assert.equal(fs.existsSync(hookMarker), false);

  // Neither local nor global git config was mutated with user.name / user.email.
  const localName = await isolatedGit(dir, ['config', '--local', '--get', 'user.name']);
  const localEmail = await isolatedGit(dir, ['config', '--local', '--get', 'user.email']);
  assert.notEqual(localName.code, 0);
  assert.notEqual(localEmail.code, 0);
  assert.equal(fs.existsSync(path.join(isolatedHome, '.gitconfig')), false);
});

test('rollback on mid-flight failure restores not_git and unborn_repo cleanly without touching user files', async (t) => {
  // Case A: not_git with pre-existing .gitignore fails at commit -> removes .git and restores original .gitignore.
  const dirA = mkTempDir(t, 'swarmide-rb-a-');
  const origGitignore = '# keep me\n*.tmp\n';
  writeFile(dirA, '.gitignore', origGitignore);
  writeFile(dirA, 'main.txt', 'user content\n');
  writeFile(dirA, '.env', 'SECRET=1\n');

  const previewA = await previewGitInit(dirA);
  const failingCommitRunner: GitInitRunner = async (cwd, args, timeoutMs) => {
    if (args.includes('commit')) return { code: 1, stdout: '', stderr: 'simulated commit failure' };
    return gitExec(cwd, args, timeoutMs);
  };
  await assert.rejects(
    () => applyGitInit(dirA, { previewToken: previewA.previewToken }, { gitRunner: failingCommitRunner }),
    /创建初始提交失败/,
  );
  assert.equal(fs.existsSync(path.join(dirA, '.git')), false);
  assert.equal(fs.readFileSync(path.join(dirA, '.gitignore'), 'utf8'), origGitignore);
  assert.equal(fs.readFileSync(path.join(dirA, 'main.txt'), 'utf8'), 'user content\n');

  // Case B: unborn_repo (pre-existing .git) fails at commit -> MUST preserve .git and remove newly created .gitignore.
  const dirB = mkTempDir(t, 'swarmide-rb-b-');
  await gitOrThrow(dirB, ['init', '--template=']);
  writeFile(dirB, 'data.txt', 'precious\n');
  writeFile(dirB, '.env', 'SECRET=2\n');
  const previewB = await previewGitInit(dirB);
  await assert.rejects(
    () => applyGitInit(dirB, { previewToken: previewB.previewToken }, { gitRunner: failingCommitRunner }),
    /创建初始提交失败/,
  );
  assert.equal(fs.existsSync(path.join(dirB, '.git')), true);
  assert.equal(fs.existsSync(path.join(dirB, '.gitignore')), false);
  assert.equal(fs.readFileSync(path.join(dirB, 'data.txt'), 'utf8'), 'precious\n');
});

test('detects directory changes between preview and apply and refuses execution when scan is truncated', async (t) => {
  const dir = mkTempDir(t);
  writeFile(dir, 'a.txt', 'v1\n');
  writeFile(dir, 'b.txt', 'v1\n');
  writeFile(dir, 'c.txt', 'v1\n');
  writeFile(dir, '.env', 'UNSEEN_SECRET=1\n');

  // Scan limit hit -> preview reports scanTruncated and blocks enabling; apply also rejects without creating .git.
  const truncated = await previewGitInit(dir, { maxEntries: 2 });
  assert.equal(truncated.scanTruncated, true);
  assert.equal(truncated.canEnable, false);
  assert.equal(truncated.blockedCode, 'scan_truncated');
  assert.ok(truncated.scanTruncatedReason?.includes('上限'));
  assert.ok(truncated.blockedReason?.includes('上限'));

  await assert.rejects(
    () => applyGitInit(dir, { previewToken: 'gitinit_any' }, { maxEntries: 2 }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /扫描|上限/.test(err.message),
  );
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);

  // Directory change after preview -> apply rejects with conflict.
  const preview = await previewGitInit(dir);
  assert.equal(preview.canEnable, true);
  writeFile(dir, 'surprise.txt', 'added after preview\n');
  await assert.rejects(
    () => applyGitInit(dir, { previewToken: preview.previewToken }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /发生变化/.test(err.message),
  );
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
});

test('applyGitInit holds project mutex and task lock to block concurrent messages, turn launches, duplicate apply, and task creation', async (t) => {
  const dir = mkTempDir(t, 'swarmide-toctou-');
  const wtRoot = mkTempDir(t, 'swarmide-toctou-wt-');
  writeFile(dir, 'README.md', '# concurrent guard\n');

  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(() => k.close());

  const created = await k.orchestrator.createTask({
    title: 'Concurrent Guard Task',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const preview = await k.rpc.call('git/initPreview', { projectDir: dir });
  assert.equal(preview.canEnable, true);

  let enteredAdd!: () => void;
  const reachedAdd = new Promise<void>((r) => {
    enteredAdd = r;
  });
  let releaseAdd!: () => void;
  const holdAdd = new Promise<void>((r) => {
    releaseAdd = r;
  });

  const pausedRunner: GitInitRunner = async (cwd, args, timeoutMs) => {
    if (args.includes('add')) {
      enteredAdd();
      await holdAdd;
    }
    return gitExec(cwd, args, timeoutMs);
  };

  const applyPromise = k.orchestrator.applyGitInit({ projectDir: dir, previewToken: preview.previewToken }, { gitRunner: pausedRunner });
  await reachedAdd;

  // 1. Sending a message to the task in the same directory is blocked while applyGitInit is running.
  assert.throws(
    () =>
      k.orchestrator.sendMessage({
        taskId: created.task.id,
        text: 'write something now',
        mentions: [],
        focusSeatId: null,
        clientMessageId: 'msg-during-git-init',
      }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict',
  );

  // 2. Creating a new task in the same directory is blocked while applyGitInit is running.
  await assert.rejects(
    () =>
      k.orchestrator.createTask({
        title: 'Blocked New Task',
        projectDir: dir,
        lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
        permission: 'auto_edit',
      }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /正在启用 Git/.test(err.message),
  );

  // 3. Duplicate applyGitInit and previewGitInit observe the lock.
  await assert.rejects(
    () => k.orchestrator.applyGitInit({ projectDir: dir, previewToken: preview.previewToken }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict',
  );
  const busyPreview = await k.orchestrator.previewGitInit(dir);
  assert.equal(busyPreview.canEnable, false);
  assert.equal(busyPreview.blockedCode, 'active_writer');

  // 4. Even if a pending delivery exists in DB, drainQueue must not launch a turn while locked.
  const ev = k.store.board.appendEvent({
    taskId: created.task.id,
    kind: 'user_message',
    from: { kind: 'user' },
    body: 'queued during init',
    createdAt: Date.now(),
  });
  k.store.board.insertDelivery(created.task.id, ev.seq, created.task.leadSeatId, 'lead');
  k.orchestrator.drainQueue();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(k.store.tasks.getSeat(created.task.id, created.task.leadSeatId)?.runtime, 'idle');

  // Release the gate -> apply completes and releases locks cleanly.
  releaseAdd();
  const applied = await applyPromise;
  assert.match(applied.commitSha, /^[0-9a-f]{40}$/);
  assert.equal(k.store.tasks.taskExt(created.task.id).nonGit, false);
});

test('blocks task/unarchive during applyGitInit and blocks applyGitInit while createTask is in-flight', async (t) => {
  const dir = mkTempDir(t, 'swarmide-unarchive-race-');
  const wtRoot = mkTempDir(t, 'swarmide-unarchive-wt-');
  writeFile(dir, 'README.md', '# race test\n');

  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
  t.after(() => k.close());

  const taskA = await k.orchestrator.createTask({
    title: 'Active Task A',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const taskB = await k.orchestrator.createTask({
    title: 'Archived Task B',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  await k.orchestrator.archiveTask(taskB.task.id);

  const preview = await k.rpc.call('git/initPreview', { projectDir: dir });
  assert.equal(preview.canEnable, true);

  // Case 1: unarchiveTask(B) while applyGitInit is paused mid-flight must be rejected.
  let enteredAdd!: () => void;
  const reachedAdd = new Promise<void>((r) => {
    enteredAdd = r;
  });
  let releaseAdd!: () => void;
  const holdAdd = new Promise<void>((r) => {
    releaseAdd = r;
  });
  const pausedRunner: GitInitRunner = async (cwd, args, timeoutMs) => {
    if (args.includes('add')) {
      enteredAdd();
      await holdAdd;
    }
    return gitExec(cwd, args, timeoutMs);
  };

  const applyPromise = k.orchestrator.applyGitInit({ projectDir: dir, previewToken: preview.previewToken }, { gitRunner: pausedRunner });
  await reachedAdd;

  assert.throws(
    () => k.orchestrator.unarchiveTask(taskB.task.id),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /正在启用 Git/.test(err.message),
  );
  assert.equal(k.store.tasks.getTask(taskB.task.id)?.status, 'archived');

  releaseAdd();
  await applyPromise;
  assert.equal(k.store.tasks.taskExt(taskA.task.id).nonGit, false);

  // Case 2: createTask started before applyGitInit (paused inside inspectProject) must block applyGitInit & previewGitInit.
  const dir2 = mkTempDir(t, 'swarmide-create-race-');
  writeFile(dir2, 'a.txt', 'hello\n');
  const preview2 = await k.rpc.call('git/initPreview', { projectDir: dir2 });
  assert.equal(preview2.canEnable, true);

  let enteredInspect!: () => void;
  const reachedInspect = new Promise<void>((r) => {
    enteredInspect = r;
  });
  let releaseInspect!: () => void;
  const holdInspect = new Promise<void>((r) => {
    releaseInspect = r;
  });
  const origInspect = k.orchestrator.worktrees.inspectProject.bind(k.orchestrator.worktrees);
  k.orchestrator.worktrees.inspectProject = async (p) => {
    if (p === dir2) {
      enteredInspect();
      await holdInspect;
    }
    return origInspect(p);
  };

  const createPromise = k.orchestrator.createTask({
    title: 'In-Flight Create',
    projectDir: dir2,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  await reachedInspect;

  const busyPreview = await k.orchestrator.previewGitInit(dir2);
  assert.equal(busyPreview.canEnable, false);
  assert.equal(busyPreview.blockedCode, 'active_writer');
  await assert.rejects(
    () => k.orchestrator.applyGitInit({ projectDir: dir2, previewToken: preview2.previewToken }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /创建中/.test(err.message),
  );

  releaseInspect();
  await createPromise;
  k.orchestrator.worktrees.inspectProject = origInspect;
});

test('existing .gitignore with negation rules (!src/) scans re-included large files, detects edits after preview, and never commits unapproved large files', async (t) => {
  const dir = mkTempDir(t, 'swarmide-negation-');
  writeFile(dir, '.gitignore', '*\n!src/\n!src/**\n!.gitignore\n');
  writeFile(dir, 'src/ok.ts', 'export const ok = 1;\n');
  writeFile(dir, 'src/data.bin', Buffer.alloc(2048, 0x33));
  writeFile(dir, 'ignored.txt', 'should stay ignored\n');

  const preview = await previewGitInit(dir, { largeFileThresholdBytes: 1024 });
  assert.equal(preview.canEnable, true);
  assert.deepEqual(
    preview.largeFiles.map((f) => f.path),
    ['src/data.bin'],
  );
  // .gitignore + src/ok.ts
  assert.equal(preview.includedFileCount, 2);

  // Modifying src/data.bin after preview MUST invalidate previewToken.
  writeFile(dir, 'src/data.bin', Buffer.alloc(2048, 0x44));
  await assert.rejects(
    () => applyGitInit(dir, { previewToken: preview.previewToken }, { largeFileThresholdBytes: 1024 }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /发生变化/.test(err.message),
  );
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);

  // Re-preview and apply without opting in src/data.bin -> src/data.bin must NOT enter the initial commit.
  const preview2 = await previewGitInit(dir, { largeFileThresholdBytes: 1024 });
  const applied = await applyGitInit(dir, { previewToken: preview2.previewToken }, { largeFileThresholdBytes: 1024 });
  assert.match(applied.commitSha, /^[0-9a-f]{40}$/);
  const files = await trackedFiles(dir);
  assert.deepEqual(files, ['.gitignore', 'src/ok.ts']);
});

test('refuses symlink .gitignore (both dangling and existing external target) without deleting symlink or writing outside project', async (t) => {
  const outsideDir = mkTempDir(t, 'swarmide-outside-');

  // Case A: dangling symlink .gitignore -> external non-existent file
  const dirA = mkTempDir(t, 'swarmide-sym-dangling-');
  const danglingTarget = path.join(outsideDir, 'should-not-be-created.txt');
  fs.symlinkSync(danglingTarget, path.join(dirA, '.gitignore'));
  writeFile(dirA, 'dist/bundle.js', 'x\n');
  writeFile(dirA, 'app.ts', 'export const a = 1;\n');

  const previewA = await previewGitInit(dirA);
  assert.equal(previewA.canEnable, false);
  assert.equal(previewA.blockedCode, 'unsafe_dir');
  assert.match(previewA.blockedReason ?? '', /符号链接/);

  await assert.rejects(
    () => applyGitInit(dirA, { previewToken: 'gitinit_fake' }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /符号链接/.test(err.message),
  );
  assert.equal(fs.lstatSync(path.join(dirA, '.gitignore')).isSymbolicLink(), true);
  assert.equal(fs.readlinkSync(path.join(dirA, '.gitignore')), danglingTarget);
  assert.equal(fs.existsSync(danglingTarget), false);
  assert.equal(fs.existsSync(path.join(dirA, '.git')), false);

  // Case B: symlink .gitignore -> existing external file
  const dirB = mkTempDir(t, 'swarmide-sym-existing-');
  const existingTarget = path.join(outsideDir, 'existing-gitignore.txt');
  fs.writeFileSync(existingTarget, '# external file\n');
  fs.symlinkSync(existingTarget, path.join(dirB, '.gitignore'));
  writeFile(dirB, 'dist/bundle.js', 'x\n');

  const previewB = await previewGitInit(dirB);
  assert.equal(previewB.canEnable, false);
  assert.equal(previewB.blockedCode, 'unsafe_dir');
  await assert.rejects(
    () => applyGitInit(dirB, { previewToken: 'gitinit_fake' }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && /符号链接/.test(err.message),
  );
  assert.equal(fs.lstatSync(path.join(dirB, '.gitignore')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(existingTarget, 'utf8'), '# external file\n');
});

test('rollback preserves externally replaced .gitignore (when none existed before) and reports incomplete rollback', async (t) => {
  const dir = mkTempDir(t, 'swarmide-rb-ext-replace-');
  writeFile(dir, 'app.ts', 'export const a = 1;\n');
  writeFile(dir, 'dist/bundle.js', 'x\n');

  const preview = await previewGitInit(dir);
  assert.equal(preview.canEnable, true);
  assert.equal(preview.hasExistingGitignore, false);

  const userSavedContent = '# user saved atomically\n*.secret\n';
  const pausedRunner: GitInitRunner = async (cwd, args, timeoutMs) => {
    if (args.includes('add')) {
      // Simulate user atomically replacing .gitignore (new inode) and adding an unseen file to trigger allowlist rollback.
      const tmpPath = path.join(dir, '.gitignore.tmp');
      fs.writeFileSync(tmpPath, userSavedContent, 'utf8');
      fs.renameSync(tmpPath, path.join(dir, '.gitignore'));
      writeFile(dir, 'unseen-concurrent.txt', 'hello\n');
    }
    return gitExec(cwd, args, timeoutMs);
  };

  await assert.rejects(
    () => applyGitInit(dir, { previewToken: preview.previewToken }, { gitRunner: pausedRunner }),
    (err: unknown) =>
      err instanceof KernelError &&
      err.code === 'conflict' &&
      err.message.includes('.gitignore 在执行期间被外部修改，已保留现状未回滚') &&
      !err.message.includes('恢复原状'),
  );
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), userSavedContent);
});

test('rollback preserves externally edited-in-place .gitignore (when one existed before) and reports incomplete rollback', async (t) => {
  const dir = mkTempDir(t, 'swarmide-rb-ext-inplace-');
  writeFile(dir, '.gitignore', '# original\n*.log\n');
  writeFile(dir, 'app.ts', 'export const a = 1;\n');
  writeFile(dir, 'dist/bundle.js', 'x\n');

  const preview = await previewGitInit(dir);
  assert.equal(preview.canEnable, true);
  assert.equal(preview.hasExistingGitignore, true);

  const userEditedContent = '# original\n*.log\ndist/\n# user edited in place\n*.local\n';
  const pausedRunner: GitInitRunner = async (cwd, args, timeoutMs) => {
    if (args.includes('add')) {
      // Simulate user editing .gitignore in-place (same inode, different bytes) + unseen file triggering allowlist rollback.
      fs.writeFileSync(path.join(dir, '.gitignore'), userEditedContent, 'utf8');
      writeFile(dir, 'unseen-concurrent.txt', 'hello\n');
    }
    return gitExec(cwd, args, timeoutMs);
  };

  await assert.rejects(
    () => applyGitInit(dir, { previewToken: preview.previewToken }, { gitRunner: pausedRunner }),
    (err: unknown) =>
      err instanceof KernelError &&
      err.code === 'conflict' &&
      err.message.includes('.gitignore 在执行期间被外部修改，已保留现状未回滚') &&
      !err.message.includes('恢复原状'),
  );
  assert.equal(fs.existsSync(path.join(dir, '.git')), false);
  assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), userEditedContent);
});

test('RPC schema validation + live task recovery: enabling git lets same task hire 2nd writer and see Diff without restart', async (t) => {
  assert.throws(() => parseRpcParams('git/initApply', { projectDir: '/tmp/x', previewToken: '' }));
  assert.doesNotThrow(() => parseRpcParams('git/initPreview', { projectDir: '/tmp/x' }));

  const dir = mkTempDir(t, 'swarmide-live-upgrade-');
  const wtRoot = mkTempDir(t, 'swarmide-live-wt-');
  writeFile(dir, 'README.md', '# project\n');
  writeFile(dir, '.env', 'SECRET=abc\n');

  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
  t.after(() => k.close());

  // Create two non-archived tasks on the same non-git directory.
  const t1 = await k.orchestrator.createTask({
    title: 'Task 1',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const t2 = await k.orchestrator.createTask({
    title: 'Task 2',
    projectDir: dir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  assert.equal(k.store.tasks.taskExt(t1.task.id).nonGit, true);
  assert.equal(k.store.tasks.taskExt(t2.task.id).nonGit, true);

  // Hire first write seat while non-git -> acquires single non-git write lock.
  const p1 = k.orchestrator.proposeStaffing(t1.task.id, t1.task.leadSeatId, 'hire dev1', [makeRow('dev1', 'write')]);
  const { seats: s1 } = await k.orchestrator.decideStaffing({ taskId: t1.task.id, proposalSeq: p1.proposalSeq, decision: 'approve' });
  assert.equal(s1[0]!.lifecycle, 'active');
  assert.equal(k.store.tasks.nonGitWriter(t1.task.id), s1[0]!.id);

  // Simulate active running seat -> preview must refuse while writer is busy!
  k.store.tasks.updateSeat(t1.task.id, s1[0]!.id, { runtime: 'running' });
  const blockedWhileBusy = await k.rpc.call('git/initPreview', { projectDir: dir });
  assert.equal(blockedWhileBusy.canEnable, false);
  assert.equal(blockedWhileBusy.blockedCode, 'active_writer');
  k.store.tasks.updateSeat(t1.task.id, s1[0]!.id, { runtime: 'idle' });

  // Preview and apply via RPC.
  const preview = await k.rpc.call('git/initPreview', { projectDir: dir });
  assert.equal(preview.canEnable, true);
  const result = await k.rpc.call('git/initApply', { projectDir: dir, previewToken: preview.previewToken });
  assert.equal(result.recoveredTaskIds.length, 2);
  assert.ok(result.recoveredTaskIds.includes(t1.task.id));
  assert.ok(result.recoveredTaskIds.includes(t2.task.id));

  // Both tasks immediately switched to Git mode without restart.
  assert.equal(k.store.tasks.taskExt(t1.task.id).nonGit, false);
  assert.equal(k.store.tasks.taskExt(t2.task.id).nonGit, false);
  assert.equal(k.store.tasks.nonGitWriter(t1.task.id), null);

  // Hire second write seat on Task 1 immediately without restart -> gets isolated worktree!
  const p2 = k.orchestrator.proposeStaffing(t1.task.id, t1.task.leadSeatId, 'hire dev2', [makeRow('dev2', 'write')]);
  const { seats: s2 } = await k.orchestrator.decideStaffing({ taskId: t1.task.id, proposalSeq: p2.proposalSeq, decision: 'approve' });
  assert.equal(s2[0]!.lifecycle, 'active');
  const wt2 = k.store.runtime.worktree(t1.task.id, s2[0]!.id);
  assert.ok(wt2, 'second write seat should receive an isolated git worktree immediately');

  // Edit a file in projectDir and verify git/status shows Diff immediately.
  writeFile(dir, 'README.md', '# project updated\n');
  const status = await k.rpc.call('git/status', { projectDir: dir });
  assert.equal(status.isGitRepo, true);
  assert.ok(status.headSha);
  assert.equal(status.files.length, 1);
  assert.equal(status.files[0]!.path, 'README.md');
  assert.ok(status.files[0]!.unifiedDiff?.includes('+# project updated'));
});
