import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EXPERIENCE_LIMITS, type BoardSeq, type ExperienceEntry, type Seat, type TaskId } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { Store } from '../src/db/store';
import { ExperienceService } from '../src/experience/service';
import { isSimilarTitle } from '../src/experience/similarity';
import { resolveSafeExportDir } from '../src/experience/mirror';
import { FlowAdapter, flush, hireSeats, makeFakeAdapters } from './helpers/flow';

function mkDirs(prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(base, 'data'), projectDir = path.join(base, 'repo');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  return { base, dataDir, projectDir, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

async function setupKernel(prefix: string, extraOpts: { mirrorEnabled?: boolean } = {}) {
  const dirs = mkDirs(prefix);
  const adapters = makeFakeAdapters();
  const k = await createKernel({
    dataDir: dirs.dataDir, dbPath: path.join(dirs.dataDir, 'kernel.sqlite'), startMcp: false, adapters,
    orchestrator: { experienceMirrorEnabled: extraOpts.mirrorEnabled ?? true },
  });
  const snap = await k.orchestrator.createTask({ title: '经验测试', projectDir: dirs.projectDir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
  const lead = snap.seats[0]!;
  return { ...dirs, k, adapters, taskId: snap.task.id, lead, closeAll: async () => { await k.close(); dirs.cleanup(); } };
}

test('experience: CRUD, FTS5 + short CJK/ASCII search, pagination & mirror sync', async () => {
  const { k, projectDir, dataDir, closeAll } = await setupKernel('swarmide-exp-crud-');
  try {
    const shared = k.orchestrator.createExperience({
      projectDir, scope: 'shared', category: 'convention', title: '统一使用 pnpm workspace 脚本',
      detail: '所有构建与测试统一通过根目录脚本执行。', paths: ['./packages/kernel/', 'packages/kernel'], pinned: true,
    });
    assert.deepEqual(shared.paths, ['packages/kernel']);
    assert.equal(shared.pinned, true);

    const e1 = k.orchestrator.createExperience({ projectDir, scope: 'seat', seatHandle: '内核开发', category: 'pitfall', title: 'DB 连接需开启 WAL', detail: 'SQLite 开启 WAL 模式避免读锁阻塞。', paths: ['packages/kernel/src/db'] });
    const e2 = k.orchestrator.createExperience({ projectDir, scope: 'seat', seatHandle: '内核开发', category: 'playbook', title: '测试用并发模式', detail: '单测使用 --test-concurrency=4 提速。' });
    k.orchestrator.createExperience({ projectDir, scope: 'seat', seatHandle: '界面开发', category: 'preference', title: 'UI 保持简洁', detail: '避免多余弹窗与视觉噪音。' });

    // Pagination + totalCount + hasMore
    const p1 = k.orchestrator.listExperiences({ projectDir, limit: 2, offset: 0 });
    assert.equal(p1.totalCount, 4);
    assert.equal(p1.entries.length, 2);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.entries[0]!.id, shared.id); // pinned first
    const p2 = k.orchestrator.listExperiences({ projectDir, limit: 2, offset: 2 });
    assert.equal(p2.entries.length, 2);
    assert.equal(p2.hasMore, false);
    assert.throws(() => k.orchestrator.listExperiences({ projectDir, offset: -1 }), /offset/);

    // Short CJK (2 chars), short ASCII (2 chars), and FTS5 (>= 3 chars) search
    assert.equal(k.orchestrator.listExperiences({ projectDir, query: '并发' }).entries.some((e) => e.id === e2.id), true);
    assert.equal(k.orchestrator.listExperiences({ projectDir, query: 'DB' }).entries.some((e) => e.id === e1.id), true);
    assert.equal(k.orchestrator.listExperiences({ projectDir, query: 'SQLite' }).entries.some((e) => e.id === e1.id), true);

    // Update, promote, expire, delete + mirror files kept in app data dir (never in projectDir)
    const upd = k.orchestrator.updateExperience(e1.id, { title: 'SQLite 开启 WAL 与外键', status: 'expired' });
    assert.equal(upd.status, 'expired');
    const promoted = k.orchestrator.promoteExperience(e2.id);
    assert.equal(promoted.scope, 'shared');
    assert.equal(promoted.seatHandle, null);

    const mirrorDir = p1.mirrorDir;
    assert.ok(mirrorDir.startsWith(path.resolve(dataDir)));
    assert.equal(fs.existsSync(path.join(mirrorDir, '_shared.md')), true);
    assert.equal(fs.readdirSync(projectDir).length, 0);

    k.orchestrator.deleteExperience(e1.id);
    assert.throws(() => k.orchestrator.getExperience(e1.id), /不存在/);
  } finally { await closeAll(); }
});

test('experience: MCP tools, read-only seat write, turn quota, duplicate guard & cross-seat redaction', async () => {
  const { k, taskId, lead, projectDir, closeAll } = await setupKernel('swarmide-exp-mcp-');
  try {
    const [dev, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
    ]);

    // Read-only seat CAN write own seat experience, CANNOT write shared
    const r1 = await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
      action: 'create', category: 'playbook', title: '审查先核对 diff 范围', detail: '先核对 diffBaseSha 与 reviewedSha。',
    }) as { ok: boolean; entry: ExperienceEntry; boardSeq: BoardSeq };
    assert.equal(r1.ok, true);
    assert.equal(r1.entry.scope, 'seat');
    assert.equal(r1.entry.seatHandle, '代码审查');

    await assert.rejects(
      k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
        action: 'create', scope: 'shared', category: 'convention', title: '越权公共经验', detail: '应被拦截。',
      }),
      /无权直接写入工作区公共经验/,
    );

    // Duplicate detection returns duplicate=true with existing entry
    const dup = await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
      action: 'create', category: 'playbook', title: '审查先核对 diff 范围', detail: '重复内容。',
    }) as { ok: boolean; duplicate?: boolean; existing?: { id: string } };
    assert.equal(dup.ok, false);
    assert.equal(dup.duplicate, true);
    assert.equal(dup.existing?.id, r1.entry.id);

    // Search & get increment hitCount and enforce seat isolation
    const searchDev = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_search', { query: 'diff' }) as { entries: ExperienceEntry[] };
    assert.equal(searchDev.entries.length, 0);
    const getRev = await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_get', { ids: [r1.entry.id] }) as { entries: ExperienceEntry[] };
    assert.equal(getRev.entries[0]?.hitCount, 1);

    // Cross-seat board_read hides other seat's experience_recorded system notice
    const devBoard = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'board_read', { limit: 20 }) as { events: Array<{ seq: number }> };
    assert.equal(devBoard.events.some((e) => e.seq === r1.boardSeq), false);
    const leadBoard = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', { limit: 20 }) as { events: Array<{ seq: number }> };
    assert.equal(leadBoard.events.some((e) => e.seq === r1.boardSeq), true);

    // Lead promotes seat experience & per-turn quota (max 3 writes/turn)
    await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_promote', { entryId: r1.entry.id });
    assert.equal(k.orchestrator.getExperience(r1.entry.id).scope, 'shared');
    await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', { action: 'create', category: 'pitfall', title: '限流测试条目一', detail: '内容 1' });
    await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', { action: 'create', category: 'pitfall', title: '限流测试条目二', detail: '内容 2' });
    await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', { action: 'create', category: 'pitfall', title: '限流测试条目三', detail: '内容 3' });
    await assert.rejects(
      k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', { action: 'create', category: 'pitfall', title: '限流测试条目四', detail: '内容 4' }),
      /已达上限/,
    );
    assert.ok((k.orchestrator.listExperiences({ projectDir }).totalCount ?? 0) >= 4);
  } finally { await closeAll(); }
});

