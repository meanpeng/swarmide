import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createKernel } from '../src/kernel';
import { clearRepoKeyCache, normalizeGitRemoteUrl, resolveRepoKey } from '../src/experience/repo-key';
import { hireSeats, makeFakeAdapters } from './helpers/flow';
import { databaseForTest } from './helpers/kernel';

function initGitDir(dir: string, remoteUrl?: string) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@swarmide.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SwarmIDE Test'], { cwd: dir });
  if (remoteUrl) {
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir });
  }
}

test('normalizeGitRemoteUrl: normalizes SSH, HTTPS, HTTP, ports, query/fragment, credentials & rejects local paths', () => {
  const expected = 'repo:github.com/acme/swarmide';
  for (const url of [
    'git@github.com:Acme/SwarmIDE.git',
    'git@github.com:Acme/SwarmIDE',
    'https://github.com/Acme/SwarmIDE.git',
    'https://github.com/Acme/SwarmIDE/',
    'https://github.com:443/Acme/SwarmIDE.git?ref=main#top',
    'http://github.com:80/Acme/SwarmIDE.git',
    'ssh://git@github.com/Acme/SwarmIDE.git',
    'ssh://git@github.com:22/Acme/SwarmIDE.git',
    'https://user:secretToken@github.com/Acme/SwarmIDE.git',
  ]) {
    assert.equal(normalizeGitRemoteUrl(url), expected, `should normalize ${url}`);
  }

  for (const [url, normalized] of [
    // Non-default ports are preserved across transports.
    ['ssh://git@gitlab.internal:2222/Team/Sub/App.git', 'repo:gitlab.internal:2222/team/sub/app'],
    ['https://gitlab.internal:2222/Team/Sub/App/', 'repo:gitlab.internal:2222/team/sub/app'],
    // SCP absolute paths match the corresponding SSH URL.
    ['git@code.example.invalid:/srv/team/repo.git', 'repo:code.example.invalid/srv/team/repo'],
    ['ssh://git@code.example.invalid/srv/team/repo.git', 'repo:code.example.invalid/srv/team/repo'],
    // Local paths and empty input have no remote key.
    ['', null],
    ['/tmp/local-bare.git', null],
    ['file:///tmp/local-bare.git', null],
    ['C:\\work\\local-repo', null],
  ] as const) {
    assert.equal(normalizeGitRemoteUrl(url), normalized, `should normalize ${url}`);
  }
});

