/**
 * Regression & integration tests for SwarmIDE self-hosting fixes:
 * 1. Worktree cleanup build-artifact whitelist (`dist/`, `coverage/`, `*.tsbuildinfo` vs `.env` / `scratch/`)
 * 2. Atomic dirty-worktree sync (`sync_worktree` with `stashDirty: true` + conflict rollback)
 * 3. Main-branch `mergeApply` resilience with non-overlapping staged changes
 * 4. Lead review arbitration (`arbitrate_review`) & auto-clearing `review_escalation`
 * 5. In-place seat rename (`seat/rename` & `rename_seat`) with workspace roster + experience + mirror migration
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AssignmentId, SeatId, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { KernelError } from '../src/errors';
import { resolveMirrorDir } from '../src/experience/mirror';
import { seatMirrorFilename } from '../src/experience/similarity';
import { createKernel } from '../src/kernel';
import { gitOrThrow } from '../src/worktree/git';
import { board, FlowAdapter, makeEnv, newTask } from './helpers/flow';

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
    permission: access === 'write' ? 'auto_edit' : 'read_only',
    access,
    checks,
    candidateId: null,
  };
}

test('worktree cleanup whitelists regenerable gitignored build artifacts (dist/coverage/tsbuildinfo) but still protects .env and scratch/', async () => {
  const repoDir = mkTmpDir('swarm-fix-wt-repo-');
  const wtRoot = mkTmpDir('swarm-fix-wt-root-');
  const prevRoot = process.env.SWARMIDE_WORKTREE_ROOT;
  process.env.SWARMIDE_WORKTREE_ROOT = wtRoot;
  const env = makeEnv();
  try {
    await initGitRepo(repoDir);
    const created = await env.orch.createTask({
      title: 'wt-cleanup',
      projectDir: repoDir,
      lead: { backend: 'antigravity', modelId: 'm', effort: null },
      permission: 'auto_edit',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const prop = env.orch.proposeStaffing(taskId, leadId, 'hire', [makeRow('界面开发', 'write')]);
    const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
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
  } finally {
    env.cleanup();
    if (prevRoot === undefined) delete process.env.SWARMIDE_WORKTREE_ROOT;
    else process.env.SWARMIDE_WORKTREE_ROOT = prevRoot;
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test('sync_worktree with stashDirty atomically syncs non-overlapping dirty/untracked edits and rolls back cleanly on conflict', async () => {
  const repoDir = mkTmpDir('swarm-fix-sync-repo-');
  const wtRoot = mkTmpDir('swarm-fix-sync-root-');
  const prevRoot = process.env.SWARMIDE_WORKTREE_ROOT;
  process.env.SWARMIDE_WORKTREE_ROOT = wtRoot;
  const env = makeEnv();
  try {
    await initGitRepo(repoDir);
    const created = await env.orch.createTask({
      title: 'wt-cleanup',
      projectDir: repoDir,
      lead: { backend: 'antigravity', modelId: 'm', effort: null },
      permission: 'auto_edit',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const prop = env.orch.proposeStaffing(taskId, leadId, 'hire', [makeRow('内核开发', 'write'), makeRow('界面开发', 'write')]);
    const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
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
    const skipped = (await env.orch.handleMcpTool(
      { taskId, seatId: leadId, role: 'lead' },
      'sync_worktree',
      { seatHandle: '界面开发' },
    )) as { results: Array<{ status: string }> };
    assert.equal(skipped.results[0]!.status, 'skipped');

    // With stashDirty=true, sync succeeds atomically and preserves local dirty + untracked edits!
    const synced = (await env.orch.handleMcpTool(
      { taskId, seatId: leadId, role: 'lead' },
      'sync_worktree',
      { seatHandle: '界面开发', stashDirty: true },
    )) as { results: Array<{ status: string; stashed?: boolean }> };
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

    const conflicted = (await env.orch.handleMcpTool(
      { taskId, seatId: leadId, role: 'lead' },
      'sync_worktree',
      { seatHandle: '界面开发', stashDirty: true },
    )) as { results: Array<{ status: string; head: string | null }> };
    assert.equal(conflicted.results[0]!.status, 'conflict');
    assert.equal((await gitOrThrow(uiWt.path, ['rev-parse', 'HEAD'])).trim(), headBeforeConflict);
    // Author's dirty edits and untracked file remain completely intact!
    assert.equal(fs.readFileSync(path.join(uiWt.path, 'shared.txt'), 'utf8'), 'from-ui-dirty\n');
    assert.equal(fs.readFileSync(path.join(uiWt.path, 'wip-component.tsx'), 'utf8'), 'export const Draft = () => null;\n');
  } finally {
    env.cleanup();
    if (prevRoot === undefined) delete process.env.SWARMIDE_WORKTREE_ROOT;
    else process.env.SWARMIDE_WORKTREE_ROOT = prevRoot;
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test('mergeApply succeeds when main working tree has non-overlapping staged changes and preserves them', async () => {
  const repoDir = mkTmpDir('swarm-fix-merge-repo-');
  const wtRoot = mkTmpDir('swarm-fix-merge-root-');
  const prevRoot = process.env.SWARMIDE_WORKTREE_ROOT;
  process.env.SWARMIDE_WORKTREE_ROOT = wtRoot;
  const env = makeEnv();
  try {
    await initGitRepo(repoDir);
    const created = await env.orch.createTask({
      title: 'wt-cleanup',
      projectDir: repoDir,
      lead: { backend: 'antigravity', modelId: 'm', effort: null },
      permission: 'auto_edit',
    });
    const taskId = created.task.id;
    const leadId = created.task.leadSeatId;
    const prop = env.orch.proposeStaffing(taskId, leadId, 'hire', [makeRow('开发', 'write')]);
    const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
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
  } finally {
    env.cleanup();
    if (prevRoot === undefined) delete process.env.SWARMIDE_WORKTREE_ROOT;
    else process.env.SWARMIDE_WORKTREE_ROOT = prevRoot;
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  }
});

test('arbitrate_review demotes premise-violating blockers, accepts delivery, and auto-resolves pending review_escalation', async () => {
  const env = makeEnv();
  try {
    const { taskId, leadId } = await newTask(env, 'antigravity');
    const prop = env.orch.proposeStaffing(taskId, leadId, 'hire', [makeRow('内核开发'), makeRow('内核审查')]);
    const { seats } = await env.orch.decideStaffing({ taskId, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const author = seats.find((s) => s.handle === '内核开发')!;
    const checker = seats.find((s) => s.handle === '内核审查')!;
    const mcp = (seatId: SeatId, role: 'lead' | 'member', tool: string, args: Record<string, unknown>) =>
      env.orch.handleMcpTool({ taskId, seatId, role }, tool, args) as Promise<Record<string, unknown>>;

    const asg = (await mcp(leadId, 'lead', 'assign', {
      seatHandle: '内核开发',
      brief: '实现经验库单进程单连接服务',
      checkers: ['内核审查'],
    })) as { assignment: { id: AssignmentId } };
    const assignmentId = asg.assignment.id;

    // 2 rounds of false blockers -> triggers escalated + review_escalation card
    const falseBlockers = [
      { file: 'src/service.ts', line: 10, repro: '打开双连接并发写入', why: '跨连接并发竞争' },
      { file: 'src/service.ts', line: 42, repro: '传入 CRLF 换行', why: '未统一 CRLF/LF' },
    ];
    for (const round of [1, 2]) {
      await mcp(author.id, 'member', 'submit_for_review', { summary: `第 ${round} 轮`, checker: '内核审查' });
      await mcp(checker.id, 'member', 'review_verdict', {
        assignmentId,
        round,
        reviewedSha: 'no-git-commit',
        verdict: 'changes_requested',
        blockers: falseBlockers,
      });
    }
    assert.equal(env.store.getAssignment(taskId, assignmentId)!.state, 'escalated');
    const gateBefore = board(env, taskId).find((e) => (e.payload as { type?: string } | null)?.type === 'review_escalation')!;
    assert.equal((gateBefore.payload as { status: string }).status, 'pending');

    // Short rationale is rejected
    await assert.rejects(
      mcp(leadId, 'lead', 'arbitrate_review', { assignmentId, round: 2, demoteIndices: [0], rationale: '太短' }),
      (err: unknown) => err instanceof KernelError && err.code === 'bad_request',
    );

    // Partial demotion: demote index 0 -> 1 blocker remains
    const partial = await mcp(leadId, 'lead', 'arbitrate_review', {
      assignmentId,
      round: 2,
      demoteIndices: [0],
      rationale: '内核明确是单进程单连接单写者架构，双连接并发假设脱离架构前提',
    });
    assert.equal(partial.demotedCount, 1);
    assert.equal(partial.remainingBlockers, 1);
    assert.equal(partial.state, 'escalated');

    // Demote remaining blocker -> delivery becomes accepted and pending escalation gate auto-resolves!
    const finalRes = await mcp(leadId, 'lead', 'arbitrate_review', {
      assignmentId,
      round: 2,
      demoteAll: true,
      rationale: 'CRLF 换行归一化属于非阻断建议项，不影响主功能与验收标准',
    });
    assert.equal(finalRes.demotedCount, 1);
    assert.equal(finalRes.remainingBlockers, 0);
    assert.equal(finalRes.state, 'accepted');
    assert.equal(env.store.getAssignment(taskId, assignmentId)!.state, 'accepted');

    const gateAfter = env.store.getEvent(taskId, gateBefore.seq)!;
    assert.equal((gateAfter.payload as { status: string }).status, 'resolved');

    // Audited suggestions recorded on the verdict
    const verdicts = env.store.verdicts(taskId, assignmentId, 2);
    assert.equal(verdicts[0]!.verdict, 'approve');
    assert.equal(verdicts[0]!.blockers.length, 0);
    assert.ok(verdicts[0]!.suggestions.some((s) => s.includes('[主控仲裁降级]')));

    // Lead can now accept_and_merge cleanly!
    const merged = await mcp(leadId, 'lead', 'accept_and_merge', { assignmentId });
    assert.equal(merged.status, 'accepted_no_worktree');
  } finally {
    env.cleanup();
  }
});

test('in-place seat rename updates seat, workspace roster, cross-session siblings, experiences, and Markdown mirror', async () => {
  const repoDir = mkTmpDir('swarm-fix-rename-repo-');
  const dataDir = mkTmpDir('swarm-fix-rename-data-');
  const kernel = await createKernel({
    dataDir,
    dbPath: path.join(dataDir, 'kernel.sqlite'),
    rosterPath: path.join(dataDir, 'roster.md'),
    adapters: {
      'claude-code': new FlowAdapter('claude-code', 'native'),
      codex: new FlowAdapter('codex', 'native'),
      antigravity: new FlowAdapter('antigravity', 'native'),
    },
  });
  try {
    await initGitRepo(repoDir);
    const created1 = await kernel.orchestrator.createTask({
      title: 'rename-t1',
      projectDir: repoDir,
      lead: { backend: 'antigravity', modelId: 'm', effort: null },
      permission: 'auto_edit',
    });
    const t1 = created1.task.id;
    const lead1 = created1.task.leadSeatId;
    const prop = kernel.orchestrator.proposeStaffing(t1, lead1, 'hire', [
      makeRow('ui-views', 'read'),
      makeRow('ui-reviewer', 'read', ['ui-views']),
    ]);
    const { seats } = await kernel.orchestrator.decideStaffing({ taskId: t1, proposalSeq: prop.proposalSeq, decision: 'approve' });
    const uiSeat = seats.find((s) => s.handle === 'ui-views')!;

    // Create a second task in the same workspace -> inherits ui-views and ui-reviewer
    const created2 = await kernel.orchestrator.createTask({
      title: 'rename-t2',
      projectDir: repoDir,
      lead: { backend: 'antigravity', modelId: 'm', effort: null },
      permission: 'auto_edit',
    });
    const t2 = created2.task.id;
    const t2UiSeat = kernel.store.seatByHandle(t2, 'ui-views')!;
    assert.ok(t2UiSeat);

    // Create 2 seat-scoped experiences on ui-views
    kernel.orchestrator.createExperience({
      projectDir: repoDir,
      scope: 'seat',
      seatHandle: 'ui-views',
      category: 'convention',
      title: '桌面端弹窗遵循 Radix 焦点管理',
      detail: '关闭 Sheet 时需把焦点归还给触发按钮。',
    });
    kernel.orchestrator.createExperience({
      projectDir: repoDir,
      scope: 'seat',
      seatHandle: 'ui-views',
      category: 'pitfall',
      title: '翻页刷新避免丢失已加载页数',
      detail: '后台刷新需保持已加载深度。',
    });

    const mirrorDir = resolveMirrorDir(dataDir, repoDir);
    const oldMirrorFile = path.join(mirrorDir, seatMirrorFilename('ui-views'));
    const newMirrorFile = path.join(mirrorDir, seatMirrorFilename('界面开发'));
    assert.equal(fs.existsSync(oldMirrorFile), true);

    // Collision with existing handle in task is rejected
    await assert.rejects(
      kernel.orchestrator.renameSeat(t1, uiSeat.id, 'ui-reviewer'),
      (err: unknown) => err instanceof KernelError && err.code === 'conflict',
    );

    // Rename ui-views -> 界面开发 via MCP tool `rename_seat`
    const renamed = (await kernel.orchestrator.handleMcpTool(
      { taskId: t1, seatId: lead1, role: 'lead' },
      'rename_seat',
      { seatHandle: 'ui-views', newHandle: '界面开发' },
    )) as { seat: { id: SeatId; handle: string }; migratedExperiences: number; renamedSeatIds: SeatId[] };

    assert.equal(renamed.seat.id, uiSeat.id);
    assert.equal(renamed.seat.handle, '界面开发');
    assert.equal(renamed.migratedExperiences, 2);
    assert.ok(renamed.renamedSeatIds.includes(uiSeat.id));
    assert.ok(renamed.renamedSeatIds.includes(t2UiSeat.id));

    // Sibling task seat handle updated in place
    assert.equal(kernel.store.getSeat(t2, t2UiSeat.id)!.handle, '界面开发');

    // Workspace roster & checks_json updated
    const roster = kernel.store.workspaceMembers(repoDir);
    assert.ok(roster.some((m) => m.handle === '界面开发'));
    assert.ok(!roster.some((m) => m.handle === 'ui-views'));
    const reviewerRoster = roster.find((m) => m.handle === 'ui-reviewer')!;
    assert.deepEqual(reviewerRoster.checksHandles, ['界面开发']);

    // Experiences migrated to new handle; old handle has 0
    const newExps = kernel.orchestrator.listExperiences({ projectDir: repoDir, scope: 'seat', seatHandle: '界面开发' });
    const oldExps = kernel.orchestrator.listExperiences({ projectDir: repoDir, scope: 'seat', seatHandle: 'ui-views' });
    assert.equal(newExps.entries.length, 2);
    assert.equal(oldExps.entries.length, 0);

    // Markdown mirror migrated: old file removed, new file written
    assert.equal(fs.existsSync(oldMirrorFile), false);
    assert.equal(fs.existsSync(newMirrorFile), true);
    assert.ok(fs.readFileSync(newMirrorFile, 'utf8').includes('桌面端弹窗遵循 Radix 焦点管理'));
  } finally {
    await kernel.close();
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