test('experience: member cannot update or expire a known foreign entry ID', async (t) => {
  const { k, taskId, lead, projectDir, closeAll } = await setupKernel('swarmide-exp-owner-');
  try {
    const [member] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '代码审查', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const shared = k.orchestrator.createExperience({
      projectDir, scope: 'shared', category: 'convention', title: '公共约定', detail: '原公共经验。',
    });
    const otherSeat = k.orchestrator.createExperience({
      projectDir, scope: 'seat', seatHandle: lead.handle,
      category: 'playbook', title: '主控经验', detail: '原岗位经验。',
    });
    for (const entry of [shared, otherSeat]) {
      for (const action of ['update', 'expire'] as const) {
        await t.test(`${action} ${entry.scope} entry`, async () => {
          const patch = action === 'update' ? { detail: '尝试覆盖。' } : {};
          await assert.rejects(
            k.orchestrator.handleMcpTool({ taskId, seatId: member!.id, role: 'member' }, 'experience_record', {
              action, entryId: entry.id, ...patch,
            }),
            /普通成员只能修订或失效本岗位经验/,
          );
          assert.deepEqual(k.orchestrator.getExperience(entry.id), entry);
        });
      }
    }
  } finally { await closeAll(); }
});

test('experience: prompt injection truncation, cross-session/model-switch/rename inheritance', async () => {
  const { k, adapters, taskId, lead, projectDir, closeAll } = await setupKernel('swarmide-exp-inherit-');
  try {
    const totalShared = EXPERIENCE_LIMITS.SHARED_PROMPT_LIMIT + 3;
    for (let i = 1; i <= totalShared; i++) {
      k.orchestrator.createExperience({ projectDir, scope: 'shared', category: 'convention', title: `公共约定 #${i}`, detail: `细节 ${i}` });
    }
    const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [{ handle: '内核开发', access: 'write', backend: 'claude-code', modelId: 'sonnet' }]);
    k.orchestrator.createExperience({ projectDir, scope: 'seat', seatHandle: '内核开发', category: 'pitfall', title: '旧岗位踩坑', detail: '切换模型后仍应继承。' });

    const section = k.orchestrator.experience.buildPromptSection(k.store.getTask(taskId)!, dev!);
    assert.ok(section);
    assert.match(section, new RegExp(`工作区公共经验（展示 ${EXPERIENCE_LIMITS.SHARED_PROMPT_LIMIT}/${totalShared} 条）`));
    assert.match(section, /另有 3 条公共经验未展开/);
    assert.match(section, /本岗位「内核开发」经验（展示 1\/1 条）/);

    // Switch model on seat -> session opens with experience injected
    await k.orchestrator.setSeatModel(taskId, dev!.id, { backend: 'codex', modelId: 'gpt-5', effort: null });
    const codex = adapters.codex as FlowAdapter;
    await k.orchestrator.ensureSessionHandle(k.store.getSeat(taskId, dev!.id)!);
    assert.match(codex.opened.at(-1)!.opts.systemAppend ?? '', /旧岗位踩坑/);

    // In-place rename migrates seat experiences to new handle
    const renamed = await k.orchestrator.renameSeat(taskId, dev!.id, '核心引擎');
    assert.equal(renamed.migratedExperiences, 1);
    assert.equal(k.orchestrator.listExperiences({ projectDir, scope: 'seat', seatHandle: '核心引擎' }).entries.length, 1);
    assert.equal(k.orchestrator.listExperiences({ projectDir, scope: 'seat', seatHandle: '内核开发' }).entries.length, 0);

    // New task in same workspace inherits experiences
    const snap2 = await k.orchestrator.createTask({ title: '新会话', projectDir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const inheritedSeat = snap2.seats.find((s) => s.handle === '核心引擎')!;
    assert.match(k.orchestrator.experience.buildPromptSection(snap2.task, inheritedSeat) ?? '', /旧岗位踩坑/);
  } finally { await closeAll(); }
});

test('experience: idempotent undo & post-modification safety guard', async () => {
  const { k, taskId, lead, closeAll } = await setupKernel('swarmide-exp-undo-');
  try {
    const rec = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'create', scope: 'shared', category: 'convention', title: '可撤销条目', detail: '初始说明',
    }) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };

    // Undo creation deletes entry; second undo is idempotent
    const u1 = k.orchestrator.undoExperience(taskId, rec.boardSeq);
    assert.equal(u1.undone, true);
    assert.equal(u1.action, 'deleted');
    const u2 = k.orchestrator.undoExperience(taskId, rec.boardSeq);
    assert.equal(u2.undone, false);
    assert.equal(u2.action, 'already_undone');

    // Update then modify externally -> undo refuses to overwrite newer manual edit
    const rec2 = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'create', scope: 'shared', category: 'convention', title: '防覆盖条目', detail: 'A',
    }) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
    const updB = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'update', entryId: rec2.entry.id, detail: 'B',
    }) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
    // ABA cycle (A -> B -> C -> B): UI edits C then back to B -> undoing earlier B must reject with conflict
    k.orchestrator.updateExperience(rec2.entry.id, { detail: 'C' });
    k.orchestrator.updateExperience(rec2.entry.id, { detail: 'B' });
    assert.throws(() => k.orchestrator.undoExperience(taskId, updB.boardSeq), /已被修改/);
    assert.equal(k.orchestrator.getExperience(rec2.entry.id).detail, 'B');

    // Reverse-order consecutive undo (create v1 -> update v2 -> update v3 -> undo v3 -> undo v2 -> undo v1) on a fresh seat
    const [dev] = await hireSeats(k.orchestrator, taskId, lead.id, [{ handle: '撤销测试', access: 'read', backend: 'codex', modelId: 'gpt-5' }]);
    const c1 = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
      action: 'create', category: 'convention', title: '连续撤销条目', detail: 'v1',
    }) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
    const c2 = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
      action: 'update', entryId: c1.entry.id, detail: 'v2',
    }) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
    const c3 = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
      action: 'update', entryId: c1.entry.id, detail: 'v3',
    }) as { ok: true; entry: ExperienceEntry; boardSeq: BoardSeq };
    assert.equal(k.orchestrator.undoExperience(taskId, c3.boardSeq).entry?.detail, 'v2');
    assert.equal(k.orchestrator.undoExperience(taskId, c2.boardSeq).entry?.detail, 'v1');
    assert.equal(k.orchestrator.undoExperience(taskId, c1.boardSeq).action, 'deleted');

    // Legacy undo row (before_version=0, after_version=0) still falls back to snapshot check
    k.store.db.prepare('UPDATE experience_undo_log SET before_version = 0, after_version = 0, undone = 0 WHERE task_id = ? AND seq = ?').run(taskId, rec.boardSeq);
    k.store.db.prepare("UPDATE board_events SET payload_json = json_set(payload_json, '$.undone', json('false')) WHERE task_id = ? AND seq = ?").run(taskId, rec.boardSeq);
    assert.throws(() => k.orchestrator.undoExperience(taskId, rec.boardSeq), /已被删除/);
  } finally { await closeAll(); }
});

