import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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

function initGitRepo(dir: string) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@swarmide.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'SwarmIDE Test'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# init\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('experience: lead can update/expire member seat entries with mirror sync & filter search by task', async () => {
  const { k, taskId, lead, projectDir, closeAll } = await setupKernel('swarmide-exp-gardener-mcp-');
  try {
    const [dev, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '内核开发', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
    ]);

    // Pre-existing entry from an older task
    const olderSnap = await k.orchestrator.createTask({ title: '历史任务', projectDir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const olderTaskId = olderSnap.task.id;
    const oldShared = k.orchestrator.createExperience({
      projectDir, scope: 'shared', category: 'convention', title: '历史任务的公共约定', detail: '旧内容',
      sourceTaskId: olderTaskId,
    });
    const oldDev = k.orchestrator.createExperience({
      projectDir, scope: 'seat', seatHandle: '内核开发', category: 'pitfall', title: '历史任务的内核坑', detail: '旧细节',
      sourceTaskId: olderTaskId,
    });

    // Member creates a seat entry in current task
    const devCreated = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_record', {
      action: 'create', category: 'pitfall', title: '成员随手记的草稿坑', detail: '原始说明',
    }) as { ok: true; entry: ExperienceEntry };
    const revCreated = await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'experience_record', {
      action: 'create', category: 'playbook', title: '审查员随手记的草稿', detail: '审查细节',
    }) as { ok: true; entry: ExperienceEntry };

    // Lead updates an older shared entry during current task -> should appear in currentTaskOnly search
    await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'update', entryId: oldShared.id, detail: '本任务修订后的内容',
    });

    // Lead searches with currentTaskOnly=true (without seatHandle) -> sees shared + all seats touched in this task, excludes untouched oldDev
    const leadCurrent = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
      currentTaskOnly: true,
    }) as { entries: Array<{ id: string }> };
    const leadIds = new Set(leadCurrent.entries.map((e) => e.id));
    assert.equal(leadIds.has(devCreated.entry.id), true);
    assert.equal(leadIds.has(revCreated.entry.id), true);
    assert.equal(leadIds.has(oldShared.id), true);
    assert.equal(leadIds.has(oldDev.id), false);

    // Explicit sourceTaskId filters to that older task
    const olderSearch = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_search', {
      sourceTaskId: olderTaskId,
    }) as { entries: Array<{ id: string }> };
    const olderIds = new Set(olderSearch.entries.map((e) => e.id));
    assert.equal(olderIds.has(oldDev.id), true);
    assert.equal(olderIds.has(devCreated.entry.id), false);

    // Member currentTaskOnly search strictly enforces seat isolation (cannot see other seat's entry)
    const devCurrent = await k.orchestrator.handleMcpTool({ taskId, seatId: dev!.id, role: 'member' }, 'experience_search', {
      currentTaskOnly: true,
    }) as { entries: Array<{ id: string }> };
    const devIds = new Set(devCurrent.entries.map((e) => e.id));
    assert.equal(devIds.has(devCreated.entry.id), true);
    assert.equal(devIds.has(oldShared.id), true);
    assert.equal(devIds.has(revCreated.entry.id), false);

    // Lead updates member's private seat entry & expires another member's private seat entry, syncing Markdown mirrors
    const mirrorDir = k.orchestrator.experience.getMirrorDir(projectDir);
    const updatedDev = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'update', entryId: devCreated.entry.id, title: '主控润色后的内核暗坑', detail: '精炼后的跨任务防坑做法',
    }) as { ok: true; entry: ExperienceEntry };
    assert.equal(updatedDev.ok, true);
    assert.equal(updatedDev.entry.scope, 'seat');
    assert.equal(updatedDev.entry.seatHandle, '内核开发');
    assert.equal(updatedDev.entry.title, '主控润色后的内核暗坑');

    const expiredRev = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'expire', entryId: revCreated.entry.id,
    }) as { ok: true; entry: ExperienceEntry };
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
  } finally { await closeAll(); }
});