test('repo_key: cross-directory experience sharing (list, FTS5, recall, MCP) & non-remote fallback', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-exp-repokey-'));
  const dataDir = path.join(base, 'data');
  const cloneA = path.join(base, 'clone-https');
  const cloneB = path.join(base, 'clone-ssh');
  const noRemoteDir = path.join(base, 'no-remote');
  const nonGitDir = path.join(base, 'plain-dir');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(nonGitDir, { recursive: true });
  initGitDir(cloneA, 'https://github.com/Acme/DemoRepo.git');
  initGitDir(cloneB, 'git@github.com:acme/demorepo.git');
  initGitDir(noRemoteDir);
  clearRepoKeyCache();

  assert.equal(await resolveRepoKey(cloneA), 'repo:github.com/acme/demorepo');
  assert.equal(await resolveRepoKey(cloneB), 'repo:github.com/acme/demorepo');
  assert.equal(await resolveRepoKey(noRemoteDir), null);
  assert.equal(await resolveRepoKey(nonGitDir), null);

  const k = await createKernel({
    dataDir,
    dbPath: path.join(dataDir, 'kernel.sqlite'),
    startMcp: false,
    adapters: makeFakeAdapters(),
    orchestrator: { experienceMirrorEnabled: true },
  });
  try {
    const shared = await k.orchestrator.experience.create({
      projectDir: cloneA,
      scope: 'shared',
      category: 'pitfall',
      title: '跨目录同步经验条目',
      detail: '验证 CrossRepoNeedle 在另一个 clone 目录中可被 FTS5 与主动召回命中。',
      paths: ['packages/kernel/src/db/store.ts'],
    });
    const noRemoteExp = await k.orchestrator.experience.create({
      projectDir: noRemoteDir,
      scope: 'shared',
      category: 'convention',
      title: '无远程目录独立经验',
      detail: '仅限 noRemoteDir 可见，不应混入其他目录。',
    });

    // cloneB sees cloneA's entry via list, FTS5 search, and turn recall
    const listB = await k.orchestrator.experience.list({ projectDir: cloneB });
    assert.equal(
      listB.entries.some((e) => e.id === shared.id),
      true,
    );
    assert.equal(
      listB.entries.some((e) => e.id === noRemoteExp.id),
      false,
    );

    const ftsB = await k.orchestrator.experience.list({ projectDir: cloneB, query: 'CrossRepoNeedle' });
    assert.deepEqual(
      ftsB.entries.map((e) => e.id),
      [shared.id],
    );

    const snapB = await k.orchestrator.createTask({
      title: '跨目录任务',
      projectDir: cloneB,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const leadB = snapB.seats[0]!;

    // Recall by path in cloneB
    const recallPath = await k.orchestrator.experience.recallForTurn({
      task: snapB.task,
      seat: leadB,
      sessionId: 'es_cross_path',
      text: '排查 packages/kernel/src/db/store.ts',
    });
    assert.ok(recallPath);
    assert.equal(recallPath.items[0]?.entry.id, shared.id);
    assert.equal(recallPath.items[0]?.matchedBy, 'path');

    // Recall by FTS5 in cloneB (fresh session)
    const recallFts = await k.orchestrator.experience.recallForTurn({
      task: snapB.task,
      seat: leadB,
      sessionId: 'es_cross_fts',
      text: '排查 CrossRepoNeedle 异常',
    });
    assert.ok(recallFts);
    assert.equal(recallFts.items[0]?.entry.id, shared.id);
    assert.equal(recallFts.items[0]?.matchedBy, 'fts');

    // MCP search & get in cloneB can read and update cloneA's entry
    const mcpFound = (await k.orchestrator.handleMcpTool({ taskId: snapB.task.id, seatId: leadB.id, role: 'lead' }, 'experience_search', {
      query: 'CrossRepoNeedle',
    })) as { entries: Array<{ id: string }> };
    assert.deepEqual(
      mcpFound.entries.map((e) => e.id),
      [shared.id],
    );

    const mcpGot = (await k.orchestrator.handleMcpTool({ taskId: snapB.task.id, seatId: leadB.id, role: 'lead' }, 'experience_get', {
      ids: [shared.id],
    })) as { entries: Array<{ id: string }> };
    assert.deepEqual(
      mcpGot.entries.map((e) => e.id),
      [shared.id],
    );

    // noRemoteDir falls back to exact project_dir isolation
    const listNoRemote = await k.orchestrator.experience.list({ projectDir: noRemoteDir });
    assert.deepEqual(
      listNoRemote.entries.map((e) => e.id),
      [noRemoteExp.id],
    );
    assert.equal((await k.orchestrator.experience.list({ projectDir: nonGitDir })).entries.length, 0);

    // Cross-clone mirror sync & experience/updated broadcast:
    // Generate mirror for cloneB too, then update/delete cloneA's entry -> cloneB's mirror & events must both refresh
    await k.orchestrator.experience.create({
      projectDir: cloneB,
      scope: 'shared',
      category: 'convention',
      title: 'B 侧触发镜像生成',
      detail: '用于确保 cloneB 已有本地镜像。',
    });
    const updatedDirs: string[] = [];
    const unsub = k.orchestrator.onEvent((name, payload) => {
      if (name === 'experience/updated') updatedDirs.push((payload as { projectDir: string }).projectDir);
    });
    try {
      await k.orchestrator.experience.update(shared.id, { detail: 'CrossCloneUpdatedDetailV2' });
      const mirrorB = fs.readFileSync(path.join(k.orchestrator.experience.getMirrorDir(cloneB), '_shared.md'), 'utf8');
      assert.match(mirrorB, /CrossCloneUpdatedDetailV2/);
      assert.equal(updatedDirs.includes((await k.orchestrator.experience.list({ projectDir: cloneA })).projectDir), true);
      assert.equal(updatedDirs.includes((await k.orchestrator.experience.list({ projectDir: cloneB })).projectDir), true);
    } finally {
      unsub();
    }
  } finally {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('repo_key: v3 write paths always stamp repo_key and read paths never mutate DB', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-exp-readonly-'));
  const dataDir = path.join(base, 'data');
  const dbPath = path.join(dataDir, 'kernel.sqlite');
  const cloneA = path.join(base, 'clone-a');
  const cloneB = path.join(base, 'clone-b');
  fs.mkdirSync(dataDir, { recursive: true });
  initGitDir(cloneA, 'https://github.com/Acme/V3RepoKey.git');
  initGitDir(cloneB, 'git@github.com:acme/v3repokey.git');
  clearRepoKeyCache();

  const k = await createKernel({ dataDir, dbPath, startMcp: false, adapters: makeFakeAdapters() });
  try {
    const entry = await k.orchestrator.experience.create({
      projectDir: cloneA,
      scope: 'shared',
      category: 'playbook',
      title: '写入即带 repo_key',
      detail: '验证 V3RepoKeyNeedle 写入即落库 repo_key。',
    });
    assert.equal(k.store.experience.getRepoKey(entry.id), 'repo:github.com/acme/v3repokey');

    // Manually strip repo_key to prove read paths do NOT perform implicit DB writes/backfill in v3.
    databaseForTest(k.store).db.prepare('UPDATE workspace_experiences SET repo_key = NULL WHERE id = ?').run(entry.id);
    const listA = await k.orchestrator.experience.list({ projectDir: cloneA });
    assert.deepEqual(
      listA.entries.map((e) => e.id),
      [entry.id],
    );
    assert.equal(k.store.experience.getRepoKey(entry.id), null);
  } finally {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('repo_key regressions: renameSeat cross-clone isolation and origin-changed mirror invalidation', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-exp-repokey-r2-'));
  const dataDir = path.join(base, 'data');
  const cloneA = path.join(base, 'clone-a');
  const cloneB = path.join(base, 'clone-b');
  fs.mkdirSync(dataDir, { recursive: true });
  initGitDir(cloneA, 'https://github.com/Acme/R2Repo.git');
  initGitDir(cloneB, 'git@github.com:acme/r2repo.git');
  clearRepoKeyCache();

  const k = await createKernel({
    dataDir,
    dbPath: path.join(dataDir, 'kernel.sqlite'),
    startMcp: false,
    adapters: makeFakeAdapters(),
    orchestrator: { experienceMirrorEnabled: true },
  });
  try {
    // 1. Cross-clone renameSeat must NOT steal active sibling clone's private seat experiences
    const snapA = await k.orchestrator.createTask({
      title: 'Clone A',
      projectDir: cloneA,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const leadA = snapA.seats[0]!;
    const [alphaA, gammaA] = await hireSeats(k.orchestrator, snapA.task.id, leadA.id, [
      { handle: 'Alpha', access: 'read', backend: 'codex', modelId: 'gpt-5' },
      { handle: 'Gamma', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const alphaPrivate = await k.orchestrator.experience.create({
      projectDir: cloneA,
      scope: 'seat',
      seatHandle: 'Alpha',
      category: 'pitfall',
      title: 'Alpha 专属私有坑',
      detail: 'AlphaPrivateSecretBody',
    });

    const snapB = await k.orchestrator.createTask({
      title: 'Clone B',
      projectDir: cloneB,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const leadB = snapB.seats[0]!;
    const [alphaB] = await hireSeats(k.orchestrator, snapB.task.id, leadB.id, [
      { handle: 'Alpha', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    ]);

    // Before rename in B: A's Alpha sees it, A's Gamma does not
    const beforeAlphaA = (await k.orchestrator.handleMcpTool(
      { taskId: snapA.task.id, seatId: alphaA!.id, role: 'member' },
      'experience_get',
      { ids: [alphaPrivate.id] },
    )) as { entries: Array<{ id: string }> };
    const beforeGammaA = (await k.orchestrator.handleMcpTool(
      { taskId: snapA.task.id, seatId: gammaA!.id, role: 'member' },
      'experience_get',
      { ids: [alphaPrivate.id] },
    )) as { entries: Array<{ id: string }> };
    assert.deepEqual(
      beforeAlphaA.entries.map((e) => e.id),
      [alphaPrivate.id],
    );
    assert.deepEqual(beforeGammaA.entries, []);

    // Rename Alpha -> Gamma in cloneB
    await k.orchestrator.renameSeat(snapB.task.id, alphaB!.id, 'Gamma');
    const afterAlphaA = (await k.orchestrator.handleMcpTool(
      { taskId: snapA.task.id, seatId: alphaA!.id, role: 'member' },
      'experience_get',
      { ids: [alphaPrivate.id] },
    )) as { entries: Array<{ id: string }> };
    const afterGammaA = (await k.orchestrator.handleMcpTool(
      { taskId: snapA.task.id, seatId: gammaA!.id, role: 'member' },
      'experience_get',
      { ids: [alphaPrivate.id] },
    )) as { entries: Array<{ id: string }> };
    assert.deepEqual(
      afterAlphaA.entries.map((e) => e.id),
      [alphaPrivate.id],
    );
    assert.deepEqual(afterGammaA.entries, []);

    // 2. Origin changed on cloneA: mcpRecord(update) on old entry still invalidates & refreshes cloneB's mirror via entry's original repo_key
    const expA1 = await k.orchestrator.experience.create({
      projectDir: cloneA,
      scope: 'shared',
      category: 'convention',
      title: '升级前 A1',
      detail: 'InheritedFromA1',
    });
    await k.orchestrator.experience.create({
      projectDir: cloneB,
      scope: 'shared',
      category: 'convention',
      title: '升级前 B1',
      detail: 'OriginalInB1',
    });
    const mirrorBPath = path.join(k.orchestrator.experience.getMirrorDir(cloneB), '_shared.md');
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/Acme/DifferentRepo.git'], { cwd: cloneA });
    clearRepoKeyCache(cloneA);
    assert.equal(await resolveRepoKey(cloneA), 'repo:github.com/acme/differentrepo');
    await k.orchestrator.handleMcpTool({ taskId: snapA.task.id, seatId: leadA.id, role: 'lead' }, 'experience_record', {
      action: 'update',
      entryId: expA1.id,
      detail: 'UpdatedAfterOriginSwitchV3',
    });
    const mirrorBAfterOriginSwitch = fs.readFileSync(mirrorBPath, 'utf8');
    assert.match(mirrorBAfterOriginSwitch, /UpdatedAfterOriginSwitchV3/);
  } finally {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