test('experience: lossless cleanup, pinned protection & planToken drift guard', async () => {
  const { k, projectDir, closeAll } = await setupKernel('swarmide-exp-cleanup-');
  try {
    const a = k.orchestrator.createExperience({ projectDir, scope: 'shared', category: 'convention', title: '发布前先跑全仓 typecheck 与单测', detail: '要求 A', paths: ['scripts/a.mjs'] });
    const b = k.orchestrator.createExperience({ projectDir, scope: 'shared', category: 'convention', title: '发布前先跑全仓 typecheck 与单测！', detail: '要求 B', paths: ['scripts/b.mjs'] });
    const pinnedDup = k.orchestrator.createExperience({ projectDir, scope: 'shared', category: 'convention', title: '发布前先跑全仓 typecheck 与单测。', detail: '置顶条目不可被删', pinned: true });
    const exp = k.orchestrator.createExperience({ projectDir, scope: 'shared', category: 'pitfall', title: '已过期旧坑', detail: '旧内容' });
    k.orchestrator.setExperienceStatus(exp.id, 'expired');

    // Dry run produces planToken; mutating afterwards invalidates expectedPlanToken
    const dry = k.orchestrator.cleanupExperiences({ projectDir, dryRun: true });
    assert.equal(dry.mergedCount, 2);
    assert.equal(dry.prunedExpiredCount, 1);
    assert.ok(dry.planToken);

    k.orchestrator.updateExperience(a.id, { detail: '期间发生变更' });
    assert.throws(() => k.orchestrator.cleanupExperiences({ projectDir, dryRun: false, expectedPlanToken: dry.planToken }), /整理预览已过期/);

    const freshDry = k.orchestrator.cleanupExperiences({ projectDir, dryRun: true });
    const applied = k.orchestrator.cleanupExperiences({ projectDir, dryRun: false, expectedPlanToken: freshDry.planToken });
    assert.equal(applied.mergedCount, 2);
    assert.equal(applied.prunedExpiredCount, 1);
    // Pinned entry survives and contains merged details & paths losslessly
    const kept = k.orchestrator.getExperience(pinnedDup.id);
    assert.match(kept.detail, /期间发生变更/);
    assert.match(kept.detail, /要求 B/);
    assert.deepEqual(new Set(kept.paths), new Set(['scripts/a.mjs', 'scripts/b.mjs']));
    assert.throws(() => k.orchestrator.getExperience(b.id), /不存在/);
  } finally { await closeAll(); }
});

