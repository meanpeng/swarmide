import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { type ExperienceId, type SeatId, type TaskId } from '@swarmide/shared';
import { SCHEMA_VERSION } from '../src/db/database';
import { Store } from '../src/db/store';
import { createKernel } from '../src/kernel';
import { toolsForRole } from '../src/mcp/tools';
import { buildSystemPrompt } from '../src/orchestrator/prompts';
import { flush, hireSeats, makeEnv, makeFakeAdapters } from './helpers/flow';
import { databaseForTest } from './helpers/kernel';

function mkRepo(prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repo = path.join(base, 'repo'),
    wtRoot = path.join(base, 'wt');
  fs.mkdirSync(repo, { recursive: true });
  execFileSync('git', ['-C', repo, 'init', '-b', 'main'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.email', 't@example.com'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test'], { stdio: 'pipe' });
  fs.writeFileSync(path.join(repo, 'README.md'), 'init\n');
  execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', repo, 'commit', '-m', 'init'], { stdio: 'pipe' });
  return { base, repo, wtRoot, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

async function until<T>(fn: () => T | undefined | null, label: string, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v !== undefined && v !== null) return v;
    await flush(15);
  }
  throw new Error(`timeout waiting for ${label}`);
}

test('ephemeral isolation: dual tasks, same-name permanent coexistence, private experience barrier, task-only MCP dismiss', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-ephemeral-');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-eph-data-'));
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, dataDir, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const t1 = await k.orchestrator.createTask({
    title: '任务A',
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const t2 = await k.orchestrator.createTask({
    title: '任务B',
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  const lead1 = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  const lead2 = { taskId: t2.task.id, seatId: t2.task.leadSeatId, role: 'lead' as const };

  // 1. Hire ephemeral member in Task A -> NOT in workspace_members, NOT propagated to Task B
  const ephRes = (await k.orchestrator.handleMcpTool(lead1, 'propose_staffing', {
    rationale: '临时摸底',
    rows: [
      {
        handle: '侦察',
        ephemeral: true,
        access: 'read',
        permission: 'read_only',
        model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
        charter: { responsibility: '临时源码摸底', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [],
      },
    ],
  })) as { seats: Array<{ id: SeatId; handle: string; ephemeral?: boolean }> };
  const ephA = k.store.tasks.getSeat(t1.task.id, ephRes.seats[0]!.id)!;
  assert.equal(ephA.ephemeral, true);
  assert.equal(k.store.tasks.workspaceMembers(repo).length, 0);
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '侦察'), null);

  // 2. Hire permanent member with the SAME handle in Task B -> coexists cleanly without overwriting Task A's ephemeral seat
  const [permB] = await hireSeats(k.orchestrator, t2.task.id, t2.task.leadSeatId, [
    { handle: '侦察', access: 'read', backend: 'codex', modelId: 'gpt-6.2-astra' },
  ]);
  assert.equal(permB!.ephemeral, false);
  assert.equal(
    k.store.tasks.workspaceMembers(repo).some((m) => m.handle === '侦察'),
    true,
  );
  // Task A still has its original ephemeral seat
  assert.equal(k.store.tasks.seatByHandle(t1.task.id, '侦察')?.id, ephA.id);
  assert.equal(k.store.tasks.seatByHandle(t1.task.id, '侦察')?.ephemeral, true);

  // Ephemeral cannot be proposed with an already-on-roster handle
  await assert.rejects(
    k.orchestrator.handleMcpTool(lead1, 'propose_staffing', {
      rows: [
        {
          handle: '侦察',
          ephemeral: true,
          access: 'read',
          permission: 'read_only',
          model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
          charter: { responsibility: '重名临时', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
          checks: [],
        },
      ],
    }),
    /already in use|重名/,
  );

  // 3. Private experience isolation for ephemeral seat
  const sharedExp = await k.orchestrator.experience.create({
    projectDir: repo,
    scope: 'shared',
    category: 'convention',
    title: '全局规范',
    detail: '共享规则',
    paths: ['src/shared.ts'],
  });
  const seatExp = await k.orchestrator.experience.create({
    projectDir: repo,
    scope: 'seat',
    seatHandle: '侦察',
    category: 'pitfall',
    title: '常驻侦察私有坑',
    detail: '仅常驻可见',
    paths: ['src/shared.ts'],
  });
  // The ephemeral seat gets shared-only guidance and no inventory.
  const ephPromptSection = (await k.orchestrator.experience.buildPromptSection(t1.task, ephA))!;
  assert.match(ephPromptSection, /只?可查公共经验/);
  assert.doesNotMatch(ephPromptSection, /全局规范/);
  assert.doesNotMatch(ephPromptSection, /常驻侦察私有坑/);
  // Recall for ephemeral excludes seat-private experience
  const ephRecall = await k.orchestrator.experience.recallForTurn({
    task: t1.task,
    seat: ephA,
    sessionId: 's_eph',
    text: '看看 src/shared.ts 私有坑',
    paths: ['src/shared.ts'],
  });
  assert.deepEqual(
    ephRecall?.entries.map((e) => e.id),
    [sharedExp.id],
  );
  // MCP experience_search / experience_get / experience_record barriers
  const searchSeat = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: ephA.id, role: 'member' }, 'experience_search', {
    scope: 'seat',
  })) as { entries: unknown[]; note?: string };
  assert.equal(searchSeat.entries.length, 0);
  assert.match(searchSeat.note ?? '', /临时成员/);
  const getBoth = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: ephA.id, role: 'member' }, 'experience_get', {
    ids: [sharedExp.id, seatExp.id],
  })) as { entries: Array<{ id: ExperienceId }> };
  assert.deepEqual(
    getBoth.entries.map((e) => e.id),
    [sharedExp.id],
  );
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: ephA.id, role: 'member' }, 'experience_record', {
      action: 'create',
      scope: 'seat',
      category: 'pitfall',
      title: '试图写私有经验',
      detail: '不应成功',
    }),
    /临时成员禁止写入/,
  );

  // 4. Rename ephemeral in Task A does NOT touch Task B's permanent member, workspace roster, or experiences
  await k.orchestrator.renameSeat(t1.task.id, ephA.id, '临时探针');
  assert.equal(k.store.tasks.getSeat(t1.task.id, ephA.id)?.handle, '临时探针');
  assert.equal(k.store.tasks.getSeat(t2.task.id, permB!.id)?.handle, '侦察');
  assert.equal(k.store.tasks.workspaceMembers(repo).find((m) => m.handle === '侦察')?.id, permB!.memberId);
  assert.equal(k.store.experience.get(seatExp.id)?.seatHandle, '侦察');

  // Re-create same-name ephemeral in Task A after renaming Task B's permB -> test Task B cascade dismiss doesn't hurt Task A ephemeral!
  await k.orchestrator.handleMcpTool(lead1, 'propose_staffing', {
    rows: [
      {
        handle: '临时同代隔离',
        ephemeral: true,
        access: 'read',
        permission: 'read_only',
        model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
        charter: { responsibility: '临时只读', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [],
      },
    ],
  });
  const ephIso = k.store.tasks.seatByHandle(t1.task.id, '临时同代隔离')!;
  const [permIso] = await hireSeats(k.orchestrator, t2.task.id, t2.task.leadSeatId, [
    { handle: '临时同代隔离', access: 'read', backend: 'codex', modelId: 'gpt-6.2-astra' },
  ]);
  await k.orchestrator.dismissSeat(t2.task.id, permIso!.id, true, { cascadeWorkspaceRoster: true });
  assert.equal(k.store.tasks.getSeat(t2.task.id, permIso!.id)?.lifecycle, 'dismissed');
  assert.equal(k.store.tasks.getSeat(t1.task.id, ephIso.id)?.lifecycle, 'active');

  // 5. MCP dismiss is task-only (preserves workspace_members and suppresses fillFromRoster in this task)
  await assert.rejects(k.orchestrator.handleMcpTool(lead2, 'dismiss', { seatHandle: '侦察', scope: 'workspace' }), /仅支持/);
  await k.orchestrator.handleMcpTool(lead2, 'dismiss', { seatHandle: '侦察' });
  assert.equal(k.store.tasks.getSeat(t2.task.id, permB!.id)?.lifecycle, 'dismissed');
  assert.equal(
    k.store.tasks.workspaceMembers(repo).some((m) => m.handle === '侦察'),
    true,
  );
  // Trigger fillFromRoster in Task B (via rejecting a staffing proposal) -> must NOT re-add dismissed generation!
  const rejProp = k.orchestrator.proposeStaffing(t2.task.id, t2.task.leadSeatId, '测试拒绝', [
    {
      handle: '新测试岗',
      access: 'read',
      model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: null },
      charter: { responsibility: '测试', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
      checks: [],
    },
  ]);
  await k.orchestrator.decideStaffing({ taskId: t2.task.id, proposalSeq: rejProp.proposalSeq, decision: 'reject' });
  assert.equal(k.store.tasks.seatByHandle(t2.task.id, '侦察'), null);
});

