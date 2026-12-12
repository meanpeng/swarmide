import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { BoardSeq, ExperienceEntry } from '@swarmide/shared';
import { Store } from '../src/db/store';
import { ExperienceService } from '../src/experience/service';
import { isSimilarTitle } from '../src/experience/similarity';
import { resolveSafeExportDir } from '../src/experience/mirror';
import { flush, hireSeats } from './helpers/flow';
import { experienceFixture, initExperienceRepo } from './helpers/experience';
import { databaseForTest } from './helpers/kernel';

test('experience: CRUD, FTS5 + short CJK/ASCII search, pagination & mirror sync', async (t) => {
  const { k, projectDir, dataDir } = await experienceFixture(t, 'swarmide-exp-crud-');
  const shared = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '统一使用 pnpm workspace 脚本',
    detail: '所有构建与测试统一通过根目录脚本执行。',
    paths: ['./packages/kernel/', 'packages/kernel'],
    pinned: true,
  });
  assert.deepEqual(shared.paths, ['packages/kernel']);
  assert.equal(shared.pinned, true);

  const e1 = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'pitfall',
    title: 'DB 连接需开启 WAL',
    detail: 'SQLite 开启 WAL 模式避免读锁阻塞。',
    paths: ['packages/kernel/src/db'],
  });
  const e2 = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'playbook',
    title: '测试用并发模式',
    detail: '单测使用 --test-concurrency=4 提速。',
  });
  await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '界面开发',
    category: 'preference',
    title: 'UI 保持简洁',
    detail: '避免多余弹窗与视觉噪音。',
  });

  // Pagination + totalCount + hasMore
  const p1 = await k.orchestrator.experience.list({ projectDir, limit: 2, offset: 0 });
  assert.equal(p1.totalCount, 4);
  assert.equal(p1.entries.length, 2);
  assert.equal(p1.hasMore, true);
  assert.equal(p1.entries[0]!.id, shared.id); // pinned first
  const p2 = await k.orchestrator.experience.list({ projectDir, limit: 2, offset: 2 });
  assert.equal(p2.entries.length, 2);
  assert.equal(p2.hasMore, false);
  await assert.rejects(() => k.orchestrator.experience.list({ projectDir, offset: -1 }), /offset/);

  // Short CJK (2 chars), short ASCII (2 chars), and FTS5 (>= 3 chars) search
  assert.equal(
    (await k.orchestrator.experience.list({ projectDir, query: '并发' })).entries.some((e) => e.id === e2.id),
    true,
  );
  assert.equal(
    (await k.orchestrator.experience.list({ projectDir, query: 'DB' })).entries.some((e) => e.id === e1.id),
    true,
  );
  assert.equal(
    (await k.orchestrator.experience.list({ projectDir, query: 'SQLite' })).entries.some((e) => e.id === e1.id),
    true,
  );

  // Update, promote, expire, delete + mirror files kept in app data dir (never in projectDir)
  const upd = await k.orchestrator.experience.update(e1.id, { title: 'SQLite 开启 WAL 与外键', status: 'expired' });
  assert.equal(upd.status, 'expired');
  const promoted = await k.orchestrator.experience.promote(e2.id);
  assert.equal(promoted.scope, 'shared');
  assert.equal(promoted.seatHandle, null);

  const mirrorDir = p1.mirrorDir;
  assert.ok(mirrorDir.startsWith(path.resolve(dataDir)));
  assert.equal(fs.existsSync(path.join(mirrorDir, '_shared.md')), true);
  assert.equal(fs.readdirSync(projectDir).length, 0);

  await k.orchestrator.experience.delete(e1.id);
  assert.throws(() => k.orchestrator.experience.get(e1.id), /不存在/);
});

test('experience: MCP tools, read-only seat write, turn quota, duplicate guard & cross-seat redaction', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-mcp-');
  const [dev, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
  ]);

  // Read-only seat CAN write own seat experience, CANNOT write shared
  const r1 = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'playbook',
    title: '审查先核对 diff 范围',
    detail: '先核对 diffBaseSha 与 reviewedSha。',
  })) as { ok: boolean; entry: ExperienceEntry; boardSeq: BoardSeq };
  assert.equal(r1.ok, true);
  assert.equal(r1.entry.scope, 'seat');
  assert.equal(r1.entry.seatHandle, '代码审查');

  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
      action: 'create',
      scope: 'shared',
      category: 'convention',
      title: '越权公共经验',
      detail: '应被拦截。',
    }),
    /无权直接写入工作区公共经验/,
  );

  // Duplicate detection returns duplicate=true with existing entry
  const dup = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'playbook',
    title: '审查先核对 diff 范围',
    detail: '重复内容。',
  })) as { ok: boolean; duplicate?: boolean; existing?: { id: string } };
  assert.equal(dup.ok, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.existing?.id, r1.entry.id);

  // Search & get increment hitCount and enforce seat isolation
  const searchDev = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_search', {
    query: 'diff',
  })) as { entries: ExperienceEntry[] };
  assert.equal(searchDev.entries.length, 0);
  const getRev = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_get', {
    ids: [r1.entry.id],
  })) as { entries: ExperienceEntry[] };
  assert.equal(getRev.entries[0]?.hitCount, 1);

  // Cross-seat board_read hides other seat's experience_recorded system notice
  const devBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'board_read', { limit: 20 })) as {
    events: Array<{ seq: number }>;
  };
  assert.equal(
    devBoard.events.some((e) => e.seq === r1.boardSeq),
    false,
  );
  const leadBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', { limit: 20 })) as {
    events: Array<{ seq: number }>;
  };
  assert.equal(
    leadBoard.events.some((e) => e.seq === r1.boardSeq),
    true,
  );

  // Lead promotes seat experience & per-turn quota (max 3 writes/turn)
  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_promote', { entryId: r1.entry.id });
  assert.equal(k.orchestrator.experience.get(r1.entry.id).scope, 'shared');
  await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'pitfall',
    title: '限流测试条目一',
    detail: '内容 1',
  });
  await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'pitfall',
    title: '限流测试条目二',
    detail: '内容 2',
  });
  await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'pitfall',
    title: '限流测试条目三',
    detail: '内容 3',
  });
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
      action: 'create',
      category: 'pitfall',
      title: '限流测试条目四',
      detail: '内容 4',
    }),
    /已达上限/,
  );
  assert.ok(((await k.orchestrator.experience.list({ projectDir })).totalCount ?? 0) >= 4);
});