test('experience: workspace export safety (traversal, .git, symlink, user-file protection) & mirror recovery', async () => {
  const { base, dataDir, projectDir, k, closeAll } = await setupKernel('swarmide-exp-export-');
  try {
    k.orchestrator.createExperience({ projectDir, scope: 'shared', category: 'convention', title: '导出公共条目', detail: '导出正文' });
    k.orchestrator.createExperience({ projectDir, scope: 'seat', seatHandle: '内核开发', category: 'playbook', title: '导出岗位条目', detail: '岗位正文' });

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
    const sharedExp = k.orchestrator.listExperiences({ projectDir, scope: 'shared' }).entries[0]!;
    const res = k.orchestrator.exportExperiences({ projectDir });
    assert.equal(res.exportedEntries, 2);
    const sharedPath = path.join(res.exportDir, '_shared.md');
    assert.ok(fs.existsSync(path.join(res.exportDir, 'README.md')));
    assert.ok(fs.existsSync(sharedPath));

    // User-edited exported file is protected from BOTH re-export overwrite AND stale prune deletion
    fs.appendFileSync(sharedPath, '\n<!-- user note -->\n', 'utf8');
    assert.throws(() => k.orchestrator.exportExperiences({ projectDir }), /已被人工修改/);
    k.orchestrator.setExperienceStatus(sharedExp.id, 'expired');
    k.orchestrator.exportExperiences({ projectDir });
    assert.equal(fs.existsSync(sharedPath), true);
    assert.match(fs.readFileSync(sharedPath, 'utf8'), /user note/);

    // Legacy array manifest format remains readable for subsequent re-export
    const legacyDir = path.join(projectDir, 'docs-legacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'README.md'), '# Legacy\n<!-- swarmide-exported-files: ["_shared.md"] -->\n', 'utf8');
    fs.writeFileSync(path.join(legacyDir, '_shared.md'), '# old\n', 'utf8');
    k.orchestrator.setExperienceStatus(sharedExp.id, 'active');
    assert.equal(k.orchestrator.exportExperiences({ projectDir, targetSubdir: 'docs-legacy' }).exportedEntries, 2);

    // Existing non-SwarmIDE README.md in target dir is protected
    const manualDir = path.join(projectDir, 'docs-manual');
    fs.mkdirSync(manualDir, { recursive: true });
    fs.writeFileSync(path.join(manualDir, 'README.md'), '# Hand-written docs\n', 'utf8');
    assert.throws(() => k.orchestrator.exportExperiences({ projectDir, targetSubdir: 'docs-manual' }), /非 SwarmIDE 生成/);

    // Mirror write failure marks dirty & reconciles cleanly later
    let shouldFail = true;
    const store = new Store(path.join(dataDir, 'mirror-test.sqlite'));
    const svc = new ExperienceService({
      store, dataDir, now: () => 1000, emit: () => {}, getActiveTurnKey: () => null,
      syncMirrorFn: () => { if (shouldFail) throw new Error('disk full'); return path.join(dataDir, 'ok'); },
    });
    svc.create({ projectDir, scope: 'shared', category: 'pitfall', title: '镜像失败恢复测试', detail: '先失败后补写' });
    assert.equal(store.experience.listMirrorDirtyDirs().length, 1);
    shouldFail = false;
    svc.reconcilePendingMirrors();
    assert.equal(store.experience.listMirrorDirtyDirs().length, 0);

    // Role-tailored broadened guidance (not limited to pure technical notes)
    const fakeTask = { id: 'tsk_prompt', projectDir } as unknown as Parameters<ExperienceService['buildPromptSection']>[0];
    const leadPrompt = svc.buildPromptSection(fakeTask, { role: 'lead', access: 'write', handle: '主控' } as unknown as Parameters<ExperienceService['buildPromptSection']>[1]) ?? '';
    const reviewerPrompt = svc.buildPromptSection(fakeTask, { role: 'member', access: 'read', handle: '审查官' } as unknown as Parameters<ExperienceService['buildPromptSection']>[1]) ?? '';
    const workerPrompt = svc.buildPromptSection(fakeTask, { role: 'member', access: 'write', handle: '后端开发' } as unknown as Parameters<ExperienceService['buildPromptSection']>[1]) ?? '';
    assert.match(leadPrompt, /派活与目录隔离策略.*突发故障/);
    assert.match(reviewerPrompt, /假阳性\/脱离前提避坑/);
    assert.match(workerPrompt, /防返工协作习惯/);
    assert.match(leadPrompt, /experience_get.*experience_search/);
    for (const prompt of [leadPrompt, reviewerPrompt, workerPrompt]) {
      assert.doesNotMatch(prompt, /可省略 paths|每回合最多/);
    }
    store.close();

    // Similarity sanity
    assert.equal(isSimilarTitle('发布前执行全仓 typecheck', '发布前执行全仓 typecheck！'), true);
    assert.equal(isSimilarTitle('完全不同的主题 A', '另一个毫无关系的条目 B'), false);
    await flush();
  } finally { await closeAll(); }
});
