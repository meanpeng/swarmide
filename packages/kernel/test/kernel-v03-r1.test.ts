import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pickOption } from '../src/adapters/agy';
import { createKernel } from '../src/kernel';
import { FlowAdapter, flush, hireSeats, makeFakeAdapters } from './helpers/flow';

function mkRepo(prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(base, 'repo'), wtRoot = path.join(base, 'wt');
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

test('v0.3 R1: task allowlist stays task-scoped, Antigravity never widens once -> allow_always, 503 model switch retries once', async () => {
  assert.deepEqual(pickOption([{ id: 'always', kind: 'allow_always', label: 'A' }, { id: 'no', kind: 'reject_once', label: 'N' }], { decision: 'allow', scope: 'once' }), { optionId: 'no', refusedAllow: true });

  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters });
  try {
    const t1 = await k.orchestrator.createTask({ title: 'T1', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
    const lead1 = t1.seats[0]!;
    k.store.addSessionAllow(t1.task.id, lead1.id, ['npm test'], Date.now());
    assert.equal(k.orchestrator.listTaskAllowlist(t1.task.id).length, 1);
    const t2 = await k.orchestrator.createTask({ title: 'T2', projectDir: null, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'ask' });
    assert.equal(k.orchestrator.listTaskAllowlist(t2.task.id).length, 0);

    // 503 failure -> switching model re-runs the failed mail once on the new backend
    const claude = adapters['claude-code'] as FlowAdapter;
    const codex = adapters.codex as FlowAdapter;
    claude.onSend = async () => { throw new Error('503 Service Unavailable'); };
    k.orchestrator.sendMessage({ taskId: t2.task.id, text: 'hello', mentions: [], focusSeatId: null, clientMessageId: 'm1' });
    await flush(30);
    assert.equal(k.store.getSeat(t2.task.id, t2.seats[0]!.id)!.runtime, 'failed');
    await k.orchestrator.setSeatModel(t2.task.id, t2.seats[0]!.id, { backend: 'codex', modelId: 'gpt-5', effort: null });
    await flush(30);
    assert.equal(codex.sent.length, 1);
  } finally { await k.close(); }
});

test('v0.3 R1: workspace roster propagation, dismissal protection & archived isolation', async () => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-r1-roster-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  try {
    const t1 = await k.orchestrator.createTask({ title: 'S1', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const t2 = await k.orchestrator.createTask({ title: 'S2', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const tArch = await k.orchestrator.createTask({ title: 'Archived', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    await k.orchestrator.archiveTask(tArch.task.id);

    // Hire in S1 -> lazily propagates to S2, never to archived
    const [dev1, rev1] = await hireSeats(k.orchestrator, t1.task.id, t1.seats[0]!.id, [
      { handle: '作者', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['作者'] },
    ]);
    const dev2 = k.store.seatByHandle(t2.task.id, '作者');
    assert.ok(dev2 && !dev2.worktree); // lazy worktree
    assert.equal(k.store.seatByHandle(tArch.task.id, '作者'), null);

    // Dismissing in S1 removes from workspace roster and dismisses idle copy in S2
    await k.orchestrator.dismissSeat(t1.task.id, rev1!.id, false);
    assert.equal(k.store.seatByHandle(t2.task.id, '审查'), null);
    assert.equal(k.store.workspaceMembers(repo).some((m) => m.handle === '审查'), false);

    // Archived task is read-only for dismissal & staffing
    await assert.rejects(k.orchestrator.dismissSeat(tArch.task.id, dev1!.id, false), /not found|已归档/);
    assert.equal(k.store.getSeat(t1.task.id, dev1!.id)!.lifecycle, 'active');
  } finally { await k.close(); cleanup(); }
});

test('v0.3 R1: cleanup protects user ignored files & non-git self-heals after git init', async () => {
  const { base, repo, wtRoot, cleanup } = mkRepo('swarmide-r1-wt-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  try {
    const t = await k.orchestrator.createTask({ title: 'WT', projectDir: repo, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const [dev] = await hireSeats(k.orchestrator, t.task.id, t.seats[0]!.id, [{ handle: '开发', access: 'write', backend: 'codex', modelId: 'gpt-5' }]);
    const wtPath = k.store.getSeat(t.task.id, dev!.id)!.worktree!.path;
    fs.writeFileSync(path.join(wtPath, '.env.local'), 'SECRET=1\n');
    await k.orchestrator.archiveTask(t.task.id);
    // .env.local is protected -> worktree retained
    assert.equal(fs.existsSync(wtPath), true);

    // Non-git dir self-heals after git init
    const nonGit = path.join(base, 'plain');
    fs.mkdirSync(nonGit, { recursive: true });
    const tNg = await k.orchestrator.createTask({ title: 'NG', projectDir: nonGit, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    assert.equal(k.store.taskExt(tNg.task.id).nonGit, true);
    execFileSync('git', ['-C', nonGit, 'init', '-b', 'main'], { stdio: 'pipe' });
    execFileSync('git', ['-C', nonGit, 'config', 'user.email', 't@example.com'], { stdio: 'pipe' });
    execFileSync('git', ['-C', nonGit, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
    fs.writeFileSync(path.join(nonGit, 'a.txt'), 'hi\n');
    execFileSync('git', ['-C', nonGit, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', nonGit, 'commit', '-m', 'init'], { stdio: 'pipe' });
    const [w1] = await hireSeats(k.orchestrator, tNg.task.id, tNg.seats[0]!.id, [{ handle: '写手', access: 'write', backend: 'codex', modelId: 'gpt-5' }]);
    assert.ok(k.store.getSeat(tNg.task.id, w1!.id)!.worktree);
    assert.equal(k.store.taskExt(tNg.task.id).nonGit, false);
  } finally { await k.close(); cleanup(); }
});