test('experience: expiring is unlimited, lead update has independent quota of 10, while create and member writes keep 3-per-turn cap', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-prune-');
  const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '限流开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const entries = [];
  for (const title of ['旧构建说明', '旧调试备忘', '旧提审约定', '旧交付步骤']) {
    entries.push(
      await k.orchestrator.experience.create({
        projectDir,
        scope: 'shared',
        category: 'convention',
        title,
        detail: '待整理的旧经验。',
      }),
    );
  }
  const record = (args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', args) as Promise<{
      ok: boolean;
      entry: ExperienceEntry;
    }>;
  const expire = async (entry: ExperienceEntry) => {
    assert.equal((await record({ action: 'expire', entryId: entry.id })).entry.status, 'expired');
    assert.equal(k.orchestrator.experience.get(entry.id).status, 'expired');
  };
  await expire(entries[0]!);
  await expire(entries[1]!);

  const draft = { action: 'create', scope: 'shared', category: 'playbook', title: '脚本运行顺序', detail: '先检查类型。' };
  const created = await record(draft);
  assert.equal(created.ok, true);
  assert.equal((await record({ ...draft, title: '依赖安装路径' })).ok, true);
  assert.equal((await record({ ...draft, title: '打包产物核验' })).ok, true);
  await assert.rejects(record({ ...draft, title: '超额写入' }), /已达上限/);

  await expire(entries[2]!);
  await expire(entries[3]!);

  // Lead updates use an independent 10-per-turn quota so bulk cleanup is not blocked by create cap
  for (let i = 1; i <= 10; i++) {
    assert.equal((await record({ action: 'update', entryId: created.entry.id, detail: `集中修订版本 ${i}` })).ok, true);
  }
  await assert.rejects(record({ action: 'update', entryId: created.entry.id, detail: '第 11 次超额更新。' }), /已达上限/);

  // Non-lead member still shares a strict 3-per-turn cap across create + update
  const devRecord = (args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', args) as Promise<{
      ok: boolean;
      entry: ExperienceEntry;
    }>;
  const devCreated = await devRecord({ action: 'create', category: 'pitfall', title: '成员限流一', detail: '内容 1' });
  assert.equal((await devRecord({ action: 'update', entryId: devCreated.entry.id, detail: '内容 1b' })).ok, true);
  assert.equal((await devRecord({ action: 'create', category: 'pitfall', title: '成员限流二', detail: '内容 2' })).ok, true);
  await assert.rejects(devRecord({ action: 'update', entryId: devCreated.entry.id, detail: '第 4 次写入被拒' }), /已达上限/);
});

test('experience: member cannot update or expire a known foreign entry ID', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-owner-');
  const [member] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '代码审查', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const shared = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '公共约定',
    detail: '原公共经验。',
  });
  const otherSeat = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: lead.handle,
    category: 'playbook',
    title: '主控经验',
    detail: '原岗位经验。',
  });
  for (const entry of [shared, otherSeat]) {
    for (const action of ['update', 'expire'] as const) {
      await t.test(`${action} ${entry.scope} entry`, async () => {
        const patch = action === 'update' ? { detail: '尝试覆盖。' } : {};
        await assert.rejects(
          k.orchestrator.handleMcpTool({ taskId, seatId: member!.id, role: 'member' }, 'experience_record', {
            action,
            entryId: entry.id,
            ...patch,
          }),
          /普通成员只能修订或失效本成员经验/,
        );
        assert.deepEqual(k.orchestrator.experience.get(entry.id), entry);
      });
    }
  }
});

test('experience: short resident guidance and on-demand experience inheritance across sessions and renames', async (t) => {
  const { k, adapters, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-inherit-');
  const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'write', backend: 'claude-code', modelId: 'sonnet' },
  ]);
  const entry = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'pitfall',
    title: '旧岗位踩坑',
    detail: '切换模型后仍应继承。',
  });

  const section = await k.orchestrator.experience.buildPromptSection(k.store.tasks.getTask(taskId)!, dev!);
  assert.ok(section);
  assert.match(section, /experience_search/);
  assert.doesNotMatch(section, /旧岗位踩坑/);

  // Switching sessions keeps entries discoverable by member identity without adding them to the prompt.
  await k.orchestrator.setSeatModel(taskId, dev!.id, { backend: 'codex', modelId: 'gpt-5', effort: null });
  const codex = adapters.codex;
  await k.orchestrator.ensureSessionHandle(k.store.tasks.getSeat(taskId, dev!.id)!);
  assert.doesNotMatch(codex.opened.at(-1)!.opts.systemAppend ?? '', /旧岗位踩坑/);
  const opened = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_get', {
    ids: [entry.id],
  })) as { entries: ExperienceEntry[] };
  assert.equal(opened.entries[0]?.id, entry.id);
  assert.equal(opened.entries[0]?.hitCount, 1);

  // Rename changes only display; identity, entry ID, and edit version stay stable
  const version = k.store.experience.getVersion(entry.id);
  const renamed = await k.orchestrator.renameSeat(taskId, dev!.id, '核心引擎');
  assert.equal('migratedExperiences' in renamed, false);
  assert.ok(dev!.memberId);
  assert.equal(renamed.seat.memberId, dev!.memberId);
  assert.equal(k.store.experience.getVersion(entry.id), version);
  assert.equal(k.store.experience.listForMember(dev!.memberId!, 'active')[0]?.id, entry.id);
  assert.equal((await k.orchestrator.experience.list({ projectDir, scope: 'seat', seatHandle: '核心引擎' })).entries.length, 1);
  assert.equal((await k.orchestrator.experience.list({ projectDir, scope: 'seat', seatHandle: '内核开发' })).entries.length, 0);

  // New task in same workspace inherits experiences
  const snap2 = await k.orchestrator.createTask({
    title: '新会话',
    projectDir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const inheritedSeat = snap2.seats.find((s) => s.handle === '核心引擎')!;
  assert.equal(inheritedSeat.memberId, dev!.memberId);
  const inherited = (await k.orchestrator.handleMcpTool(
    { taskId: snap2.task.id, seatId: inheritedSeat.id, role: 'member' },
    'experience_get',
    {
      ids: [entry.id],
    },
  )) as { entries: ExperienceEntry[] };
  assert.equal(inherited.entries[0]?.id, entry.id);
});

test('experience: idempotent undo & post-modification safety guard', async (t) => {
  const { k, taskId, lead } = await experienceFixture(t, 'swarmide-exp-undo-');
  const rec = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
    action: 'create',
    scope: 'shared',
    category: 'convention',
    title: '可撤销条目',
    detail: '初始说明',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };

  // Undo creation deletes entry; second undo is idempotent
  const u1 = await k.orchestrator.experience.undoBoardEvent(taskId, rec.boardSeq);
  assert.equal(u1.undone, true);
  assert.equal(u1.action, 'deleted');
  const u2 = await k.orchestrator.experience.undoBoardEvent(taskId, rec.boardSeq);
  assert.equal(u2.undone, false);
  assert.equal(u2.action, 'already_undone');

  // Update then modify externally -> undo refuses to overwrite newer manual edit
  const rec2 = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
    action: 'create',
    scope: 'shared',
    category: 'convention',
    title: '防覆盖条目',
    detail: 'A',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
  const updB = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
    action: 'update',
    entryId: rec2.entry.id,
    detail: 'B',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
  // ABA cycle (A -> B -> C -> B): UI edits C then back to B -> undoing earlier B must reject with conflict
  await k.orchestrator.experience.update(rec2.entry.id, { detail: 'C' });
  await k.orchestrator.experience.update(rec2.entry.id, { detail: 'B' });
  await assert.rejects(() => k.orchestrator.experience.undoBoardEvent(taskId, updB.boardSeq), /已被修改/);
  assert.equal(k.orchestrator.experience.get(rec2.entry.id).detail, 'B');

  // Reverse-order consecutive undo (create v1 -> update v2 -> update v3 -> undo v3 -> undo v2 -> undo v1) on a fresh seat
  const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '撤销测试', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const c1 = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'convention',
    title: '连续撤销条目',
    detail: 'v1',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
  const c2 = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
    action: 'update',
    entryId: c1.entry.id,
    detail: 'v2',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
  const c3 = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
    action: 'update',
    entryId: c1.entry.id,
    detail: 'v3',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
  assert.equal((await k.orchestrator.experience.undoBoardEvent(taskId, c3.boardSeq)).entry?.detail, 'v2');
  assert.equal((await k.orchestrator.experience.undoBoardEvent(taskId, c2.boardSeq)).entry?.detail, 'v1');
  assert.equal((await k.orchestrator.experience.undoBoardEvent(taskId, c1.boardSeq)).action, 'deleted');

  // Legacy undo row (before_version=0, after_version=0) still falls back to snapshot check
  databaseForTest(k.store)
    .db.prepare('UPDATE experience_undo_log SET before_version = 0, after_version = 0, undone = 0 WHERE task_id = ? AND seq = ?')
    .run(taskId, rec.boardSeq);
  await assert.rejects(() => k.orchestrator.experience.undoBoardEvent(taskId, rec.boardSeq), /已被删除/);
});

