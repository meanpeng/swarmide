import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { KernelError } from '../src/errors';
import { createKernel } from '../src/kernel';
import { gitOrThrow } from '../src/worktree/git';
import { hireSeats, makeEnv, makeFakeAdapters } from './helpers/flow';

function mkRepo(prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(base, 'repo'),
    wtRoot = path.join(base, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', ['-C', repo, ...a], { stdio: 'pipe', encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  git('add', '.');
  git('commit', '-m', 'init');
  return { base, repo, wtRoot, git, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

function mkTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function initGitRepo(dir: string): Promise<void> {
  await gitOrThrow(dir, ['init', '-b', 'main']);
  await gitOrThrow(dir, ['config', 'user.name', 'Test']);
  await gitOrThrow(dir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\ndist/\napps/desktop/dist/\ncoverage/\n*.tsbuildinfo\n.env\nscratch/\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '# init\n');
  fs.writeFileSync(path.join(dir, 'shared.txt'), 'v1\n');
  await gitOrThrow(dir, ['add', '-A']);
  await gitOrThrow(dir, ['commit', '-m', 'init']);
}

function makeRow(handle: string, access: 'read' | 'write' = 'read', checks: string[] = []): StaffingRow {
  return {
    handle,
    charter: { ...emptyCharter(), responsibility: handle },
    model: { backend: 'codex', modelId: 'm', effort: null },
    access,
    checks,
  };
}

async function gitTask(t: TestContext, prefix: string, handles: string[]) {
  const repoDir = mkTmpDir(prefix);
  const worktreeRoot = mkTmpDir(prefix + 'worktrees-');
  const env = makeEnv({ worktreeRoot });
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(worktreeRoot, { recursive: true, force: true });
  });
  await initGitRepo(repoDir);
  const { task } = await env.orch.createTask({
    title: 'wt-cleanup',
    projectDir: repoDir,
    lead: { backend: 'antigravity', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  const { id: taskId, leadSeatId: leadId } = task;
  const prop = env.orch.proposeStaffing(
    taskId,
    leadId,
    'hire',
    handles.map((handle) => makeRow(handle, 'write')),
  );
  const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
  return { env, repoDir, taskId, leadId, seats };
}

test('cleanup protects user ignored files & non-git self-heals after git init', async () => {
  const { base, repo, wtRoot, cleanup } = mkRepo('swarmide-worktree-lifecycle-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  try {
    const t = await k.orchestrator.createTask({
      title: 'WT',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const [dev] = await hireSeats(k.orchestrator, t.task.id, t.seats[0]!.id, [
      { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const wtPath = k.store.tasks.getSeat(t.task.id, dev!.id)!.worktree!.path;
    fs.writeFileSync(path.join(wtPath, '.env.local'), 'SECRET=1\n');
    await k.orchestrator.archiveTask(t.task.id);
    // .env.local is protected -> worktree retained
    assert.equal(fs.existsSync(wtPath), true);

    // Non-git dir self-heals after git init
    const nonGit = path.join(base, 'plain');
    fs.mkdirSync(nonGit, { recursive: true });
    const tNg = await k.orchestrator.createTask({
      title: 'NG',
      projectDir: nonGit,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    assert.equal(k.store.tasks.taskExt(tNg.task.id).nonGit, true);
    execFileSync('git', ['-C', nonGit, 'init', '-b', 'main'], { stdio: 'pipe' });
    execFileSync('git', ['-C', nonGit, 'config', 'user.email', 't@example.com'], { stdio: 'pipe' });
    execFileSync('git', ['-C', nonGit, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(nonGit, 'a.txt'), 'hi\n');
    execFileSync('git', ['-C', nonGit, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', nonGit, 'commit', '-m', 'init'], { stdio: 'pipe' });
    const [w1] = await hireSeats(k.orchestrator, tNg.task.id, tNg.seats[0]!.id, [
      { handle: '写手', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    ]);
    assert.ok(k.store.tasks.getSeat(tNg.task.id, w1!.id)!.worktree);
    assert.equal(k.store.tasks.taskExt(tNg.task.id).nonGit, false);
  } finally {
    await k.close();
    cleanup();
  }
});

test('worktree cleanup whitelists regenerable gitignored build artifacts (dist/coverage/tsbuildinfo) but still protects .env and scratch/', async (t) => {
  const { env, taskId, seats } = await gitTask(t, 'swarmide-worktree-cleanup-', ['界面开发']);
  const dev = seats.find((s) => s.handle === '界面开发')!;

  // Trigger lazy worktree creation
  const wt = await env.worktrees.createSeatWorktree(taskId, dev);
  assert.ok(wt);

  // Populate regenerable ignored build artifacts: dist, apps/desktop/dist, coverage, tsconfig.tsbuildinfo
  fs.mkdirSync(path.join(wt.path, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(wt.path, 'dist', 'bundle.js'), 'console.log(1);');
  fs.mkdirSync(path.join(wt.path, 'apps', 'desktop', 'dist'), { recursive: true });
  fs.writeFileSync(path.join(wt.path, 'apps', 'desktop', 'dist', 'index.js'), 'export {};');
  fs.mkdirSync(path.join(wt.path, 'coverage'), { recursive: true });
  fs.writeFileSync(path.join(wt.path, 'coverage', 'lcov.info'), '');
  fs.writeFileSync(path.join(wt.path, 'tsconfig.tsbuildinfo'), '{}');

  // Genuine user draft (.env) still blocks removal
  fs.writeFileSync(path.join(wt.path, '.env'), 'SECRET=1\n');
  await assert.rejects(
    env.worktrees.removeSeatWorktree(taskId, dev.id, { discardUnmergedWork: false }),
    (err: unknown) => err instanceof KernelError && err.code === 'conflict' && err.message.includes('.env'),
  );

  // Once .env is removed, only build artifacts remain -> dismiss/remove succeeds cleanly!
  fs.rmSync(path.join(wt.path, '.env'));
  const removed = await env.worktrees.removeSeatWorktree(taskId, dev.id, { discardUnmergedWork: false });
  assert.equal(removed, true);
  assert.equal(fs.existsSync(wt.path), false);
});

test('sync_worktree with stashDirty atomically syncs non-overlapping dirty/untracked edits and rolls back cleanly on conflict', async (t) => {
  const { env, taskId, leadId, seats } = await gitTask(t, 'swarmide-worktree-sync-', ['内核开发', '界面开发']);
  const kernelDev = seats.find((s) => s.handle === '内核开发')!;
  const uiDev = seats.find((s) => s.handle === '界面开发')!;

  const kernelWt = (await env.worktrees.createSeatWorktree(taskId, kernelDev))!;
  const uiWt = (await env.worktrees.createSeatWorktree(taskId, uiDev))!;

  // Kernel dev commits a new contract file and integrates it into _integration
  fs.writeFileSync(path.join(kernelWt.path, 'contract.ts'), 'export const VERSION = 2;\n');
  await env.worktrees.commitSeatWork(taskId, kernelDev, 'add contract v2');
  const integrated = await env.worktrees.integrateSeatBranch(taskId, kernelDev.id);
  assert.equal(integrated.status, 'merged');

  // UI dev has uncommitted + untracked local work in unrelated files
  fs.writeFileSync(path.join(uiWt.path, 'README.md'), '# ui local draft\n');
  fs.writeFileSync(path.join(uiWt.path, 'wip-component.tsx'), 'export const Draft = () => null;\n');

  // Default sync (stashDirty=false) skips dirty worktree
  const skipped = (await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'sync_worktree', { seatHandle: '界面开发' })) as {
    results: Array<{ status: string }>;
  };
  assert.equal(skipped.results[0]!.status, 'skipped');

  // With stashDirty=true, sync succeeds atomically and preserves local dirty + untracked edits!
  const synced = (await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'sync_worktree', {
    seatHandle: '界面开发',
    stashDirty: true,
  })) as { results: Array<{ status: string; stashed?: boolean }> };
  assert.ok(synced.results[0]!.status === 'fast_forward' || synced.results[0]!.status === 'merged');
  assert.equal(synced.results[0]!.stashed, true);
  assert.equal(fs.readFileSync(path.join(uiWt.path, 'contract.ts'), 'utf8'), 'export const VERSION = 2;\n');
  assert.equal(fs.readFileSync(path.join(uiWt.path, 'README.md'), 'utf8'), '# ui local draft\n');
  assert.equal(fs.readFileSync(path.join(uiWt.path, 'wip-component.tsx'), 'utf8'), 'export const Draft = () => null;\n');

  // Now test conflict rollback: kernel dev edits shared.txt and integrates; UI dev has conflicting dirty edit to shared.txt
  fs.writeFileSync(path.join(kernelWt.path, 'shared.txt'), 'from-kernel\n');
  await env.worktrees.commitSeatWork(taskId, kernelDev, 'kernel updates shared');
  await env.worktrees.integrateSeatBranch(taskId, kernelDev.id);

  const headBeforeConflict = (await gitOrThrow(uiWt.path, ['rev-parse', 'HEAD'])).trim();
  fs.writeFileSync(path.join(uiWt.path, 'shared.txt'), 'from-ui-dirty\n');

  const conflicted = (await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'sync_worktree', {
    seatHandle: '界面开发',
    stashDirty: true,
  })) as { results: Array<{ status: string; head: string | null }> };
  assert.equal(conflicted.results[0]!.status, 'conflict');
  assert.equal((await gitOrThrow(uiWt.path, ['rev-parse', 'HEAD'])).trim(), headBeforeConflict);
  // Author's dirty edits and untracked file remain completely intact!
  assert.equal(fs.readFileSync(path.join(uiWt.path, 'shared.txt'), 'utf8'), 'from-ui-dirty\n');
  assert.equal(fs.readFileSync(path.join(uiWt.path, 'wip-component.tsx'), 'utf8'), 'export const Draft = () => null;\n');
});

test('mergeApply succeeds when main working tree has non-overlapping staged changes and preserves them', async (t) => {
  const { env, repoDir, taskId, seats } = await gitTask(t, 'swarmide-worktree-merge-', ['开发']);
  const dev = seats.find((s) => s.handle === '开发')!;

  const wt = (await env.worktrees.createSeatWorktree(taskId, dev))!;
  fs.writeFileSync(path.join(wt.path, 'feature.ts'), 'export const ok = true;\n');
  await env.worktrees.commitSeatWork(taskId, dev, 'add feature');
  await env.worktrees.integrateSeatBranch(taskId, dev.id);

  // User has unrelated staged change in main working tree
  fs.writeFileSync(path.join(repoDir, 'user-parallel.txt'), 'parallel work\n');
  await gitOrThrow(repoDir, ['add', 'user-parallel.txt']);

  const preview = await env.worktrees.mergePreview(taskId);
  assert.equal(preview.mainDirty, true);
  assert.deepEqual(preview.mainDirtyOverlap, []);

  const applied = await env.worktrees.mergeApply(taskId, preview.targetHead, preview.candidateSha);
  assert.equal(applied.status, 'merged');
  assert.equal(fs.readFileSync(path.join(repoDir, 'feature.ts'), 'utf8'), 'export const ok = true;\n');
  assert.equal(fs.readFileSync(path.join(repoDir, 'user-parallel.txt'), 'utf8'), 'parallel work\n');
});

test('task/unarchive rejects during cleanup and reopens lead and writer sessions on next messages', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('restore-chat-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
  });
  const { task } = await k.orchestrator.createTask({
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const taskId = task.id;
  const [dev] = await hireSeats(k.orchestrator, taskId, task.leadSeatId, [
    { handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const writer = () => k.store.tasks.getSeat(taskId, dev!.id)!;
  const send = (id: string, member = false) =>
    k.rpc.call('composer/send', { taskId, clientMessageId: id, text: id, mentions: [], focusSeatId: member ? dev!.id : null });
  const round = async (n: number) => {
    await send('lead' + n);
    await send('member' + n, true);
    await t.waitFor(
      () =>
        assert.ok(
          adapters.codex.sent.some((s) => s.input.text.includes('member' + n)) &&
            adapters['claude-code'].sent.some((s) => s.input.text.includes('lead' + n)),
        ),
      { timeout: 10000 },
    );
    await t.waitFor(() => assert.deepEqual([writer().runtime, k.store.tasks.getSeat(taskId, task.leadSeatId)?.runtime], ['idle', 'idle']), {
      timeout: 10000,
    });
    assert.ok(fs.existsSync(writer().worktree!.path));
    return [writer().currentSessionId, k.store.tasks.getSeat(taskId, task.leadSeatId)!.currentSessionId];
  };
  const first = await round(1);
  const archive = k.orchestrator.archiveTask(taskId);
  assert.throws(() => k.orchestrator.unarchiveTask(taskId), /归档中/);
  await archive;
  assert.ok(!writer().worktree);
  await assert.rejects(send('blocked'), /已归档/);
  assert.equal((await k.rpc.call('task/unarchive', { taskId })).status, 'active');
  const second = await round(2);
  for (let i = 0; i < 2; i++) {
    assert.ok(second[i]);
    assert.notEqual(first[i], second[i]);
  }
});
