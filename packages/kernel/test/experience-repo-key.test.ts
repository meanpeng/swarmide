import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createKernel } from '../src/kernel';
import { clearRepoKeyCache, normalizeGitRemoteUrl, resolveRepoKey } from '../src/experience/repo-key';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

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

  // Non-default port is preserved consistently
  assert.equal(
    normalizeGitRemoteUrl('ssh://git@gitlab.internal:2222/Team/Sub/App.git'),
    'repo:gitlab.internal:2222/team/sub/app',
  );
  assert.equal(
    normalizeGitRemoteUrl('https://gitlab.internal:2222/Team/Sub/App/'),
    'repo:gitlab.internal:2222/team/sub/app',
  );

  // SCP absolute remote path matches equivalent ssh:// URL
  assert.equal(
    normalizeGitRemoteUrl('git@code.example.invalid:/srv/team/repo.git'),
    'repo:code.example.invalid/srv/team/repo',
  );
  assert.equal(
    normalizeGitRemoteUrl('ssh://git@code.example.invalid/srv/team/repo.git'),
    'repo:code.example.invalid/srv/team/repo',
  );

  // Local paths and empty strings return null
  assert.equal(normalizeGitRemoteUrl(''), null);
  assert.equal(normalizeGitRemoteUrl('/tmp/local-bare.git'), null);
  assert.equal(normalizeGitRemoteUrl('file:///tmp/local-bare.git'), null);
  assert.equal(normalizeGitRemoteUrl('C:\\work\\local-repo'), null);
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

  assert.equal(resolveRepoKey(cloneA), 'repo:github.com/acme/demorepo');
  assert.equal(resolveRepoKey(cloneB), 'repo:github.com/acme/demorepo');
  assert.equal(resolveRepoKey(noRemoteDir), null);
  assert.equal(resolveRepoKey(nonGitDir), null);

  const k = await createKernel({
    dataDir, dbPath: path.join(dataDir, 'kernel.sqlite'), startMcp: false, adapters: makeFakeAdapters(),
    orchestrator: { experienceMirrorEnabled: true },
  });
  try {
    const shared = k.orchestrator.createExperience({
      projectDir: cloneA, scope: 'shared', category: 'pitfall',
      title: '跨目录同步经验条目', detail: '验证 CrossRepoNeedle 在另一个 clone 目录中可被 FTS5 与主动召回命中。',
      paths: ['packages/kernel/src/db/store.ts'],
    });
    const noRemoteExp = k.orchestrator.createExperience({
      projectDir: noRemoteDir, scope: 'shared', category: 'convention',
      title: '无远程目录独立经验', detail: '仅限 noRemoteDir 可见，不应混入其他目录。',
    });

    // cloneB sees cloneA's entry via list, FTS5 search, prompt section, and turn recall
    const listB = k.orchestrator.listExperiences({ projectDir: cloneB });
    assert.equal(listB.entries.some((e) => e.id === shared.id), true);
    assert.equal(listB.entries.some((e) => e.id === noRemoteExp.id), false);

    const ftsB = k.orchestrator.listExperiences({ projectDir: cloneB, query: 'CrossRepoNeedle' });
    assert.deepEqual(ftsB.entries.map((e) => e.id), [shared.id]);

    const snapB = await k.orchestrator.createTask({
      title: '跨目录任务', projectDir: cloneB,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
    });
    const leadB = snapB.seats[0]!;
    const promptB = k.orchestrator.experience.buildPromptSection(snapB.task, leadB) ?? '';
    assert.match(promptB, /跨目录同步经验条目/);

    // Recall by path in cloneB
    const recallPath = k.orchestrator.experience.recallForTurn({
      task: snapB.task, seat: leadB, sessionId: 'es_cross_path',
      text: '排查 packages/kernel/src/db/store.ts',
    });
    assert.ok(recallPath);
    assert.equal(recallPath.items[0]?.entry.id, shared.id);
    assert.equal(recallPath.items[0]?.matchedBy, 'path');

    // Recall by FTS5 in cloneB (fresh session)
    const recallFts = k.orchestrator.experience.recallForTurn({
      task: snapB.task, seat: leadB, sessionId: 'es_cross_fts',
      text: '排查 CrossRepoNeedle 异常',
    });
    assert.ok(recallFts);
    assert.equal(recallFts.items[0]?.entry.id, shared.id);
    assert.equal(recallFts.items[0]?.matchedBy, 'fts');

    // MCP search & get in cloneB can read and update cloneA's entry
    const mcpFound = await k.orchestrator.handleMcpTool({ taskId: snapB.task.id, seatId: leadB.id, role: 'lead' }, 'experience_search', {
      query: 'CrossRepoNeedle',
    }) as { entries: Array<{ id: string }> };
    assert.deepEqual(mcpFound.entries.map((e) => e.id), [shared.id]);

    const mcpGot = await k.orchestrator.handleMcpTool({ taskId: snapB.task.id, seatId: leadB.id, role: 'lead' }, 'experience_get', {
      ids: [shared.id],
    }) as { entries: Array<{ id: string }> };
    assert.deepEqual(mcpGot.entries.map((e) => e.id), [shared.id]);

    // noRemoteDir falls back to exact project_dir isolation
    const listNoRemote = k.orchestrator.listExperiences({ projectDir: noRemoteDir });
    assert.deepEqual(listNoRemote.entries.map((e) => e.id), [noRemoteExp.id]);
    assert.equal(k.orchestrator.listExperiences({ projectDir: nonGitDir }).entries.length, 0);

    // Cross-clone mirror sync & experience/updated broadcast:
    // Generate mirror for cloneB too, then update/delete cloneA's entry -> cloneB's mirror & events must both refresh
    k.orchestrator.createExperience({
      projectDir: cloneB, scope: 'shared', category: 'convention',
      title: 'B 侧触发镜像生成', detail: '用于确保 cloneB 已有本地镜像。',
    });
    const updatedDirs: string[] = [];
    const unsub = k.orchestrator.onEvent((name, payload) => {
      if (name === 'experience/updated') updatedDirs.push((payload as { projectDir: string }).projectDir);
    });
    try {
      k.orchestrator.updateExperience(shared.id, { detail: 'CrossCloneUpdatedDetailV2' });
      const mirrorB = fs.readFileSync(path.join(k.orchestrator.experience.getMirrorDir(cloneB), '_shared.md'), 'utf8');
      assert.match(mirrorB, /CrossCloneUpdatedDetailV2/);
      assert.equal(updatedDirs.includes(k.orchestrator.listExperiences({ projectDir: cloneA }).projectDir), true);
      assert.equal(updatedDirs.includes(k.orchestrator.listExperiences({ projectDir: cloneB }).projectDir), true);
    } finally {
      unsub();
    }

    // Cross-clone seat rename migration: Alpha seat experience created in cloneA migrates to Gamma when renamed in cloneB
    const alphaExp = k.orchestrator.createExperience({
      projectDir: cloneA, scope: 'seat', seatHandle: 'Alpha', category: 'pitfall',
      title: 'Alpha 跨目录私有经验', detail: '改名后应跟随迁移到 Gamma。',
    });
    const migrated = k.store.experience.migrateSeatHandle(cloneB, 'Alpha', 'Gamma', Date.now());
    assert.equal(migrated, 1);
    assert.equal(k.orchestrator.getExperience(alphaExp.id).seatHandle, 'Gamma');
    assert.equal(k.orchestrator.listExperiences({ projectDir: cloneB, scope: 'seat', seatHandle: 'Gamma' }).entries.some((e) => e.id === alphaExp.id), true);
    assert.equal(k.orchestrator.listExperiences({ projectDir: cloneB, scope: 'seat', seatHandle: 'Alpha' }).entries.length, 0);
  } finally {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('repo_key: legacy v2 database without repo_key column migrates idempotently and backfills on access', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-exp-legacy-mig-'));
  const dataDir = path.join(base, 'data');
  const dbPath = path.join(dataDir, 'kernel.sqlite');
  const cloneA = path.join(base, 'old-dir');
  const cloneB = path.join(base, 'new-dir');
  fs.mkdirSync(dataDir, { recursive: true });
  initGitDir(cloneA, 'https://github.com/Acme/LegacyMig.git');
  initGitDir(cloneB, 'git@github.com:acme/legacymig.git');
  clearRepoKeyCache();

  // Bootstrap a v2 DB, then simulate an older DB before repo_key existed by rebuilding workspace_experiences without repo_key
  const k1 = await createKernel({ dataDir, dbPath, startMcp: false, adapters: makeFakeAdapters() });
  const legacyEntry = k1.orchestrator.createExperience({
    projectDir: cloneA, scope: 'shared', category: 'playbook',
    title: '老库历史经验', detail: '验证 LegacyBackfillNeedle 自动回填。',
  });
  await k1.close();

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA foreign_keys = OFF;');
  rawDb.exec('DROP INDEX IF EXISTS workspace_exp_repo_key;');
  rawDb.exec(`
    CREATE TABLE workspace_experiences_old (
      id                 TEXT PRIMARY KEY,
      project_dir        TEXT NOT NULL,
      scope              TEXT NOT NULL,
      seat_handle        TEXT,
      category           TEXT NOT NULL,
      title              TEXT NOT NULL,
      detail             TEXT NOT NULL,
      paths_json         TEXT NOT NULL DEFAULT '[]',
      status             TEXT NOT NULL DEFAULT 'active',
      pinned             INTEGER NOT NULL DEFAULT 0,
      source_task_id     TEXT,
      source_seat_handle TEXT,
      source_model_id    TEXT,
      source_backend     TEXT,
      hit_count          INTEGER NOT NULL DEFAULT 0,
      created_at         INTEGER NOT NULL,
      updated_at         INTEGER NOT NULL
    );
    INSERT INTO workspace_experiences_old SELECT id,project_dir,scope,seat_handle,category,title,detail,paths_json,status,pinned,source_task_id,source_seat_handle,source_model_id,source_backend,hit_count,created_at,updated_at FROM workspace_experiences;
    DROP TABLE workspace_experiences;
    ALTER TABLE workspace_experiences_old RENAME TO workspace_experiences;
  `);
  const colsBefore = (rawDb.prepare('PRAGMA table_info(workspace_experiences)').all() as Array<{ name: string }>).map((r) => r.name);
  assert.equal(colsBefore.includes('repo_key'), false);
  rawDb.close();

  // Reopen with KernelDatabase -> idempotently adds repo_key column & index; accessing cloneA backfills repo_key -> cloneB sees it
  const k2 = await createKernel({ dataDir, dbPath, startMcp: false, adapters: makeFakeAdapters() });
  try {
    const colsAfter = (k2.store.db.prepare('PRAGMA table_info(workspace_experiences)').all() as Array<{ name: string }>).map((r) => r.name);
    assert.equal(colsAfter.includes('repo_key'), true);

    assert.equal(k2.store.experience.getRepoKey(legacyEntry.id), null);
    // Access cloneA -> backfills repo_key on legacy row
    const listA = k2.orchestrator.listExperiences({ projectDir: cloneA });
    assert.deepEqual(listA.entries.map((e) => e.id), [legacyEntry.id]);
    assert.equal(k2.store.experience.getRepoKey(legacyEntry.id), 'repo:github.com/acme/legacymig');

    // Now cloneB (different directory, same normalized remote) finds the backfilled entry via list & FTS5
    const listB = k2.orchestrator.listExperiences({ projectDir: cloneB, query: 'LegacyBackfillNeedle' });
    assert.deepEqual(listB.entries.map((e) => e.id), [legacyEntry.id]);
  } finally {
    await k2.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('repo_key regressions: renameSeat cross-clone isolation, legacy mirror backfill refresh, and origin-changed mirror invalidation', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-exp-repokey-r2-'));
  const dataDir = path.join(base, 'data');
  const cloneA = path.join(base, 'clone-a');
  const cloneB = path.join(base, 'clone-b');
  fs.mkdirSync(dataDir, { recursive: true });
  initGitDir(cloneA, 'https://github.com/Acme/R2Repo.git');
  initGitDir(cloneB, 'git@github.com:acme/r2repo.git');
  clearRepoKeyCache();

  const k = await createKernel({
    dataDir, dbPath: path.join(dataDir, 'kernel.sqlite'), startMcp: false, adapters: makeFakeAdapters(),
    orchestrator: { experienceMirrorEnabled: true },
  });
  try {
    // 1. Cross-clone renameSeat must NOT steal active sibling clone's private seat experiences
    const snapA = await k.orchestrator.createTask({
      title: 'Clone A', projectDir: cloneA,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
    });
    const leadA = snapA.seats[0]!;
    const [alphaA, gammaA] = await hireSeats(k.orchestrator, snapA.task.id, leadA.id, [
      { handle: 'Alpha', access: 'read', backend: 'codex', modelId: 'gpt-5' },
      { handle: 'Gamma', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const alphaPrivate = k.orchestrator.createExperience({
      projectDir: cloneA, scope: 'seat', seatHandle: 'Alpha', category: 'pitfall',
      title: 'Alpha 专属私有坑', detail: 'AlphaPrivateSecretBody',
    });

    const snapB = await k.orchestrator.createTask({
      title: 'Clone B', projectDir: cloneB,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit',
    });
    const leadB = snapB.seats[0]!;
    const [alphaB] = await hireSeats(k.orchestrator, snapB.task.id, leadB.id, [
      { handle: 'Alpha', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    ]);

    // Before rename in B: A's Alpha sees it, A's Gamma does not
    const beforeAlphaA = await k.orchestrator.handleMcpTool({ taskId: snapA.task.id, seatId: alphaA!.id, role: 'member' }, 'experience_get', { ids: [alphaPrivate.id] }) as { entries: Array<{ id: string }> };
    const beforeGammaA = await k.orchestrator.handleMcpTool({ taskId: snapA.task.id, seatId: gammaA!.id, role: 'member' }, 'experience_get', { ids: [alphaPrivate.id] }) as { entries: Array<{ id: string }> };
    assert.deepEqual(beforeAlphaA.entries.map((e) => e.id), [alphaPrivate.id]);
    assert.deepEqual(beforeGammaA.entries, []);

    // Rename Alpha -> Gamma in cloneB
    await k.orchestrator.renameSeat(snapB.task.id, alphaB!.id, 'Gamma');
    const afterAlphaA = await k.orchestrator.handleMcpTool({ taskId: snapA.task.id, seatId: alphaA!.id, role: 'member' }, 'experience_get', { ids: [alphaPrivate.id] }) as { entries: Array<{ id: string }> };
    const afterGammaA = await k.orchestrator.handleMcpTool({ taskId: snapA.task.id, seatId: gammaA!.id, role: 'member' }, 'experience_get', { ids: [alphaPrivate.id] }) as { entries: Array<{ id: string }> };
    assert.deepEqual(afterAlphaA.entries.map((e) => e.id), [alphaPrivate.id]);
    assert.deepEqual(afterGammaA.entries, []);

    // 2. Legacy upgrade: mirror_state with repo_key=NULL and dirty_gen=synced_gen must refresh on first list(B)
    const expA1 = k.orchestrator.createExperience({ projectDir: cloneA, scope: 'shared', category: 'convention', title: '升级前 A1', detail: 'InheritedFromA1' });
    const expB1 = k.orchestrator.createExperience({ projectDir: cloneB, scope: 'shared', category: 'convention', title: '升级前 B1', detail: 'OriginalInB1' });
    // Simulate legacy state for B: strip repo_key from B's rows & mirror_state, rewrite B's mirror to contain only B1, mark clean (dirty_gen = synced_gen)
    const mirrorBPath = path.join(k.orchestrator.experience.getMirrorDir(cloneB), '_shared.md');
    fs.writeFileSync(mirrorBPath, '# old mirror\nOriginalInB1\n', 'utf8');
    k.store.db.prepare('UPDATE workspace_experiences SET repo_key = NULL WHERE id = ?').run(expB1.id);
    k.store.db.prepare('UPDATE experience_mirror_state SET repo_key = NULL, dirty_gen = 1, synced_gen = 1 WHERE project_dir = ?').run(
      k.orchestrator.listExperiences({ projectDir: cloneB }).projectDir.replace(/\/$/, ''),
    );
    // Re-write stale mirror & reset mirror_state to simulate exact pre-access state
    fs.writeFileSync(mirrorBPath, '# old mirror\nOriginalInB1\n', 'utf8');
    k.store.db.prepare('UPDATE experience_mirror_state SET repo_key = NULL, dirty_gen = 1, synced_gen = 1 WHERE project_dir = ?').run(
      fs.realpathSync.native(cloneB),
    );
    const listBAfterUpgrade = k.orchestrator.listExperiences({ projectDir: cloneB });
    assert.equal(listBAfterUpgrade.entries.some((e) => e.id === expA1.id), true);
    const refreshedMirrorB = fs.readFileSync(mirrorBPath, 'utf8');
    assert.match(refreshedMirrorB, /InheritedFromA1/);

    // 3. Origin changed on cloneA: mcpRecord(update) on old entry still invalidates & refreshes cloneB's mirror via entry's original repo_key
    execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/Acme/DifferentRepo.git'], { cwd: cloneA });
    clearRepoKeyCache(cloneA);
    assert.equal(resolveRepoKey(cloneA), 'repo:github.com/acme/differentrepo');
    await k.orchestrator.handleMcpTool({ taskId: snapA.task.id, seatId: leadA.id, role: 'lead' }, 'experience_record', {
      action: 'update', entryId: expA1.id, detail: 'UpdatedAfterOriginSwitchV3',
    });
    const mirrorBAfterOriginSwitch = fs.readFileSync(mirrorBPath, 'utf8');
    assert.match(mirrorBAfterOriginSwitch, /UpdatedAfterOriginSwitchV3/);
  } finally {
    await k.close();
    fs.rmSync(base, { recursive: true, force: true });
  }
});