test('experience: lossless cleanup, pinned protection & planToken drift guard', async (t) => {
  const { k, projectDir } = await experienceFixture(t, 'swarmide-exp-cleanup-');
  const a = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '发布前先跑全仓 typecheck 与单测',
    detail: '要求 A',
    paths: ['scripts/a.mjs'],
  });
  const b = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '发布前先跑全仓 typecheck 与单测！',
    detail: '要求 B',
    paths: ['scripts/b.mjs'],
  });
  const pinnedDup = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '发布前先跑全仓 typecheck 与单测。',
    detail: '置顶条目不可被删',
    pinned: true,
  });
  const exp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '已过期旧坑',
    detail: '旧内容',
  });
  await k.orchestrator.experience.setStatus(exp.id, 'expired');

  // Dry run produces planToken; mutating afterwards invalidates expectedPlanToken
  const dry = await k.orchestrator.experience.cleanup({ projectDir, dryRun: true });
  assert.equal(dry.mergedCount, 2);
  assert.equal(dry.prunedExpiredCount, 1);
  assert.ok(dry.planToken);

  await k.orchestrator.experience.update(a.id, { detail: '期间发生变更' });
  await assert.rejects(
    () => k.orchestrator.experience.cleanup({ projectDir, dryRun: false, expectedPlanToken: dry.planToken }),
    /整理预览已过期/,
  );

  const freshDry = await k.orchestrator.experience.cleanup({ projectDir, dryRun: true });
  const applied = await k.orchestrator.experience.cleanup({ projectDir, dryRun: false, expectedPlanToken: freshDry.planToken });
  assert.equal(applied.mergedCount, 2);
  assert.equal(applied.prunedExpiredCount, 1);
  // Pinned entry survives and contains merged details & paths losslessly
  const kept = k.orchestrator.experience.get(pinnedDup.id);
  assert.match(kept.detail, /期间发生变更/);
  assert.match(kept.detail, /要求 B/);
  assert.deepEqual(new Set(kept.paths), new Set(['scripts/a.mjs', 'scripts/b.mjs']));
  assert.throws(() => k.orchestrator.experience.get(b.id), /不存在/);
});

test('experience: workspace export safety (traversal, .git, symlink, user-file protection) & mirror recovery', async (t) => {
  const { base, dataDir, projectDir, k } = await experienceFixture(t, 'swarmide-exp-export-');
  await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '导出公共条目',
    detail: '导出正文',
  });
  await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'playbook',
    title: '导出岗位条目',
    detail: '岗位正文',
  });

  // Path traversal & .git blocked
  assert.throws(() => resolveSafeExportDir(projectDir, '../escape'), /非法目录段/);
  assert.throws(() => resolveSafeExportDir(projectDir, '.git/hooks'), /\.git/);
  assert.throws(() => resolveSafeExportDir(projectDir, '/tmp/abs'), /相对路径/);

  // Symlink escaping workspace blocked
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(projectDir, 'link-out'));
  assert.throws(() => resolveSafeExportDir(projectDir, 'link-out/exp'), /符号链接/);

  // Clean export succeeds, writes README + _shared.md + seat md
  const sharedExp = (await k.orchestrator.experience.list({ projectDir, scope: 'shared' })).entries[0]!;
  const res = await k.orchestrator.experience.exportToWorkspace({ projectDir });
  assert.equal(res.exportedEntries, 2);
  const sharedPath = path.join(res.exportDir, '_shared.md');
  assert.ok(fs.existsSync(path.join(res.exportDir, 'README.md')));
  assert.ok(fs.existsSync(sharedPath));

  // User-edited exported file is protected from BOTH re-export overwrite AND stale prune deletion
  fs.appendFileSync(sharedPath, '\n<!-- user note -->\n', 'utf8');
  await assert.rejects(() => k.orchestrator.experience.exportToWorkspace({ projectDir }), /已被人工修改/);
  await k.orchestrator.experience.setStatus(sharedExp.id, 'expired');
  await k.orchestrator.experience.exportToWorkspace({ projectDir });
  assert.equal(fs.existsSync(sharedPath), true);
  assert.match(fs.readFileSync(sharedPath, 'utf8'), /user note/);

  // Legacy array manifest format remains readable for subsequent re-export
  const legacyDir = path.join(projectDir, 'docs-legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'README.md'), '# Legacy\n<!-- swarmide-exported-files: ["_shared.md"] -->\n', 'utf8');
  fs.writeFileSync(path.join(legacyDir, '_shared.md'), '# old\n', 'utf8');
  await k.orchestrator.experience.setStatus(sharedExp.id, 'active');
  assert.equal((await k.orchestrator.experience.exportToWorkspace({ projectDir, targetSubdir: 'docs-legacy' })).exportedEntries, 2);

  // Existing non-SwarmIDE README.md in target dir is protected
  const manualDir = path.join(projectDir, 'docs-manual');
  fs.mkdirSync(manualDir, { recursive: true });
  fs.writeFileSync(path.join(manualDir, 'README.md'), '# Hand-written docs\n', 'utf8');
  await assert.rejects(() => k.orchestrator.experience.exportToWorkspace({ projectDir, targetSubdir: 'docs-manual' }), /非 SwarmIDE 生成/);

  // Mirror write failure marks dirty & reconciles cleanly later
  let shouldFail = true;
  const store = new Store(path.join(dataDir, 'mirror-test.sqlite'));
  const svc = new ExperienceService({
    store,
    dataDir,
    now: () => 1000,
    emit: () => {},
    getActiveTurnKey: () => null,
    syncMirrorFn: () => {
      if (shouldFail) throw new Error('disk full');
      return path.join(dataDir, 'ok');
    },
  });
  await svc.create({ projectDir, scope: 'shared', category: 'pitfall', title: '镜像失败恢复测试', detail: '先失败后补写' });
  assert.equal(store.experience.listMirrorDirtyDirs().length, 1);
  shouldFail = false;
  await svc.reconcilePendingMirrors();
  assert.equal(store.experience.listMirrorDirtyDirs().length, 0);

  // Resident guidance reserves writing for reusable facts.
  const fakeTask = { id: 'tsk_prompt', projectDir } as unknown as Parameters<ExperienceService['buildPromptSection']>[0];
  const leadPrompt =
    (await svc.buildPromptSection(fakeTask, { role: 'lead', access: 'write', handle: '主控' } as unknown as Parameters<
      ExperienceService['buildPromptSection']
    >[1])) ?? '';
  const reviewerPrompt =
    (await svc.buildPromptSection(fakeTask, { role: 'member', access: 'read', handle: '审查官' } as unknown as Parameters<
      ExperienceService['buildPromptSection']
    >[1])) ?? '';
  const workerPrompt =
    (await svc.buildPromptSection(fakeTask, { role: 'member', access: 'write', handle: '后端开发' } as unknown as Parameters<
      ExperienceService['buildPromptSection']
    >[1])) ?? '';
  for (const prompt of [leadPrompt, reviewerPrompt, workerPrompt]) {
    assert.match(prompt, /可复现的返工根因、环境约束或明确的用户偏好/);
    assert.match(prompt, /experience_search.*experience_get/);
  }
  store.close();

  // Similarity sanity
  assert.equal(isSimilarTitle('发布前执行全仓 typecheck', '发布前执行全仓 typecheck！'), true);
  assert.equal(isSimilarTitle('完全不同的主题 A', '另一个毫无关系的条目 B'), false);
  await flush();
});

