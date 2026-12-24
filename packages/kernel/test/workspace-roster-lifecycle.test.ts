import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RpcEvents, SeatId, StaffingRow } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { KernelError } from '../src/errors';
import { resolveMirrorDir } from '../src/experience/mirror';
import { seatMirrorFilename } from '../src/experience/similarity';
import { createKernel } from '../src/kernel';
import { gitOrThrow } from '../src/worktree/git';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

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

test('workspace roster propagation, dismissal protection & archived isolation', async () => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-roster-lifecycle-');
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters });
  try {
    const t1 = await k.orchestrator.createTask({
      title: 'S1',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const t2 = await k.orchestrator.createTask({
      title: 'S2',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    const tArch = await k.orchestrator.createTask({
      title: 'Archived',
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
      permission: 'auto_edit',
    });
    await k.orchestrator.archiveTask(tArch.task.id);

    // Hire in S1 -> lazily propagates to S2, never to archived
    const [dev1, rev1] = await hireSeats(k.orchestrator, t1.task.id, t1.seats[0]!.id, [
      { handle: '作者', access: 'write', backend: 'codex', modelId: 'gpt-5' },
      { handle: '审查', access: 'read', backend: 'antigravity', modelId: 'gemini-3', checks: ['作者'] },
    ]);
    const slotsOf = (id: string) => k.store.tasks.listTaskSummaries({}, () => 0).find((t) => t.id === id)!.avatarSlots;
    // Hires register as provisioning finishes, so the two first members may take slots 0 and 1 in either order.
    const firstSlots = slotsOf(t1.task.id);
    assert.deepEqual(new Set([firstSlots['作者'], firstSlots['审查']]), new Set([0, 1]));
    const dev2 = k.store.tasks.seatByHandle(t2.task.id, '作者');
    assert.ok(dev2 && !dev2.worktree); // lazy worktree
    assert.equal(k.store.tasks.seatByHandle(tArch.task.id, '作者'), null);

    // Dismissing in S1 removes from workspace roster and dismisses idle copy in S2
    await k.orchestrator.dismissSeat(t1.task.id, rev1!.id, false);
    assert.equal(k.store.tasks.seatByHandle(t2.task.id, '审查'), null);
    assert.equal(
      k.store.tasks.workspaceMembers(repo).some((m) => m.handle === '审查'),
      false,
    );

    // Archived task is read-only for dismissal & staffing
    await assert.rejects(k.orchestrator.dismissSeat(tArch.task.id, dev1!.id, false), /not found|已归档/);
    assert.equal(k.store.tasks.getSeat(t1.task.id, dev1!.id)!.lifecycle, 'active');

    // Avatar slots follow project join order, are shared by every task of the project, and never shift on retirement
    await hireSeats(k.orchestrator, t1.task.id, t1.seats[0]!.id, [{ handle: '测试', access: 'write', backend: 'codex', modelId: 'gpt-5' }]);
    // 审查 retired: its slot stays taken, 作者 keeps its slot, the newcomer takes the next one.
    assert.deepEqual(slotsOf(t1.task.id), { 作者: firstSlots['作者'], 审查: firstSlots['审查'], 测试: 2 });
    assert.deepEqual(slotsOf(t2.task.id), slotsOf(t1.task.id));
  } finally {
    await k.close();
    cleanup();
  }
});

test('a permanent hire registers only after provisioning and survives retry in another task', async (t) => {
  const { repo, wtRoot, base, cleanup } = mkRepo('swarmide-roster-archive-provisioning-');
  const k = await createKernel({
    dataDir: path.join(base, 'data'),
    dbPath: ':memory:',
    worktreeRoot: wtRoot,
    startMcp: false,
    adapters: makeFakeAdapters(),
  });
  const { orchestrator, store, worktrees } = k;
  const createTask = (title: string) =>
    orchestrator.createTask({
      title,
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'test', effort: null },
      permission: 'auto_edit',
    });
  let release!: () => void;
  let enter!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const pending: Promise<unknown>[] = [];
  try {
    const original = await createTask('招聘任务');
    const originalTaskId = original.task.id;
    const createWorktree = worktrees.createSeatWorktree.bind(worktrees);
    t.mock.method(worktrees, 'createSeatWorktree', async (...args: Parameters<typeof createWorktree>) => {
      if (args[0] === originalTaskId) {
        enter();
        await hold;
      }
      return createWorktree(...args);
    });
    const handle = '工作树初始化成员';
    const proposal = orchestrator.proposeStaffing(originalTaskId, original.task.leadSeatId, '招聘', [makeRow(handle, 'write')]);
    const approval = orchestrator.decideStaffing({ taskId: originalTaskId, proposalSeq: proposal.proposalSeq, decision: 'approve' });
    pending.push(approval);
    await Promise.race([entered, approval.then(() => assert.fail('expected provisioning to be in flight'))]);
    assert.equal(store.tasks.seatByHandle(originalTaskId, handle)?.lifecycle, 'provisioning');
    assert.deepEqual(store.tasks.workspaceMembers(repo), []);
    const concurrent = await createTask('初始化期间创建');
    assert.equal(store.tasks.seatByHandle(concurrent.task.id, handle), null);

    const archive = orchestrator.archiveTask(originalTaskId);
    pending.push(archive);
    assert.equal(store.tasks.getTask(originalTaskId)?.status, 'archived');
    release();
    const [result] = await Promise.all([approval, archive]);
    assert.equal(result.seats[0]?.lifecycle, 'approved');
    assert.equal(result.seats[0]?.memberId, null);
    assert.deepEqual(store.tasks.workspaceMembers(repo), []);

    const later = await createTask('归档后创建');
    assert.equal(store.tasks.seatByHandle(later.task.id, handle), null);
    const updates: RpcEvents['seat/updated']['seat'][] = [];
    orchestrator.onEvent((event, payload) => {
      if (event === 'seat/updated') updates.push((payload as RpcEvents['seat/updated']).seat);
    });
    const [registered] = await hireSeats(orchestrator, concurrent.task.id, concurrent.task.leadSeatId, [
      { handle, access: 'write', backend: 'codex', modelId: 'm' },
    ]);
    assert.equal(registered?.lifecycle, 'active');
    assert.ok(registered.memberId);
    assert.equal(store.tasks.seatByHandle(later.task.id, handle)?.memberId, registered.memberId);
    assert.equal(store.tasks.seatByHandle(originalTaskId, handle)?.memberId, null);
    assert.ok(updates.some((seat) => seat.id === registered.id && seat.memberId === registered.memberId));
  } finally {
    release();
    await Promise.allSettled(pending);
    await k.close();
    cleanup();
  }
});

test('in-place seat rename updates seat, workspace roster, cross-session siblings, experiences, and Markdown mirror', async () => {
  const repoDir = mkTmpDir('swarmide-roster-rename-repo-');
  const dataDir = mkTmpDir('swarmide-roster-rename-data-');
  const kernel = await createKernel({
    dataDir,
    dbPath: path.join(dataDir, 'kernel.sqlite'),

    adapters: makeFakeAdapters(false),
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
    const t2UiSeat = kernel.store.tasks.seatByHandle(t2, 'ui-views')!;
    assert.ok(t2UiSeat);

    // Create 2 seat-scoped experiences on ui-views
    await kernel.orchestrator.experience.create({
      projectDir: repoDir,
      scope: 'seat',
      seatHandle: 'ui-views',
      category: 'convention',
      title: '桌面端弹窗遵循 Radix 焦点管理',
      detail: '关闭 Sheet 时需把焦点归还给触发按钮。',
    });
    await kernel.orchestrator.experience.create({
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

    const renamed = await kernel.orchestrator.renameSeat(t1, uiSeat.id, '界面开发');

    assert.equal(renamed.seat.id, uiSeat.id);
    assert.equal(renamed.seat.handle, '界面开发');
    assert.equal('migratedExperiences' in renamed, false);
    assert.ok(renamed.renamedSeatIds.includes(uiSeat.id));
    assert.ok(renamed.renamedSeatIds.includes(t2UiSeat.id));
    const renamedEv = kernel.store.board
      .page(t1, undefined, 50)
      .find((e) => (e.payload as { type?: string } | null)?.type === 'seat_renamed');
    assert.ok(renamedEv);
    assert.equal('migratedExperiences' in (renamedEv.payload as Record<string, unknown>), false);

    // Sibling task seat handle updated in place
    assert.equal(kernel.store.tasks.getSeat(t2, t2UiSeat.id)!.handle, '界面开发');

    // Workspace roster & checks_json updated
    const roster = kernel.store.tasks.workspaceMembers(repoDir);
    assert.ok(roster.some((m) => m.handle === '界面开发'));
    assert.ok(!roster.some((m) => m.handle === 'ui-views'));
    const reviewerRoster = roster.find((m) => m.handle === 'ui-reviewer')!;
    assert.deepEqual(reviewerRoster.checksHandles, ['界面开发']);

    // Experiences migrated to new handle; old handle has 0
    const newExps = await kernel.orchestrator.experience.list({ projectDir: repoDir, scope: 'seat', seatHandle: '界面开发' });
    const oldExps = await kernel.orchestrator.experience.list({ projectDir: repoDir, scope: 'seat', seatHandle: 'ui-views' });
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

test('retirement notice in a task with a busy roster copy links to that copy', async (t) => {
  const { repo, wtRoot, cleanup } = mkRepo('swarmide-roster-copy-id-');
  const k = await createKernel({ dbPath: ':memory:', worktreeRoot: wtRoot, startMcp: false, adapters: makeFakeAdapters() });
  t.after(async () => {
    await k.close();
    cleanup();
  });
  const createTask = (title: string) =>
    k.orchestrator.createTask({
      title,
      projectDir: repo,
      lead: { backend: 'claude-code', modelId: 'm', effort: null },
      permission: 'ask',
    });
  const source = await createTask('Source');
  const [original] = await hireSeats(k.orchestrator, source.task.id, source.task.leadSeatId, [
    { handle: '审查', access: 'read', backend: 'codex', modelId: 'm' },
  ]);
  const target = await createTask('Target');
  const copy = k.store.tasks.seatByHandle(target.task.id, '审查')!;
  assert.notEqual(copy.id, original!.id);
  k.store.tasks.updateSeat(target.task.id, copy.id, { runtime: 'running' });
  await k.orchestrator.dismissSeat(source.task.id, original!.id, false);
  const event = k.store.board.lastSystemEvent(target.task.id, 'workspace_member_dismissed')!;
  const payload = event.payload as { seatId: SeatId; links: { seat: SeatId } };
  assert.equal(payload.seatId, copy.id);
  assert.equal(payload.links.seat, copy.id);
  assert.equal(k.store.tasks.getSeat(target.task.id, copy.id)?.lifecycle, 'active');
});