test('experience: source noise reduction & closing gardener hint on accept_and_merge', async () => {
  const { k, taskId, lead, projectDir, closeAll } = await setupKernel('swarmide-exp-closing-');
  try {
    initGitRepo(projectDir);
    const [devA, devB, reviewer] = await hireSeats(k.orchestrator, taskId, lead.id, [
      { handle: '开发甲', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '开发乙', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '代码审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
    ]);

    // Verify tightened reflectionHintIfNeeded wording
    const task = k.store.getTask(taskId)!;
    const hint = k.orchestrator.experience.reflectionHintIfNeeded(task, '开发甲', '已完成修复') ?? '';
    assert.match(hint, /宁缺毋滥/);
    assert.match(hint, /注释与单测/);

    // Assign devA and devB in parallel
    const asgA = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
      seatHandle: '开发甲', brief: '修改 a.txt', checkers: ['代码审查'],
    }) as { assignment: { id: string } };
    const asgB = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'assign', {
      seatHandle: '开发乙', brief: '修改 b.txt', checkers: ['代码审查'],
    }) as { assignment: { id: string } };

    // devA submits round 1 -> rejected -> resubmits round 2 (gets tightened hint) -> records experience -> reviewer approves (no duplicate hint!)
    const wtA = k.store.worktree(taskId, devA!.id)!;
    fs.writeFileSync(path.join(wtA.path, 'a.txt'), 'v1\n', 'utf8');
    const subA1 = await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: asgA.assignment.id, summary: 'r1',
    }) as { deliverySha: string; experienceHint?: string };
    assert.equal(subA1.experienceHint, undefined);

    await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'review_verdict', {
      assignmentId: asgA.assignment.id, round: 1, reviewedSha: subA1.deliverySha, verdict: 'changes_requested',
      blockers: [{ file: 'a.txt', line: 1, repro: 'check', why: 'need v2' }],
    });

    fs.writeFileSync(path.join(wtA.path, 'a.txt'), 'v2\n', 'utf8');
    const subA2 = await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: asgA.assignment.id, summary: 'r2 fix',
    }) as { deliverySha: string; experienceHint?: string };
    assert.match(subA2.experienceHint ?? '', /宁缺毋滥/);

    // Author records experience before reviewer approves -> reviewer approval must NOT duplicate the hint
    const devAExp = await k.orchestrator.handleMcpTool({ taskId, seatId: devA!.id, role: 'member' }, 'experience_record', {
      action: 'create', category: 'pitfall', title: '跨任务暗坑示例', detail: '复现与规避步骤',
    }) as { ok: true; entry: ExperienceEntry };
    const verdictA2 = await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'review_verdict', {
      assignmentId: asgA.assignment.id, round: 2, reviewedSha: subA2.deliverySha, verdict: 'approve',
    }) as { experienceHint?: string };
    assert.equal(verdictA2.experienceHint, undefined);

    // Merging devA while devB is still working -> NOT closing yet, so NO gardener hint
    const mergeA = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'accept_and_merge', {
      assignmentId: asgA.assignment.id,
    }) as { status: string; experienceHint?: string };
    assert.equal(mergeA.status, 'merged');
    assert.equal(mergeA.experienceHint, undefined);

    // Real sync_worktree fast-forwards devA to the --no-ff merge commit and resets wtA.state to 'ready'; must NOT block closing detection later
    const syncA = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'sync_worktree', {
      seatHandle: '开发甲',
    }) as { results: Array<{ seat: string; status: string }> };
    assert.equal(syncA.results[0]?.status, 'fast_forward');
    assert.equal(k.store.worktree(taskId, devA!.id)?.state, 'ready');

    // devB submits round 1 -> clean round-1 approval (no reviewer hint)
    const wtB = k.store.worktree(taskId, devB!.id)!;
    fs.writeFileSync(path.join(wtB.path, 'b.txt'), 'ok\n', 'utf8');
    const subB1 = await k.orchestrator.handleMcpTool({ taskId, seatId: devB!.id, role: 'member' }, 'submit_for_review', {
      assignmentId: asgB.assignment.id, summary: 'b r1',
    }) as { deliverySha: string };
    const verdictB1 = await k.orchestrator.handleMcpTool({ taskId, seatId: reviewer!.id, role: 'member' }, 'review_verdict', {
      assignmentId: asgB.assignment.id, round: 1, reviewedSha: subB1.deliverySha, verdict: 'approve',
    }) as { experienceHint?: string };
    assert.equal(verdictB1.experienceHint, undefined);

    // Seed 13 old 0-hit shared entries (from a previous task) to trigger pruning threshold (> 12)
    const prevSnap = await k.orchestrator.createTask({ title: '前序任务', projectDir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    let updatedOldId: string | null = null;
    for (let i = 1; i <= 13; i++) {
      const created = k.orchestrator.createExperience({
        projectDir, scope: 'shared', category: 'convention', title: `陈旧公共经验 #${i}`, detail: `旧内容 ${i}`,
        sourceTaskId: prevSnap.task.id,
      });
      if (i === 1) updatedOldId = created.id;
    }
    // Updating 1 old entry in the current task excludes it from the "0 命中旧条目" count (13 -> 12)
    await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'update', entryId: updatedOldId!, detail: '本任务刚修订过',
    });

    // Merging devB (final active assignment, even after devA worktree was synced back to ready) -> triggers closing gardener hint + pruning reminder!
    const mergeB = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'accept_and_merge', {
      assignmentId: asgB.assignment.id,
    }) as { status: string; experienceHint?: string };
    assert.equal(mergeB.status, 'merged');
    assert.ok(mergeB.experienceHint);
    assert.match(mergeB.experienceHint, new RegExp(devAExp.entry.id));
    assert.match(mergeB.experienceHint, /@开发甲｜跨任务暗坑示例/);
    assert.match(mergeB.experienceHint, /合并升格/);
    assert.match(mergeB.experienceHint, /剪枝提醒.*公共层（13 条，含 12 条 0 命中旧条目）/);

    // Cross-seat redaction: board_read(includeSteps=true) from devB must hide accept_and_merge experienceHint
    // across direct JSON, MCP shim { content: [{ type: 'text', text }] } wrapper (Codex-serialized & raw), and truncated text, while lead still sees it
    const shimWrapped = { content: [{ type: 'text', text: JSON.stringify(mergeB) }] };
    const traceEv = k.store.appendEvent({
      taskId, kind: 'agent_message', from: { kind: 'seat', seatId: lead.id }, body: '已合入交付',
      payload: {
        steps: [
          { kind: 'tool', name: 'mcp__swarm__accept_and_merge', title: 'accept_and_merge', output: JSON.stringify(mergeB) },
          { kind: 'tool', name: 'mcp__swarm__accept_and_merge', title: 'accept_and_merge', output: JSON.stringify(shimWrapped) },
          { kind: 'tool', name: 'mcp__swarm__accept_and_merge', title: 'accept_and_merge', output: shimWrapped },
          { kind: 'tool', name: 'accept_and_merge', title: 'accept_and_merge', output: `truncated ${mergeB.experienceHint}` },
        ],
      },
      createdAt: Date.now(),
    });
    const devBTrace = await k.orchestrator.handleMcpTool({ taskId, seatId: devB!.id, role: 'member' }, 'board_read', {
      seqs: [traceEv.seq], includeSteps: true,
    }) as { events: Array<{ payload: { steps: Array<{ output: unknown }> } }> };
    const devBSteps = devBTrace.events[0]!.payload.steps;
    for (const idx of [0, 1, 2]) {
      const serialized = typeof devBSteps[idx]!.output === 'string' ? devBSteps[idx]!.output as string : JSON.stringify(devBSteps[idx]!.output);
      assert.doesNotMatch(serialized, new RegExp(devAExp.entry.id));
      assert.doesNotMatch(serialized, /跨任务暗坑示例/);
      assert.match(serialized, /merged/);
      assert.match(serialized, /经验整理清单受岗位作用域保护/);
    }
    assert.doesNotMatch(String(devBSteps[3]!.output), /跨任务暗坑示例/);
    const leadTrace = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', {
      seqs: [traceEv.seq], includeSteps: true,
    }) as { events: Array<{ payload: { steps: Array<{ output: unknown }> } }> };
    assert.match(String(leadTrace.events[0]!.payload.steps[1]!.output), /跨任务暗坑示例/);

    // Re-storage via lead's subsequent board_read(includeSteps=true) tool step (MCP shim wrapped) must ALSO be redacted for other members
    const reReadEv = k.store.appendEvent({
      taskId, kind: 'agent_message', from: { kind: 'seat', seatId: lead.id }, body: '复查了合入记录',
      payload: {
        steps: [
          { kind: 'tool', name: 'mcp__swarm__board_read', title: 'board_read', output: JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(leadTrace) }] }) },
        ],
      },
      createdAt: Date.now(),
    });
    const devBReRead = await k.orchestrator.handleMcpTool({ taskId, seatId: devB!.id, role: 'member' }, 'board_read', {
      seqs: [reReadEv.seq], includeSteps: true,
    }) as { events: Array<{ payload: { steps: Array<{ output: string }> } }> };
    const devBReReadOut = devBReRead.events[0]!.payload.steps[0]!.output;
    assert.doesNotMatch(devBReReadOut, new RegExp(devAExp.entry.id));
    assert.doesNotMatch(devBReReadOut, /跨任务暗坑示例/);
    assert.match(devBReReadOut, /merged/);
    assert.match(devBReReadOut, /经验整理清单受岗位作用域保护/);
    const leadReRead = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'board_read', {
      seqs: [reReadEv.seq], includeSteps: true,
    }) as { events: Array<{ payload: { steps: Array<{ output: string }> } }> };
    assert.match(leadReRead.events[0]!.payload.steps[0]!.output, /跨任务暗坑示例/);

    // Verify 0-overhead & bounded indexed query plan when a fresh task has NO new/updated experiences (must skip git ancestry checks too)
    const snap2 = await k.orchestrator.createTask({ title: '无新增经验任务', projectDir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    assert.equal(k.orchestrator.experience.hasClosingExperiences(snap2.task), false);
    assert.equal(k.orchestrator.experience.buildClosingGardenerHint(snap2.task), null);
    const plan1 = (k.store.db.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT entry_id FROM experience_undo_log WHERE task_id = ? AND undone = 0 AND action IN ('created', 'updated')").all(snap2.task.id) as Array<{ detail?: string }>).map((r) => String(r.detail)).join(' ');
    const plan2 = (k.store.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM workspace_experiences WHERE source_task_id = ? AND status = 'active'").all(snap2.task.id) as Array<{ detail?: string }>).map((r) => String(r.detail)).join(' ');
    assert.match(plan1, /SEARCH experience_undo_log USING INDEX .* \(task_id=\?\)/i);
    assert.match(plan2, /SEARCH workspace_experiences USING .*workspace_exp_source_task/i);

    // Concurrent submit_for_review arriving during async git ancestry check must prevent false closing gardener hint
    const snap3 = await k.orchestrator.createTask({ title: '并发提审防误判', projectDir, lead: { backend: 'claude-code', modelId: 'sonnet', effort: null }, permission: 'auto_edit' });
    const t3 = snap3.task.id, lead3 = snap3.seats.find((s) => s.role === 'lead')!;
    const [cA, cB, cC, cRev] = await hireSeats(k.orchestrator, t3, lead3.id, [
      { handle: '并发甲', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '并发乙', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '并发丙', access: 'read', backend: 'codex', modelId: 'gpt-5' },
      { handle: '并发审', access: 'read', backend: 'antigravity', modelId: 'gemini-3' },
    ]);
    await k.orchestrator.handleMcpTool({ taskId: t3, seatId: cA!.id, role: 'member' }, 'experience_record', {
      action: 'create', category: 'pitfall', title: '并发任务经验', detail: '测试并发提审不误触发收尾',
    });
    const caAsg = await k.orchestrator.handleMcpTool({ taskId: t3, seatId: lead3.id, role: 'lead' }, 'assign', { seatHandle: '并发甲', brief: 'ca', checkers: ['并发审'] }) as { assignment: { id: string } };
    const cbAsg = await k.orchestrator.handleMcpTool({ taskId: t3, seatId: lead3.id, role: 'lead' }, 'assign', { seatHandle: '并发乙', brief: 'cb', checkers: ['并发审'] }) as { assignment: { id: string } };
    fs.writeFileSync(path.join(k.store.worktree(t3, cA!.id)!.path, 'ca.txt'), 'a\n', 'utf8');
    const caSub = await k.orchestrator.handleMcpTool({ taskId: t3, seatId: cA!.id, role: 'member' }, 'submit_for_review', { assignmentId: caAsg.assignment.id, summary: 'ca' }) as { deliverySha: string };
    await k.orchestrator.handleMcpTool({ taskId: t3, seatId: cRev!.id, role: 'member' }, 'review_verdict', { assignmentId: caAsg.assignment.id, round: 1, reviewedSha: caSub.deliverySha, verdict: 'approve' });
    await k.orchestrator.handleMcpTool({ taskId: t3, seatId: lead3.id, role: 'lead' }, 'accept_and_merge', { assignmentId: caAsg.assignment.id });

    fs.writeFileSync(path.join(k.store.worktree(t3, cB!.id)!.path, 'cb.txt'), 'b\n', 'utf8');
    const cbSub = await k.orchestrator.handleMcpTool({ taskId: t3, seatId: cB!.id, role: 'member' }, 'submit_for_review', { assignmentId: cbAsg.assignment.id, summary: 'cb' }) as { deliverySha: string };
    await k.orchestrator.handleMcpTool({ taskId: t3, seatId: cRev!.id, role: 'member' }, 'review_verdict', { assignmentId: cbAsg.assignment.id, round: 1, reviewedSha: cbSub.deliverySha, verdict: 'approve' });

    // Inject a concurrent submit_for_review from cC right as hasOtherPendingAssignments reads the initial snapshot before awaiting git
    const origAssignmentsOf = k.store.assignmentsOf.bind(k.store);
    let injectedConcurrent = false;
    let concurrentSub: Promise<unknown> | null = null;
    k.store.assignmentsOf = ((tid: TaskId, sid?: Seat['id']) => {
      const list = origAssignmentsOf(tid, sid);
      if (tid === t3 && sid === undefined && !injectedConcurrent) {
        injectedConcurrent = true;
        concurrentSub = k.orchestrator.handleMcpTool({ taskId: t3, seatId: cC!.id, role: 'member' }, 'submit_for_review', { summary: '并发新交付' });
      }
      return list;
    }) as typeof k.store.assignmentsOf;
    try {
      const mergeCb = await k.orchestrator.handleMcpTool({ taskId: t3, seatId: lead3.id, role: 'lead' }, 'accept_and_merge', {
        assignmentId: cbAsg.assignment.id,
      }) as { status: string; experienceHint?: string };
      await concurrentSub;
      assert.equal(mergeCb.status, 'merged');
      assert.equal(injectedConcurrent, true);
      assert.equal(mergeCb.experienceHint, undefined);
    } finally {
      k.store.assignmentsOf = origAssignmentsOf;
    }
  } finally { await closeAll(); }
});

test('experience: offline secret redaction & <private> stripping on create/update/mcpRecord & mirror', async () => {
  const { k, taskId, lead, projectDir, closeAll } = await setupKernel('swarmide-exp-redact-');
  try {
    const rawSecret = 'sk-proj-secret1234567890abcdef';
    const rawGh = 'ghp_1234567890abcdef1234567890abcdef1234';
    const rawPass = 'Sup3rS3cr3tPass';

    const created = k.orchestrator.createExperience({
      projectDir, scope: 'shared', category: 'pitfall',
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

    const updated = k.orchestrator.updateExperience(created.id, {
      detail: 'Bearer live_token_9876543210abcdef 与占位符 TOKEN=<token> SECRET=${ENV} PASSWORD=***',
    });
    assert.doesNotMatch(updated.detail, /live_token_9876543210abcdef/);
    assert.match(updated.detail, /Bearer \[REDACTED:BEARER_TOKEN\]/);
    assert.match(updated.detail, /TOKEN=<token> SECRET=\$\{ENV\} PASSWORD=\*\*\*/);

    const mcpCreated = await k.orchestrator.handleMcpTool({ taskId, seatId: lead.id, role: 'lead' }, 'experience_record', {
      action: 'create', scope: 'shared', category: 'convention',
      title: 'MCP 写入脱敏校验',
      detail: '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END RSA PRIVATE KEY-----\n<private>unclosed secret',
    }) as { ok: true; entry: ExperienceEntry };
    assert.equal(mcpCreated.ok, true);
    assert.doesNotMatch(mcpCreated.entry.detail, /MIIEpAIBAAKCAQEA1234567890/);
    assert.doesNotMatch(mcpCreated.entry.detail, /unclosed secret/);
    assert.match(mcpCreated.entry.detail, /\[REDACTED:PRIVATE_KEY\]/);
    assert.match(mcpCreated.entry.detail, /\[REDACTED\]/);

    // JSON quoted key + escaped quote + quoted numeric/CJK passwords must be redacted across SQLite, FTS5, and Markdown mirror
    const jsonFixture = 'synthAlphaNum987654';
    const escapedSuffix = 'synthTail4299';
    const cjkPass = '口令Pass7788';
    const jsonExp = k.orchestrator.createExperience({
      projectDir, scope: 'shared', category: 'convention',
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
    assert.equal(k.orchestrator.listExperiences({ projectDir, query: jsonFixture }).entries.length, 0);
    assert.equal(k.orchestrator.listExperiences({ projectDir, query: escapedSuffix }).entries.length, 0);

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
  } finally { await closeAll(); }
});