test('experience: lead can update/expire member seat entries with mirror sync & filter search by task', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-gardener-mcp-');
  const [dev, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
  ]);

  // Pre-existing entry from an older task
  const olderSnap = await k.orchestrator.createTask({
    title: '历史任务',
    projectDir,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'auto_edit',
  });
  const olderTaskId = olderSnap.task.id;
  const oldShared = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '历史任务的公共约定',
    detail: '旧内容',
    sourceTaskId: olderTaskId,
  });
  const oldDev = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'pitfall',
    title: '历史任务的内核坑',
    detail: '旧细节',
    sourceTaskId: olderTaskId,
  });

  // Member creates a seat entry in current task
  const devCreated = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'pitfall',
    title: '成员随手记的草稿坑',
    detail: '原始说明',
  })) as { ok: true; entry: ExperienceEntry };
  const revCreated = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'playbook',
    title: '审查员随手记的草稿',
    detail: '审查细节',
  })) as { ok: true; entry: ExperienceEntry };

  // Lead updates an older shared entry during current task -> should appear in currentTaskOnly search
  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
    action: 'update',
    entryId: oldShared.id,
    detail: '本任务修订后的内容',
  });

  // Lead searches with currentTaskOnly=true (without seatHandle) -> sees shared + all seats touched in this task, excludes untouched oldDev
  const leadCurrent = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
    currentTaskOnly: true,
  })) as { entries: Array<{ id: string }> };
  const leadIds = new Set(leadCurrent.entries.map((e) => e.id));
  assert.equal(leadIds.has(devCreated.entry.id), true);
  assert.equal(leadIds.has(revCreated.entry.id), true);
  assert.equal(leadIds.has(oldShared.id), true);
  assert.equal(leadIds.has(oldDev.id), false);

  // Explicit sourceTaskId filters to that older task
  const olderSearch = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
    sourceTaskId: olderTaskId,
  })) as { entries: Array<{ id: string }> };
  const olderIds = new Set(olderSearch.entries.map((e) => e.id));
  assert.equal(olderIds.has(oldDev.id), true);
  assert.equal(olderIds.has(devCreated.entry.id), false);

  // Member currentTaskOnly search strictly enforces seat isolation (cannot see other seat's entry)
  const devCurrent = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_search', {
    currentTaskOnly: true,
  })) as { entries: Array<{ id: string }> };
  const devIds = new Set(devCurrent.entries.map((e) => e.id));
  assert.equal(devIds.has(devCreated.entry.id), true);
  assert.equal(devIds.has(oldShared.id), true);
  assert.equal(devIds.has(revCreated.entry.id), false);

  // Lead updates member's private seat entry & expires another member's private seat entry, syncing Markdown mirrors
  const mirrorDir = k.orchestrator.experience.getMirrorDir(projectDir);
  const updatedDev = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
    action: 'update',
    entryId: devCreated.entry.id,
    title: '主控润色后的内核暗坑',
    detail: '精炼后的跨任务防坑做法',
  })) as { ok: true; entry: ExperienceEntry };
  assert.equal(updatedDev.ok, true);
  assert.equal(updatedDev.entry.scope, 'seat');
  assert.equal(updatedDev.entry.seatHandle, '内核开发');
  assert.equal(updatedDev.entry.title, '主控润色后的内核暗坑');

  const expiredRev = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
    action: 'expire',
    entryId: revCreated.entry.id,
  })) as { ok: true; entry: ExperienceEntry };
  assert.equal(expiredRev.ok, true);
  assert.equal(expiredRev.entry.status, 'expired');

  // Verify Markdown mirror reflects both lead mutations (update + expired section)
  const mirrorFiles = fs.readdirSync(mirrorDir).filter((f) => f.endsWith('.md'));
  const allMirrorText = mirrorFiles.map((f) => fs.readFileSync(path.join(mirrorDir, f), 'utf8')).join('\n');
  assert.match(allMirrorText, /主控润色后的内核暗坑/);
  assert.doesNotMatch(allMirrorText, /成员随手记的草稿坑/);
  const revMirrorFile = mirrorFiles.find((f) => fs.readFileSync(path.join(mirrorDir, f), 'utf8').includes(revCreated.entry.id));
  assert.ok(revMirrorFile, 'expired seat entry should remain in expired section of mirror');
  const revMirrorText = fs.readFileSync(path.join(mirrorDir, revMirrorFile!), 'utf8');
  assert.match(revMirrorText, /## 已过期[\s\S]*审查员随手记的草稿/);
  assert.ok(revMirrorText.includes(revCreated.entry.id));
});