test('brainstorm removal & breaking reset: outdated v2 DB with brainstorm tables is safely backed up and reset to the current schema', async (t) => {
  // 1. MCP tools physically exclude brainstorm tools and direct calls are rejected
  assert.equal(
    toolsForRole('lead').some((tool) => tool.name.includes('brainstorm')),
    false,
  );
  assert.equal(
    toolsForRole('member').some((tool) => tool.name.includes('brainstorm')),
    false,
  );

  const env = makeEnv();
  t.after(env.cleanup);
  const created = await env.orch.createTask({
    title: '工具检查',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
  });
  await assert.rejects(
    env.orch.handleMcpTool({ taskId: created.task.id, seatId: created.task.leadSeatId, role: 'lead' }, 'start_brainstorm', {
      topic: 'x',
      participants: [],
    }),
    /unknown MCP tool/,
  );

  // 2. Build a v2 SQLite database with legacy brainstorm tables -> opening via v3 Store backs it up and resets to clean v3
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-legacy-bs-'));
  const dbPath = path.join(tmpDir, 'kernel.sqlite');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO meta VALUES ('schema_version', '2');
    CREATE TABLE brainstorms (id TEXT PRIMARY KEY, topic TEXT NOT NULL);
    INSERT INTO brainstorms VALUES ('bs_open', '缓存架构旧主题');
  `);
  rawDb.close();

  const upgraded = new Store(dbPath);
  try {
    const db = databaseForTest(upgraded);
    assert.ok(db.rebuiltFromBackup && fs.existsSync(db.rebuiltFromBackup));
    assert.equal(upgraded.getMeta('schema_version'), SCHEMA_VERSION);
    const tables = db.all("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => String(r.name));
    assert.equal(tables.includes('brainstorms'), false);
    assert.equal(tables.includes('brainstorm_entries'), false);
    assert.equal(upgraded.tasks.listTasks(true).length, 0);
  } finally {
    upgraded.close();
  }
});

test('check_resources includeRoster (on-demand) & report_done optional assignmentId disambiguation for concurrent read-only work', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-obs-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
  });

  const { task } = await k.orchestrator.createTask({
    title: '可观测与幕僚测试',
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const leadCtx = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };

  await k.orchestrator.handleMcpTool(leadCtx, 'propose_staffing', {
    rows: [
      {
        handle: '架构幕僚',
        access: 'read',
        permission: 'read_only',
        model: { backend: 'codex', modelId: 'gpt-6.2-astra', effort: 'high' },
        charter: {
          responsibility: '架构权衡与反例分析',
          deliverables: [],
          ownedPaths: ['packages/kernel/**'],
          forbidden: [],
          autoApproveCommands: [],
        },
        checks: [],
      },
      {
        handle: '临时侦察',
        ephemeral: true,
        access: 'read',
        permission: 'read_only',
        model: { backend: 'antigravity', modelId: 'gemini-4-flash', effort: null },
        charter: { responsibility: '源码快速摸底', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [],
      },
    ],
  });
  const advisor = k.store.tasks.seatByHandle(task.id, '架构幕僚')!;
  const scout = k.store.tasks.seatByHandle(task.id, '临时侦察')!;

  // Seed 1 shared + 2 seat experiences for 架构幕僚 + 1 seat experience for 临时侦察 (stale/unrelated)
  await k.orchestrator.experience.create({
    projectDir: repo,
    scope: 'shared',
    category: 'convention',
    title: '共享经验',
    detail: '内容',
    paths: [],
  });
  await k.orchestrator.experience.create({
    projectDir: repo,
    scope: 'seat',
    seatHandle: '架构幕僚',
    category: 'pitfall',
    title: '幕僚坑1',
    detail: '内容',
    paths: [],
  });
  await k.orchestrator.experience.create({
    projectDir: repo,
    scope: 'seat',
    seatHandle: '架构幕僚',
    category: 'playbook',
    title: '幕僚套路2',
    detail: '内容',
    paths: [],
  });
  await k.orchestrator.experience.create({
    projectDir: repo,
    scope: 'seat',
    seatHandle: '临时侦察',
    category: 'pitfall',
    title: '同名遗留',
    detail: '内容',
    paths: [],
  });

  // Default check_resources (includeRoster omitted/false) stays lightweight
  const light = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', { refresh: false, includeScorecards: false })) as {
    activeSeats: Array<Record<string, unknown>>;
  };
  assert.equal(light.activeSeats.find((s) => s.handle === '架构幕僚')?.responsibility, undefined);
  assert.equal(light.activeSeats.find((s) => s.handle === '架构幕僚')?.visibleExperiences, undefined);

  // Assign TWO concurrent read-only assignments to 架构幕僚
  const a1 = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    title: '测试派活',
    seatHandle: '架构幕僚',
    brief: '评审方案一',
  })) as { assignmentId: string };
  const a2 = (await k.orchestrator.handleMcpTool(leadCtx, 'assign', {
    title: '测试派活',
    seatHandle: '架构幕僚',
    brief: '评审方案二',
  })) as { assignmentId: string };
  await flush(30);

  // check_resources with includeRoster=true returns compact roster profile, busyReason & batch experience counts
  const full = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', {
    refresh: false,
    includeScorecards: false,
    includeRoster: true,
  })) as {
    activeSeats: Array<{
      handle: string;
      seatId: string;
      ephemeral: boolean;
      responsibility: string;
      ownedPaths: string[];
      effectivePermission: string;
      checks: string[];
      busyReason: string | null;
      visibleExperiences: number;
    }>;
  };
  const advInfo = full.activeSeats.find((s) => s.handle === '架构幕僚')!;
  const scoutInfo = full.activeSeats.find((s) => s.handle === '临时侦察')!;
  assert.equal(advInfo.seatId, advisor.id);
  assert.equal(advInfo.ephemeral, false);
  assert.equal(advInfo.responsibility, '架构权衡与反例分析');
  assert.deepEqual(advInfo.ownedPaths, ['packages/kernel/**']);
  assert.equal(advInfo.effectivePermission, 'read_only');
  assert.equal(advInfo.busyReason, '有未结派活');
  assert.equal(advInfo.visibleExperiences, 3); // 1 shared + 2 own

  assert.equal(scoutInfo.seatId, scout.id);
  assert.equal(scoutInfo.ephemeral, true);
  assert.equal(scoutInfo.busyReason, null);
  assert.equal(scoutInfo.visibleExperiences, 1); // ephemeral only sees shared (1), NOT同名遗留!

  // Read-only member holding 2 open assignments MUST specify assignmentId on report_done
  await assert.rejects(
    k.orchestrator.handleMcpTool({ taskId: task.id, seatId: advisor.id, role: 'member' }, 'report_done', { summary: '没写单号' }),
    /assignmentId/,
  );

  // Reporting a1 closes only a1.
  const rep1 = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: advisor.id, role: 'member' }, 'report_done', {
    assignmentId: a1.assignmentId,
    summary: '方案一结论与反例',
  })) as { assignmentId?: string };
  assert.equal(rep1.assignmentId, a1.assignmentId);
  assert.equal(k.store.workflow.getAssignment(task.id, a1.assignmentId as never)?.state, 'accepted');
  assert.equal(k.store.workflow.getAssignment(task.id, a2.assignmentId as never)?.state, 'working');

  // Reporting a2 closes the remaining assignment without a maintenance wake-up.
  await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: advisor.id, role: 'member' }, 'report_done', {
    assignmentId: a2.assignmentId,
    summary: '方案二结论与反例',
  });
  assert.equal(k.store.workflow.getAssignment(task.id, a2.assignmentId as never)?.state, 'accepted');

  // Read-only member prompt includes report_done(assignmentId) guidance and fits budget
  const roPrompt = buildSystemPrompt(task, advisor, null);
  assert.match(roPrompt, /report_done.*assignmentId/);
  assert.ok(Buffer.byteLength(roPrompt) <= 1900);

  // Dismiss 架构幕僚 from THIS task only (preserving workspace roster) -> check_resources(includeRoster=true) exposes unjoinedWorkspaceMembers
  await k.orchestrator.handleMcpTool(leadCtx, 'dismiss', { seatHandle: '架构幕僚', scope: 'task' });
  const lightAfterDismiss = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', {
    refresh: false,
    includeScorecards: false,
  })) as {
    unjoinedWorkspaceMembers?: unknown[];
  };
  assert.equal(lightAfterDismiss.unjoinedWorkspaceMembers, undefined);

  const fullAfterDismiss = (await k.orchestrator.handleMcpTool(leadCtx, 'check_resources', {
    refresh: false,
    includeScorecards: false,
    includeRoster: true,
  })) as {
    activeSeats: Array<{ handle: string }>;
    unjoinedWorkspaceMembers?: Array<{
      handle: string;
      access: string;
      effectivePermission: string;
      visibleExperiences: number;
      ownedPaths: string[];
    }>;
  };
  assert.equal(
    fullAfterDismiss.activeSeats.some((s) => s.handle === '架构幕僚'),
    false,
  );
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.length, 1);
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.handle, '架构幕僚');
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.access, 'read');
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.effectivePermission, 'read_only');
  assert.deepEqual(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.ownedPaths, ['packages/kernel/**']);
  assert.equal(fullAfterDismiss.unjoinedWorkspaceMembers?.[0]?.visibleExperiences, 3);
});

test('read-only checked assignment stays open after report_done', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-r1-blockers-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  t.after(async () => {
    await k.close();
    cleanup();
  });

  // ---- Blocker 1: read-only assignment WITH assigned checker must NOT auto-close on report_done ----
  const t1 = await k.orchestrator.createTask({
    title: '审查回归',
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  const lead1 = { taskId: t1.task.id, seatId: t1.task.leadSeatId, role: 'lead' as const };
  const [roAuthor, checker] = await hireSeats(k.orchestrator, t1.task.id, t1.task.leadSeatId, [
    { handle: '只读作者', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    { handle: '审查人', access: 'read', backend: 'antigravity', modelId: 'gemini-4', checks: ['只读作者'] },
  ]);
  const checkedAsg = (await k.orchestrator.handleMcpTool(lead1, 'assign', {
    title: '测试派活',
    seatHandle: '只读作者',
    brief: '调研报告需审查',
  })) as { assignmentId: string };
  assert.deepEqual(k.store.workflow.getAssignment(t1.task.id, checkedAsg.assignmentId as never)?.checkerSeatIds, [checker!.id]);
  // Wait for roAuthor's async session open + autoFinish turn to settle before manual report_done/revise_roster assertions
  await until(
    () =>
      k.store.tasks.getSeat(t1.task.id, roAuthor!.id)?.runtime === 'idle' &&
      k.store.board.deliveriesFor(t1.task.id, roAuthor!.id, ['pending', 'delivered']).length === 0
        ? true
        : null,
    'roAuthor turn settled',
  );
  const repChecked = (await k.orchestrator.handleMcpTool({ taskId: t1.task.id, seatId: roAuthor!.id, role: 'member' }, 'report_done', {
    summary: '完成初稿',
  })) as { note?: string };
  assert.match(repChecked.note ?? '', /submit_for_review/);
  assert.equal(k.store.workflow.getAssignment(t1.task.id, checkedAsg.assignmentId as never)?.state, 'working');
});

test('persisted retryable worktree cleanup on startup/archive and batch staffing ephemeral checks isolation', async (t) => {
  // ---- Blocker 2: persisted retryable worktree cleanup (preserving discardUnmergedWork=true) on reconcileOnStartup & archiveTask ----
  {
    const { repo, wtRoot, cleanup } = mkRepo('swarmide-r2-wt-retry-');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-r2-wt-data-'));
    const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, dataDir, startMcp: false, adapters: makeFakeAdapters() });
    t.after(async () => {
      await k.close();
      cleanup();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const task = await k.orchestrator.createTask({
      title: '工作树可重试清理',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'ask',
    });
    const tid = task.task.id;
    const leadCaller = { taskId: tid, seatId: task.task.leadSeatId, role: 'lead' as const };
    await hireSeats(k.orchestrator, tid, task.task.leadSeatId, [
      { handle: '退场重启A', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '退场归档B', access: 'write', backend: 'codex', modelId: 'gpt-5' },
    ]);
    const seatA = k.store.tasks.seatByHandle(tid, '退场重启A')!;
    const seatB = k.store.tasks.seatByHandle(tid, '退场归档B')!;
    const wtA = k.store.runtime.worktree(tid, seatA.id)!;
    const wtB = k.store.runtime.worktree(tid, seatB.id)!;
    // Put unmerged dirty files in both worktrees so discardUnmergedWork=true is strictly required!
    fs.writeFileSync(path.join(wtA.path, 'dirty-a.txt'), 'unmerged-a\n');
    fs.writeFileSync(path.join(wtB.path, 'dirty-b.txt'), 'unmerged-b\n');

    // Inject transient I/O failure on removeSeatWorktree for seatA and seatB once each
    const origRemove = k.worktrees.removeSeatWorktree.bind(k.worktrees);
    const failOnce = new Set<SeatId>([seatA.id, seatB.id]);
    let removeAttemptsA = 0;
    let removeAttemptsB = 0;
    k.worktrees.removeSeatWorktree = async (taskIdArg: TaskId, seatIdArg: SeatId, opts: { discardUnmergedWork: boolean }) => {
      if (seatIdArg === seatA.id) removeAttemptsA++;
      if (seatIdArg === seatB.id) removeAttemptsB++;
      if (failOnce.has(seatIdArg)) {
        failOnce.delete(seatIdArg);
        throw new Error('simulated transient EBUSY during worktree remove');
      }
      return origRemove(taskIdArg, seatIdArg, opts);
    };

    await k.orchestrator.handleMcpTool(leadCaller, 'dismiss', { seatHandle: seatA.handle, discardUnmergedWork: true });
    assert.equal(removeAttemptsA, 1);
    assert.equal(k.store.tasks.getSeat(tid, seatA.id)?.lifecycle, 'dismissed');
    assert.equal(k.store.runtime.worktree(tid, seatA.id)?.state, 'ready');
    const pendingAfterFail = k.store.runtime.listPendingWorktreeCleanups(tid);
    assert.equal(pendingAfterFail.length, 1);
    assert.equal(pendingAfterFail[0]!.worktreePath, wtA.path);
    assert.equal(pendingAfterFail[0]!.discardUnmergedWork, true);
    assert.match(pendingAfterFail[0]!.lastError ?? '', /EBUSY/);

    // Reconcile on startup retries persisted cleanup with original discardUnmergedWork=true!
    await k.orchestrator.reconcileOnStartup();
    assert.equal(removeAttemptsA, 2);
    assert.equal(k.store.runtime.worktreeByPath(wtA.path)?.state, 'removed');
    assert.equal(fs.existsSync(wtA.path), false);
    assert.equal(k.store.runtime.listPendingWorktreeCleanups(tid).length, 0);

    // Now test archiveTask path with seatB (discardUnmergedWork=true + unmerged dirty file!)
    await k.orchestrator.handleMcpTool(leadCaller, 'dismiss', { seatHandle: seatB.handle, discardUnmergedWork: true });
    assert.equal(removeAttemptsB, 1);
    assert.equal(k.store.runtime.worktree(tid, seatB.id)?.state, 'ready');
    assert.equal(k.store.runtime.listPendingWorktreeCleanups(tid).length, 1);

    // archiveTask must retry seatB's persisted discardUnmergedWork=true BEFORE conservative cleanupTask!
    await k.orchestrator.archiveTask(tid);
    assert.equal(removeAttemptsB, 2);
    assert.equal(k.store.runtime.worktreeByPath(wtB.path)?.state, 'removed');
    assert.equal(fs.existsSync(wtB.path), false);
    assert.equal(k.store.runtime.listPendingWorktreeCleanups(tid).length, 0);
  }

  // ---- Blocker 3: batch staffing must NOT persist ephemeral check targets into workspace_members.checks_json ----
  {
    const { repo, wtRoot, cleanup } = mkRepo('swarmide-r2-eph-checks-');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-r2-eph-data-'));
    const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, dataDir, startMcp: false, adapters: makeFakeAdapters() });
    t.after(async () => {
      await k.close();
      cleanup();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const taskA = await k.orchestrator.createTask({
      title: '任务A批量招聘',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'ask',
    });
    const taskB = await k.orchestrator.createTask({
      title: '任务B独立常驻',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'ask',
    });

    // Task A batch-hires ephemeral T + permanent P + permanent C (checks: ['T', 'P'])
    const propA = k.orchestrator.proposeStaffing(taskA.task.id, taskA.task.leadSeatId, '批量招临时T与常驻P和C', [
      {
        handle: 'T',
        ephemeral: true,
        access: 'read',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '临时T', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [],
      },
      {
        handle: 'P',
        ephemeral: false,
        access: 'read',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '常驻P', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: [],
      },
      {
        handle: 'C',
        ephemeral: false,
        access: 'read',
        model: { backend: 'codex', modelId: 'gpt-5', effort: null },
        charter: { responsibility: '常驻审查C', deliverables: [], ownedPaths: [], forbidden: [], autoApproveCommands: [] },
        checks: ['T', 'P'],
      },
    ]);
    await k.orchestrator.decideStaffing({ taskId: taskA.task.id, proposalSeq: propA.proposalSeq, decision: 'approve' });

    // In Task A, task-local C -> ephemeral T AND C -> permanent P both exist
    const tInA = k.store.tasks.seatByHandle(taskA.task.id, 'T')!;
    const pInA = k.store.tasks.seatByHandle(taskA.task.id, 'P')!;
    const cInA = k.store.tasks.seatByHandle(taskA.task.id, 'C')!;
    assert.equal(tInA.ephemeral, true);
    assert.ok(cInA.checks.includes(tInA.id));
    assert.ok(cInA.checks.includes(pInA.id));

    // Raw workspace_members.checks_json for C MUST contain ONLY ['P'], NEVER 'T'!
    const rawChecksRow = databaseForTest(k.store).get(
      'SELECT checks_json FROM members WHERE id = ?',
      k.store.tasks.workspaceMembers(repo).find((member) => member.handle === 'C')?.id,
    );
    assert.deepEqual(JSON.parse(String(rawChecksRow?.checks_json ?? '[]')), ['P']);

    // Task B independently hires permanent T
    await hireSeats(k.orchestrator, taskB.task.id, taskB.task.leadSeatId, [
      { handle: 'T', access: 'read', backend: 'codex', modelId: 'gpt-5' },
    ]);

    // New Task D inherits C, P, permanent T -> C MUST check ONLY P, NEVER resurrect C -> permanent T!
    const taskD = await k.orchestrator.createTask({
      title: '任务D继承检查',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'ask',
    });
    const tInD = k.store.tasks.seatByHandle(taskD.task.id, 'T')!;
    const pInD = k.store.tasks.seatByHandle(taskD.task.id, 'P')!;
    const cInD = k.store.tasks.seatByHandle(taskD.task.id, 'C')!;
    assert.equal(cInD.checks.includes(pInD.id), true);
    assert.equal(cInD.checks.includes(tInD.id), false);
  }
});

test('known exhausted hiring quota creates a user decision and does not activate the seat', async (t) => {
  const env = makeEnv();
  t.after(env.cleanup);
  const { task } = await env.orch.createTask({
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'ask',
  });
  const now = Date.now();
  env.store.runtime.insertQuota({
    backend: 'codex',
    group: null,
    plan: null,
    fetchedAt: now,
    provenance: 'reported',
    windows: [{ name: 'window', windowMinutes: 60, usedFraction: 1, resetsAt: now + 60_000, status: 'exhausted' }],
  });
  const result = (await env.orch.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'propose_staffing', {
    rows: [
      { handle: '候选', access: 'write', model: { backend: 'codex', modelId: 'm', effort: 'low' }, charter: { responsibility: '实现' } },
    ],
  })) as { proposalSeq: import('@swarmide/shared').BoardSeq; status: string };
  assert.equal(result.status, 'awaiting_quota_decision');
  assert.equal(env.store.tasks.seatByHandle(task.id, '候选')?.lifecycle, 'proposed');
  await assert.rejects(
    env.orch.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'resolve_decision', {
      gateSeq: result.proposalSeq,
      decision: 'approve',
    }),
    /未交给主控/,
  );
  const approved = await env.orch.decideStaffing({ taskId: task.id, proposalSeq: result.proposalSeq, decision: 'approve' });
  assert.equal(approved.seats[0]?.permission, 'auto_edit');
  assert.equal(approved.seats[0]?.lifecycle, 'active');
});