test('experience: rework prompts and private tool trace redaction without a merge checklist', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-closing-');
  initExperienceRepo(projectDir, 'README.md', '# init\n');
  const [devA, devB, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '开发甲', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '开发乙', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
  ]);

  // Verify tightened reflectionHintIfNeeded wording
  const task = k.store.tasks.getTask(taskId)!;
  const hint = k.orchestrator.experience.reflectionHintIfNeeded(task, '开发甲', '已完成修复') ?? '';
  assert.match(hint, /宁缺毋滥/);
  assert.match(hint, /注释与单测/);

  // Assign devA and devB in parallel
  const asgA = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '开发甲',
    brief: '修改 a.txt',
    checkers: ['代码审查'],
  })) as { assignmentId: string };
  const asgB = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
    title: '测试派活',
    seatHandle: '开发乙',
    brief: '修改 b.txt',
    checkers: ['代码审查'],
  })) as { assignmentId: string };

  // devA submits round 1 -> rejected -> resubmits round 2 (gets tightened hint) -> records experience -> reviewer approves (no duplicate hint!)
  const wtA = k.store.runtime.worktree(taskId, devA!.id)!;
  fs.writeFileSync(path.join(wtA.path, 'a.txt'), 'v1\n', 'utf8');
  const subA1 = (await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asgA.assignmentId,
    summary: 'r1',
  })) as { deliverySha: string; experienceHint?: string };
  assert.equal(subA1.experienceHint, undefined);

  await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'review_verdict', {
    assignmentId: asgA.assignmentId,
    round: 1,
    reviewedSha: subA1.deliverySha,
    verdict: 'changes_requested',
    blockers: [{ file: 'a.txt', line: 1, repro: 'check', why: 'need v2' }],
  });

  fs.writeFileSync(path.join(wtA.path, 'a.txt'), 'v2\n', 'utf8');
  const subA2 = (await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asgA.assignmentId,
    summary: 'r2 fix',
  })) as { deliverySha: string; experienceHint?: string };
  assert.match(subA2.experienceHint ?? '', /宁缺毋滥/);

  // Author records experience before reviewer approves -> reviewer approval must NOT duplicate the hint
  const devAExp = (await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'pitfall',
    title: '跨任务暗坑示例',
    detail: '复现与规避步骤',
  })) as { ok: true; entry: ExperienceEntry };
  const verdictA2 = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'review_verdict', {
    assignmentId: asgA.assignmentId,
    round: 2,
    reviewedSha: subA2.deliverySha,
    verdict: 'approve',
  })) as { experienceHint?: string };
  assert.equal(verdictA2.experienceHint, undefined);

  // Merging devA while devB is still working -> NOT closing yet, so NO gardener hint
  const mergeA = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'accept_and_merge', {
    assignmentId: asgA.assignmentId,
  })) as { status: string; experienceHint?: string };
  assert.equal(mergeA.status, 'merged');
  assert.equal(mergeA.experienceHint, undefined);

  // devB submits round 1 -> clean round-1 approval (no reviewer hint)
  const wtB = k.store.runtime.worktree(taskId, devB!.id)!;
  fs.writeFileSync(path.join(wtB.path, 'b.txt'), 'ok\n', 'utf8');
  const subB1 = (await k.orchestrator.handleMcpTool({ taskId, seatId: devB!.id, role: 'member' }, 'submit_for_review', {
    assignmentId: asgB.assignmentId,
    summary: 'b r1',
  })) as { deliverySha: string };
  const verdictB1 = (await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'review_verdict', {
    assignmentId: asgB.assignmentId,
    round: 1,
    reviewedSha: subB1.deliverySha,
    verdict: 'approve',
  })) as { experienceHint?: string };
  assert.equal(verdictB1.experienceHint, undefined);

  const mergeB = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'accept_and_merge', {
    assignmentId: asgB.assignmentId,
  })) as { status: string };
  assert.equal(mergeB.status, 'merged');
  assert.equal('experienceHint' in mergeB, false);

  // Exercise private experience redaction independently of the merge receipt.
  const privateToolOutput = { status: 'merged', experienceHint: `[${devAExp.entry.id}] ${devAExp.entry.title}` };
  const retiredTextOutput = { status: 'merged', closingChecklist: '常规字段不应再被退役关键词误杀', note: '轻量园丁整理 统一收尾清单' };
  const shimWrapped = { content: [{ type: 'text', text: JSON.stringify(privateToolOutput) }] };
  const traceEv = k.store.board.appendEvent({
    taskId,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: lead.id },
    body: '已合入交付',
    payload: {
      steps: [
        { kind: 'tool', name: 'mcp__swarm__accept_and_merge', title: 'accept_and_merge', output: JSON.stringify(privateToolOutput) },
        { kind: 'tool', name: 'mcp__swarm__accept_and_merge', title: 'accept_and_merge', output: JSON.stringify(shimWrapped) },
        { kind: 'tool', name: 'mcp__swarm__accept_and_merge', title: 'accept_and_merge', output: shimWrapped },
        { kind: 'tool', name: 'accept_and_merge', title: 'accept_and_merge', output: `truncated ${privateToolOutput.experienceHint}` },
        { kind: 'tool', name: 'read_file', title: 'read_file', output: JSON.stringify(retiredTextOutput) },
      ],
    },
    createdAt: Date.now(),
  });
  const devBTrace = (await k.orchestrator.handleMcpTool({ taskId, seatId: devB!.id, role: 'member' }, 'board_read', {
    seqs: [traceEv.seq],
    includeSteps: true,
  })) as { events: Array<{ payload: { steps: Array<{ output: unknown }> } }> };
  const devBSteps = devBTrace.events[0]!.payload.steps;
  for (const idx of [0, 1, 2]) {
    const serialized =
      typeof devBSteps[idx]!.output === 'string' ? (devBSteps[idx]!.output as string) : JSON.stringify(devBSteps[idx]!.output);
    assert.doesNotMatch(serialized, new RegExp(devAExp.entry.id));
    assert.doesNotMatch(serialized, /跨任务暗坑示例/);
    assert.match(serialized, /merged/);
    assert.match(serialized, /经验整理清单受成员作用域保护/);
  }
  assert.doesNotMatch(String(devBSteps[3]!.output), /跨任务暗坑示例/);
  assert.match(String(devBSteps[4]!.output), /轻量园丁整理/);
  assert.match(String(devBSteps[4]!.output), /常规字段不应再被退役关键词误杀/);
  const leadTrace = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', {
    seqs: [traceEv.seq],
    includeSteps: true,
  })) as { events: Array<{ payload: { steps: Array<{ output: unknown }> } }> };
  assert.match(String(leadTrace.events[0]!.payload.steps[1]!.output), /跨任务暗坑示例/);

  // Re-storage via lead's subsequent board_read(includeSteps=true) tool step (MCP shim wrapped) must ALSO be redacted for other members
  const reReadEv = k.store.board.appendEvent({
    taskId,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: lead.id },
    body: '复查了合入记录',
    payload: {
      steps: [
        {
          kind: 'tool',
          name: 'mcp__swarm__board_read',
          title: 'board_read',
          output: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(leadTrace) }] }),
        },
      ],
    },
    createdAt: Date.now(),
  });
  const devBReRead = (await k.orchestrator.handleMcpTool({ taskId, seatId: devB!.id, role: 'member' }, 'board_read', {
    seqs: [reReadEv.seq],
    includeSteps: true,
  })) as { events: Array<{ payload: { steps: Array<{ output: string }> } }> };
  const devBReReadOut = devBReRead.events[0]!.payload.steps[0]!.output;
  assert.doesNotMatch(devBReReadOut, new RegExp(devAExp.entry.id));
  assert.doesNotMatch(devBReReadOut, /跨任务暗坑示例/);
  assert.match(devBReReadOut, /merged/);
  assert.match(devBReReadOut, /经验整理清单受成员作用域保护/);
  const leadReRead = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', {
    seqs: [reReadEv.seq],
    includeSteps: true,
  })) as { events: Array<{ payload: { steps: Array<{ output: string }> } }> };
  assert.match(leadReRead.events[0]!.payload.steps[0]!.output, /跨任务暗坑示例/);
});

test('experience: offline secret redaction & <private> stripping on create/update/mcpRecord & mirror', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-redact-');
  const rawSecret = 'sk-proj-secret1234567890abcdef';
  const rawGh = 'ghp_1234567890abcdef1234567890abcdef1234';
  const rawPass = 'Sup3rS3cr3tPass';

  const created = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: `不要泄漏 <private>内部代号</private> 与 ${rawSecret}`,
    detail: `连接 postgres://admin:${rawPass}@db.local:5432/app 时使用 API_KEY=your-api-key 占位符，禁止写死 ${rawGh}`,
  });
  assert.doesNotMatch(created.title, /内部代号/);
  assert.doesNotMatch(created.title, new RegExp(rawSecret));
  assert.match(created.title, /\[REDACTED\]/);
  assert.match(created.title, /\[REDACTED:API_KEY\]/);
  assert.doesNotMatch(created.detail, new RegExp(rawPass));
  assert.doesNotMatch(created.detail, new RegExp(rawGh));
  assert.match(created.detail, /\[REDACTED:URL_CREDENTIALS\]/);
  assert.match(created.detail, /\[REDACTED:GITHUB_TOKEN\]/);
  assert.match(created.detail, /API_KEY=your-api-key/);

  const updated = await k.orchestrator.experience.update(created.id, {
    detail: 'Bearer live_token_9876543210abcdef 与占位符 TOKEN=<token> SECRET=${ENV} PASSWORD=***',
  });
  assert.doesNotMatch(updated.detail, /live_token_9876543210abcdef/);
  assert.match(updated.detail, /Bearer \[REDACTED:BEARER_TOKEN\]/);
  assert.match(updated.detail, /TOKEN=<token> SECRET=\$\{ENV\} PASSWORD=\*\*\*/);

  const mcpCreated = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
    action: 'create',
    scope: 'shared',
    category: 'convention',
    title: 'MCP 写入脱敏校验',
    detail: '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----\n<private>unclosed secret',
  })) as { ok: true; entry: ExperienceEntry };
  assert.equal(mcpCreated.ok, true);
  assert.doesNotMatch(mcpCreated.entry.detail, /MIIEpAIBAAKCAQEA1234567890/);
  assert.doesNotMatch(mcpCreated.entry.detail, /unclosed secret/);
  assert.match(mcpCreated.entry.detail, /\[REDACTED:PRIVATE_KEY\]/);
  assert.match(mcpCreated.entry.detail, /\[REDACTED\]/);

  // JSON quoted key + escaped quote + quoted numeric/CJK passwords must be redacted across SQLite, FTS5, and Markdown mirror
  const jsonFixture = 'synthAlphaNum987654';
  const escapedSuffix = 'synthTail4299';
  const cjkPass = '口令Pass7788';
  const jsonExp = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: 'JSON 配置脱敏回归',
    detail: `${JSON.stringify({ api_key: jsonFixture, password: `seed"${escapedSuffix}` })} password: "654321" secret: "${cjkPass}" export PASSWORD=258194 token: 4096`,
  });
  assert.doesNotMatch(jsonExp.detail, new RegExp(jsonFixture));
  assert.doesNotMatch(jsonExp.detail, new RegExp(escapedSuffix));
  assert.doesNotMatch(jsonExp.detail, /654321/);
  assert.doesNotMatch(jsonExp.detail, /258194/);
  assert.doesNotMatch(jsonExp.detail, new RegExp(cjkPass));
  assert.match(jsonExp.detail, /token: 4096/);
  assert.match(jsonExp.detail, /\[REDACTED:CREDENTIAL\]/);
  assert.equal((await k.orchestrator.experience.list({ projectDir, query: jsonFixture })).entries.length, 0);
  assert.equal((await k.orchestrator.experience.list({ projectDir, query: escapedSuffix })).entries.length, 0);

  // Verify Markdown mirror contains zero raw secrets
  const mirrorDir = k.orchestrator.experience.getMirrorDir(projectDir);
  const mirrorText = fs.readFileSync(path.join(mirrorDir, '_shared.md'), 'utf8');
  assert.doesNotMatch(mirrorText, new RegExp(rawSecret));
  assert.doesNotMatch(mirrorText, new RegExp(rawGh));
  assert.doesNotMatch(mirrorText, new RegExp(rawPass));
  assert.doesNotMatch(mirrorText, new RegExp(jsonFixture));
  assert.doesNotMatch(mirrorText, new RegExp(escapedSuffix));
  assert.doesNotMatch(mirrorText, /654321/);
  assert.doesNotMatch(mirrorText, /258194/);
  assert.doesNotMatch(mirrorText, new RegExp(cjkPass));
  assert.doesNotMatch(mirrorText, /MIIEpAIBAAKCAQEA1234567890/);
  assert.doesNotMatch(mirrorText, /unclosed secret/);
  assert.match(mirrorText, /\[REDACTED:PRIVATE_KEY\]/);
});

test('experience_search: lead seatHandle="*" scans all members with offset pagination while members stay isolated', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-wildcard-');
  const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '后端开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
  ]);
  const eShared = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'convention',
    title: '公共规范一条',
    detail: '共享内容',
  });
  const eLead = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: lead.handle,
    category: 'playbook',
    title: '主控私有经验',
    detail: '主控内容',
  });
  const eDev = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '后端开发',
    category: 'pitfall',
    title: '开发私有经验',
    detail: '开发内容',
  });
  const eRev = await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '代码审查',
    category: 'pitfall',
    title: '审查私有经验',
    detail: '审查内容',
  });

  // Default lead search without seatHandle still returns shared + lead only
  const leadDefault = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
    scope: 'all',
  })) as {
    entries: Array<{ id: string }>;
    totalCount: number;
    hasMore: boolean;
  };
  assert.deepEqual(new Set(leadDefault.entries.map((e) => e.id)), new Set([eShared.id, eLead.id]));
  assert.equal(leadDefault.totalCount, 2);
  assert.equal(leadDefault.hasMore, false);

  // Lead wildcard seatHandle="*" with scope="seat" returns ALL members' private experiences
  const leadAllSeat = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
    scope: 'seat',
    seatHandle: '*',
  })) as { entries: Array<{ id: string }>; totalCount: number; hasMore: boolean };
  assert.deepEqual(new Set(leadAllSeat.entries.map((e) => e.id)), new Set([eLead.id, eDev.id, eRev.id]));
  assert.equal(leadAllSeat.totalCount, 3);
  assert.equal(leadAllSeat.hasMore, false);

  // Lead wildcard seatHandle="*" with scope="all" + limit/offset paginates cleanly across all 4 entries
  const page1 = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
    scope: 'all',
    seatHandle: '*',
    limit: 2,
    offset: 0,
  })) as { entries: Array<{ id: string }>; totalCount: number; hasMore: boolean };
  const page2 = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
    scope: 'all',
    seatHandle: '*',
    limit: 2,
    offset: 2,
  })) as { entries: Array<{ id: string }>; totalCount: number; hasMore: boolean };
  assert.equal(page1.entries.length, 2);
  assert.equal(page1.totalCount, 4);
  assert.equal(page1.hasMore, true);
  assert.equal(page2.entries.length, 2);
  assert.equal(page2.totalCount, 4);
  assert.equal(page2.hasMore, false);
  assert.deepEqual(new Set([...page1.entries, ...page2.entries].map((e) => e.id)), new Set([eShared.id, eLead.id, eDev.id, eRev.id]));

  // Normal member passing seatHandle="*" MUST NOT bypass seat isolation!
  const devWildcardSeat = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_search', {
    scope: 'seat',
    seatHandle: '*',
  })) as { entries: Array<{ id: string }>; totalCount: number };
  assert.deepEqual(
    devWildcardSeat.entries.map((e) => e.id),
    [eDev.id],
  );
  assert.equal(devWildcardSeat.totalCount, 1);

  const devWildcardAll = (await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_search', {
    scope: 'all',
    seatHandle: '*',
    limit: 1,
    offset: 1,
  })) as { entries: Array<{ id: string }>; totalCount: number; hasMore: boolean };
  assert.equal(devWildcardAll.totalCount, 2);
  assert.equal(devWildcardAll.entries.length, 1);
  assert.equal(devWildcardAll.hasMore, false);
  assert.ok([eShared.id, eDev.id].includes(devWildcardAll.entries[0]!.id as never));
  assert.equal(
    devWildcardAll.entries.some((e) => e.id === eRev.id || e.id === eLead.id),
    false,
  );
});

test('lead can reassign experience scope and seatHandle via experience_record with undo and strict member isolation', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-reassign-');
  const [dev, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    { handle: '代码审查', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
  ]);
  const prop = k.orchestrator.proposeStaffing(taskId, lead.id, '临时侦察测试', [
    {
      handle: '临时侦察',
      access: 'read',
      ephemeral: true,
      charter: { responsibility: '侦察', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      model: { backend: 'claude-code', modelId: 'haiku', effort: null },
      checks: [],
    },
  ]);
  await k.orchestrator.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
  assert.ok(dev && reviewer);

  const leadRec = (args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', args) as Promise<{
      ok: boolean;
      duplicate?: boolean;
      entry?: ExperienceEntry;
      boardSeq?: BoardSeq;
    }>;
  const devRec = (args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool({ taskId, seatId: dev.id, role: 'member' }, 'experience_record', args) as Promise<{
      ok: boolean;
      entry?: ExperienceEntry;
    }>;

  // 1) Lead creates seat experience directly for another member
  const createdForDev = await leadRec({
    action: 'create',
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'pitfall',
    title: '子进程测试环境剥离变量',
    detail: '剥离 NODE_TEST_CONTEXT。',
  });
  assert.equal(createdForDev.ok, true);
  assert.equal(createdForDev.entry!.scope, 'seat');
  assert.equal(createdForDev.entry!.seatHandle, '内核开发');
  assert.equal(createdForDev.entry!.memberId, dev.memberId);

  // 2) Lead demotes shared experience to a specific member, and undo restores shared scope
  const shared = await k.orchestrator.experience.create({
    projectDir,
    scope: 'shared',
    category: 'pitfall',
    title: '单模块检查点底层约束',
    detail: '仅内核检查点适用。',
  });
  await assert.rejects(leadRec({ action: 'update', entryId: shared.id, scope: 'seat' }), /必须指定 seatHandle/);
  await assert.rejects(leadRec({ action: 'update', entryId: shared.id, seatHandle: '内核开发' }), /同时传入 scope="seat"/);
  await assert.rejects(leadRec({ action: 'update', entryId: shared.id, scope: 'shared', seatHandle: '内核开发' }), /不能指定 seatHandle/);
  await assert.rejects(
    leadRec({ action: 'update', entryId: shared.id, scope: 'seat', seatHandle: '不存在成员' }),
    /未在当前任务或工作区花名册中找到成员/,
  );
  await assert.rejects(leadRec({ action: 'update', entryId: shared.id, scope: 'seat', seatHandle: '临时侦察' }), /临时成员/);

  const demoted = await leadRec({ action: 'update', entryId: shared.id, scope: 'seat', seatHandle: '内核开发' });
  assert.equal(demoted.ok, true);
  assert.equal(demoted.entry!.scope, 'seat');
  assert.equal(demoted.entry!.seatHandle, '内核开发');
  assert.equal(demoted.entry!.memberId, dev.memberId);

  const undone = await k.orchestrator.experience.undoBoardEvent(taskId, demoted.boardSeq!);
  assert.equal(undone.undone, true);
  assert.equal(k.orchestrator.experience.get(shared.id).scope, 'shared');
  assert.equal(k.orchestrator.experience.get(shared.id).seatHandle, null);
  assert.equal(k.orchestrator.experience.get(shared.id).memberId, null);

  // 3) Lead moves member experience to reviewer, to lead itself, then back to shared
  const movedToRev = await leadRec({ action: 'update', entryId: createdForDev.entry!.id, seatHandle: '代码审查' });
  assert.equal(movedToRev.entry!.scope, 'seat');
  assert.equal(movedToRev.entry!.seatHandle, '代码审查');
  assert.equal(movedToRev.entry!.memberId, reviewer.memberId);

  const movedToLead = await leadRec({ action: 'update', entryId: createdForDev.entry!.id, seatHandle: lead.handle });
  assert.equal(movedToLead.entry!.scope, 'seat');
  assert.equal(movedToLead.entry!.seatHandle, lead.handle);
  assert.equal(movedToLead.entry!.memberId, lead.memberId ?? null);

  const promotedViaUpdate = await leadRec({ action: 'update', entryId: createdForDev.entry!.id, scope: 'shared' });
  assert.equal(promotedViaUpdate.entry!.scope, 'shared');
  assert.equal(promotedViaUpdate.entry!.seatHandle, null);
  assert.equal(promotedViaUpdate.entry!.memberId, null);

  // 4) Duplicate title check runs in target scope when reassigning
  await k.orchestrator.experience.create({
    projectDir,
    scope: 'seat',
    seatHandle: '内核开发',
    category: 'pitfall',
    title: '单模块检查点底层约束',
    detail: '目标区已有同名条目。',
  });
  const dupMove = await leadRec({ action: 'update', entryId: shared.id, scope: 'seat', seatHandle: '内核开发' });
  assert.equal(dupMove.ok, false);
  assert.equal(dupMove.duplicate, true);

  // 5) Non-lead member cannot create for another seat or change scope/seatHandle
  await assert.rejects(
    devRec({
      action: 'create',
      scope: 'seat',
      seatHandle: '代码审查',
      category: 'pitfall',
      title: '越权代写',
      detail: '应被拒绝。',
    }),
    /无权代其他成员/,
  );
  const own = await devRec({ action: 'create', category: 'pitfall', title: '开发自有经验', detail: '内容。' });
  await assert.rejects(devRec({ action: 'update', entryId: own.entry!.id, scope: 'shared' }), /无权修改经验作用域或归属成员/);
  await assert.rejects(devRec({ action: 'update', entryId: own.entry!.id, seatHandle: '代码审查' }), /无权修改经验作用域或归属成员/);
});

test('directory experience stays private to maintainer review until approved', async (t) => {
  const { k, taskId, lead, projectDir } = await experienceFixture(t, 'swarmide-exp-approval-');
  const ctx = { taskId, seatId: lead.id, role: 'lead' as const };
  const tool = (name: string, args: Record<string, unknown>) => k.orchestrator.handleMcpTool(ctx, name, args);
  const { entry } = (await tool('experience_record', {
    action: 'create',
    scope: 'shared',
    category: 'convention',
    title: '内核目录的测试约定',
    detail: '使用对应模块的隔离测试。',
    paths: ['packages/kernel'],
  })) as { entry: ExperienceEntry };
  assert.equal(entry.status, 'pending');
  assert.equal(entry.sourceTaskId, taskId);
  assert.equal(entry.sourceSeatHandle, lead.handle);
  assert.equal(entry.sourceModelId, lead.model.modelId);
  assert.deepEqual(
    (await k.orchestrator.experience.list({ projectDir, status: 'pending' })).entries.map((e) => e.id),
    [entry.id],
  );
  assert.deepEqual(await tool('experience_get', { ids: [entry.id] }), { entries: [] });
  assert.deepEqual(await tool('experience_search', { includeExpired: true }), { entries: [], totalCount: 0, hasMore: false });
  assert.deepEqual(k.store.experience.listActiveVisibleWithPaths(entry.projectDir, lead.handle), []);
  await assert.rejects(tool('experience_record', { action: 'expire', entryId: entry.id }), /维护者/);
  await assert.rejects(tool('experience_promote', { entryId: entry.id }), /维护者/);

  const approved = await k.rpc.call('experience/setStatus', { id: entry.id, status: 'active' });
  assert.equal(approved.status, 'active');
  assert.deepEqual(
    k.store.experience.listActiveVisibleWithPaths(entry.projectDir, lead.handle).map((e) => e.id),
    [entry.id],
  );
  const { mirrorDir } = await k.orchestrator.experience.list({ projectDir });
  assert.match(fs.readFileSync(path.join(mirrorDir, '_shared.md'), 'utf8'), /内核目录的测试约定/);
  await assert.rejects(tool('experience_record', { action: 'update', entryId: entry.id, paths: [] }), /维护者/);
});

test('experience: board_read authorizes experience_recorded notices by stable memberId across renames and handle reuse', async (t) => {
  const { k, taskId, lead } = await experienceFixture(t, 'swarmide-exp-board-auth-');
  const [devA] = await hireSeats(k.orchestrator, taskId, lead.id, [{ handle: '前端', access: 'read', backend: 'codex', modelId: 'gpt-5' }]);
  assert.ok(devA?.memberId);

  const rec = (await k.orchestrator.handleMcpTool({ taskId, seatId: devA.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'pitfall',
    title: '私有经验标题不可跨成员泄露',
    detail: '仅本成员与主控可见。',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
  const stored = k.store.board.getEvent(taskId, rec.boardSeq)!;
  const storedPayload = stored.payload as Record<string, unknown>;
  assert.equal(storedPayload.memberId, devA.memberId);
  assert.equal('before' in storedPayload, false);

  // Rename devA ('前端' -> '界面') and hire a new permanent member reusing the old handle '前端'.
  await k.orchestrator.renameSeat(taskId, devA.id, '界面');
  const [devB] = await hireSeats(k.orchestrator, taskId, lead.id, [{ handle: '前端', access: 'read', backend: 'codex', modelId: 'gpt-5' }]);
  assert.ok(devB?.memberId);
  assert.notEqual(devB.memberId, devA.memberId);

  // devA (renamed) MUST still see its own earlier experience_recorded notice.
  const devABoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: devA.id, role: 'member' }, 'board_read', {
    seqs: [rec.boardSeq],
  })) as { events: Array<{ seq: number; body: string }> };
  assert.deepEqual(
    devABoard.events.map((e) => e.seq),
    [rec.boardSeq],
  );

  // devB (reusing the old handle) MUST NOT see devA's earlier notice or title.
  const devBBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: devB.id, role: 'member' }, 'board_read', {
    seqs: [rec.boardSeq],
  })) as { events: Array<{ seq: number; body: string }> };
  assert.deepEqual(devBBoard.events, []);
  const devBRecent = (await k.orchestrator.handleMcpTool({ taskId, seatId: devB.id, role: 'member' }, 'board_read', {
    limit: 50,
  })) as { events: Array<{ seq: number; body: string }> };
  assert.equal(
    devBRecent.events.some((e) => e.seq === rec.boardSeq || e.body.includes('私有经验标题不可跨成员泄露')),
    false,
  );

  // Lead still sees the notice.
  const leadBoard = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', {
    seqs: [rec.boardSeq],
  })) as { events: Array<{ seq: number }> };
  assert.deepEqual(
    leadBoard.events.map((e) => e.seq),
    [rec.boardSeq],
  );
});

test('experience: summary relay and cross-seat board_read tool steps never leak another seat private experience_recorded', async (t) => {
  const { k, adapters, taskId, lead } = await experienceFixture(t, 'swarmide-exp-relay-trace-');
  const [devA, devB] = await hireSeats(k.orchestrator, taskId, lead.id, [
    { handle: '成员甲', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    { handle: '成员乙', access: 'read', backend: 'claude-code', modelId: 'sonnet' },
  ]);
  const rec = (await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'experience_record', {
    action: 'create',
    category: 'pitfall',
    title: '绝密私有标题不可经接力或步骤泄露',
    detail: '私有详情。',
  })) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };

  // 1) Cross-seat board_read tool steps (intact MCP-shim JSON and truncated non-JSON) must redact devA's private notice for devB.
  const leadBoardRead = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', {
    seqs: [rec.boardSeq],
  })) as { events: Array<{ seq: number; body: string; payload: Record<string, unknown> }> };
  const intactJson = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(leadBoardRead) }] });
  const truncatedJson = `${JSON.stringify(leadBoardRead).slice(0, 160)}… {"truncated":true,"originalBytes":5000}`;
  const stepEv = k.store.board.appendEvent({
    taskId,
    kind: 'agent_message',
    from: { kind: 'seat', seatId: lead.id },
    body: '已查看看板',
    payload: {
      steps: [
        { kind: 'tool', name: 'mcp__swarm__board_read', title: 'board_read', output: intactJson },
        { kind: 'tool', name: 'mcp__swarm__board_read', title: 'board_read', output: truncatedJson },
      ],
    },
    createdAt: Date.now(),
  });

  const devBRead = (await k.orchestrator.handleMcpTool({ taskId, seatId: devB!.id, role: 'member' }, 'board_read', {
    seqs: [stepEv.seq],
    includeSteps: true,
  })) as { events: Array<{ payload: { steps: Array<{ output: string }> } }> };
  for (const step of devBRead.events[0]!.payload.steps) {
    assert.doesNotMatch(step.output, /绝密私有标题/);
    assert.doesNotMatch(step.output, new RegExp(rec.entry.id));
  }

  // Owner (devA) still sees its own intact private event in lead's board_read step; lead sees both intact and truncated.
  const devARead = (await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'board_read', {
    seqs: [stepEv.seq],
    includeSteps: true,
  })) as { events: Array<{ payload: { steps: Array<{ output: string }> } }> };
  assert.match(devARead.events[0]!.payload.steps[0]!.output, /绝密私有标题不可经接力或步骤泄露/);
  assert.doesNotMatch(devARead.events[0]!.payload.steps[1]!.output, /绝密私有标题/);
  const leadRead = (await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', {
    seqs: [stepEv.seq],
    includeSteps: true,
  })) as { events: Array<{ payload: { steps: Array<{ output: string }> } }> };
  assert.match(leadRead.events[0]!.payload.steps[0]!.output, /绝密私有标题不可经接力或步骤泄露/);
  assert.match(leadRead.events[0]!.payload.steps[1]!.output, /绝密私有标题不可经接力或步骤泄露/);

  // 2) Summary relay on restore_failed must filter recent board events for the receiving seat (devB never receives devA's private title).
  const claude = adapters['claude-code'];
  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_post', { to: ['成员乙'], text: '第一轮任务进展' });
  await new Promise((r) => setTimeout(r, 80));
  const firstSession = k.store.tasks.getSeat(taskId, devB!.id)!.currentSessionId!;
  assert.ok(firstSession);
  await k.orchestrator.sessions.closeSession(firstSession);
  const origOpen = claude.open.bind(claude);
  let failOnce = true;
  claude.open = async (opts) => {
    if (opts.resumeNativeId && failOnce) {
      failOnce = false;
      throw new Error('simulated resume failure');
    }
    return origOpen(opts);
  };
  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_post', { silent: true, text: '其他岗位的无关流水' });
  await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_post', { to: ['成员乙'], text: '第二轮继续推进' });
  await new Promise((r) => setTimeout(r, 120));
  const relayPrompt = claude.sent.at(-1)?.input.text ?? '';
  assert.equal(relayPrompt.split('第二轮继续推进').length, 2);
  assert.match(relayPrompt, /摘要接力包/);
  assert.match(relayPrompt, /第一轮任务进展/);
  assert.doesNotMatch(relayPrompt, /其他岗位的无关流水/);
  assert.doesNotMatch(relayPrompt, /绝密私有标题不可经接力或步骤泄露/);
});
