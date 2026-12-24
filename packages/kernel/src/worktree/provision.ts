import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, Seat, SeatId, TaskId, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import type { KeyedMutex } from '../util/emitter';
import { shortOf } from '../util/ids';
import { markEnvironmentPending } from './environment-store';
import { discardWorktreeCheckout, gitExec, gitOrThrow, revParse } from './git';
import type { ProjectInspection } from './worktree-types';

export interface WorktreeProvisionDeps {
  readonly store: Store;
  readonly mutex: KeyedMutex;
  readonly now: () => number;
  rootDir(): AbsPath;
  inspectProject(projectDir: AbsPath): Promise<ProjectInspection>;
  cloneDependencies(repoRoot: AbsPath, wtPath: AbsPath): Promise<string[]>;
}

const slugifySeat = (handle: string, seatId: SeatId): string => {
  const ascii = handle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  const tail = shortOf(seatId, 6);
  return ascii ? `${ascii}-${tail}` : `seat-${tail}`;
};

export async function createIsolatedIntegration(
  deps: WorktreeProvisionDeps,
  taskId: TaskId,
  project: ProjectInspection,
  register: (wt: WorktreeInfo) => void,
): Promise<WorktreeInfo> {
  const { repoRoot, repoHash, baseSha } = project;
  if (!repoRoot || !repoHash) throw new KernelError('conflict', '当前目录不是 Git 仓库，无法创建独立工作树');
  if (!baseSha) throw new KernelError('conflict', 'Git 仓库尚无任何提交（HEAD 不存在），请先做出初始提交后再使用独立工作树');
  return deps.mutex.run(repoRoot, async () => {
    const taskShort = shortOf(taskId, 8);
    const branch = `swarm/${taskShort}/_integration`;
    const wtPath = path.join(deps.rootDir(), repoHash, taskShort, '_integration');
    let createdBranch = false;
    try {
      const res = await checkoutWorktree(deps, repoRoot, branch, wtPath, baseSha);
      createdBranch = res.createdBranch;
      const wt: WorktreeInfo = {
        taskId,
        seatId: null,
        repoRoot,
        path: wtPath,
        branch,
        baseSha,
        headSha: res.headSha,
        dirty: false,
        clonedDeps: res.clonedDeps,
        state: 'ready',
        createdAt: deps.now(),
      };
      register(wt);
      return wt;
    } catch (err) {
      await discardWorktreeCheckout(repoRoot, wtPath, branch, createdBranch);
      await gitExec(repoRoot, ['worktree', 'prune']).catch(() => undefined);
      try {
        const taskDir = path.dirname(wtPath);
        if (fs.existsSync(taskDir) && fs.readdirSync(taskDir).length === 0) fs.rmdirSync(taskDir);
      } catch {
        /* best-effort */
      }
      throw err;
    }
  });
}

export async function ensureIntegration(deps: WorktreeProvisionDeps, taskId: TaskId): Promise<WorktreeInfo | null> {
  const task = deps.store.tasks.getTask(taskId);
  if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
  if (!task.projectDir) return null;

  const canUpgradeHolder = (h: Seat, dirty: boolean) =>
    !dirty && h.runtime === 'idle' && !h.currentSessionId && deps.store.workflow.assignmentsOf(taskId, h.id).length === 0;
  const ext = deps.store.tasks.taskExt(taskId);
  let pendingNonGitUpgrade = false;
  if (ext.nonGit) {
    const holder = nonGitLockHolder(deps.store, taskId, null);
    const probe = await deps.inspectProject(task.projectDir);
    if (!probe.isGit || !probe.repoRoot || !probe.repoHash || (holder && (!probe.baseSha || !canUpgradeHolder(holder, probe.dirty))))
      return null;
    pendingNonGitUpgrade = true;
  }

  const existing = deps.store.runtime.worktree(taskId, null);
  if (existing && fs.existsSync(existing.path)) return existing;

  const info = await deps.inspectProject(task.projectDir);
  if (!info.isGit || !info.repoRoot || !info.repoHash) {
    deps.store.tasks.updateTaskExt(taskId, { nonGit: true, repoRoot: null, targetBranch: null });
    return null;
  }
  if (!info.baseSha) throw new KernelError('conflict', 'Git 仓库尚无任何提交（HEAD 不存在），请先做出初始提交后再雇佣写岗');

  return deps.mutex.run(info.repoRoot, async () => {
    const again = deps.store.runtime.worktree(taskId, null);
    if (again && fs.existsSync(again.path)) return again;

    // A task may hire its first writer long after the main checkout has changed.
    const target = deps.store.tasks.taskExt(taskId).targetBranch;
    if (target && target !== (info.targetBranch ?? 'HEAD'))
      throw new KernelError('conflict', '任务的目标分支是 ' + target + '，请先切回后再创建工作树');

    let upgradeHolder: Seat | null = null;
    if (pendingNonGitUpgrade || deps.store.tasks.taskExt(taskId).nonGit) {
      const liveHolder = nonGitLockHolder(deps.store, taskId, null);
      if (liveHolder) {
        const liveProbe = await deps.inspectProject(task.projectDir!);
        if (!liveProbe.isGit || !liveProbe.baseSha || !canUpgradeHolder(liveHolder, liveProbe.dirty)) return null;
        upgradeHolder = liveHolder;
      }
    }

    const taskShort = shortOf(taskId, 8),
      branch = `swarm/${taskShort}/_integration`,
      wtPath = path.join(deps.rootDir(), info.repoHash!, taskShort, '_integration');
    const createdCheckouts: Array<{ wtPath: AbsPath; branch: string; createdBranch: boolean }> = [];
    let holderRecorded = false,
      holderCheckout: { wtPath: AbsPath; branch: string; createdBranch: boolean } | null = null;
    try {
      const { headSha, clonedDeps, createdBranch } = await checkoutWorktree(deps, info.repoRoot!, branch, wtPath, info.baseSha!);
      createdCheckouts.push({ wtPath, branch, createdBranch });
      let holderWt: { seatId: SeatId; wtPath: AbsPath; branch: string; baseSha: string; headSha: string; clonedDeps: string[] } | null =
        null;
      if (upgradeHolder && !deps.store.runtime.worktree(taskId, upgradeHolder.id)) {
        const slug = slugifySeat(upgradeHolder.handle, upgradeHolder.id),
          hBranch = `swarm/${taskShort}/${slug}`,
          hPath = path.join(path.dirname(wtPath), slug);
        const hRes = await checkoutWorktree(deps, info.repoRoot!, hBranch, hPath, headSha);
        holderCheckout = { wtPath: hPath, branch: hBranch, createdBranch: hRes.createdBranch };
        createdCheckouts.push(holderCheckout);
        holderWt = {
          seatId: upgradeHolder.id,
          wtPath: hPath,
          branch: hBranch,
          baseSha: headSha,
          headSha: hRes.headSha,
          clonedDeps: hRes.clonedDeps,
        };
      }
      const now = deps.now();
      deps.store.tx(() => {
        if (upgradeHolder) {
          const cur = deps.store.tasks.getSeat(taskId, upgradeHolder.id);
          if (cur && cur.lifecycle !== 'dismissed' && cur.lifecycle !== 'failed_provisioning' && !canUpgradeHolder(cur, info.dirty)) {
            throw new KernelError('conflict', `成员 @${cur.handle} 状态已变化，无法热升级为多工作树模式`);
          }
          deps.store.tasks.clearNonGitWriter(taskId);
        }
        deps.store.tasks.updateTask(taskId, { integrationBranch: branch, baseSha: info.baseSha! }, now);
        deps.store.tasks.updateTaskExt(taskId, {
          repoRoot: info.repoRoot!,
          targetBranch: info.targetBranch ?? 'HEAD',
          nonGit: false,
          mainDirtyAtStart: info.dirty,
        });
        recordWorktree(deps.store, taskId, null, info.repoRoot!, wtPath, branch, info.baseSha!, headSha, clonedDeps, now);
        const curHolder = holderWt ? deps.store.tasks.getSeat(taskId, holderWt.seatId) : null;
        if (holderWt && curHolder && curHolder.lifecycle !== 'dismissed' && curHolder.lifecycle !== 'failed_provisioning') {
          recordWorktree(
            deps.store,
            taskId,
            holderWt.seatId,
            info.repoRoot!,
            holderWt.wtPath,
            holderWt.branch,
            holderWt.baseSha,
            holderWt.headSha,
            holderWt.clonedDeps,
            now,
          );
          holderRecorded = true;
        }
      });
    } catch (err) {
      for (const item of createdCheckouts.reverse())
        await discardWorktreeCheckout(info.repoRoot!, item.wtPath, item.branch, item.createdBranch);
      throw err;
    }
    if (holderCheckout && !holderRecorded)
      await discardWorktreeCheckout(info.repoRoot!, holderCheckout.wtPath, holderCheckout.branch, holderCheckout.createdBranch);
    return deps.store.runtime.worktree(taskId, null)!;
  });
}

async function checkoutWorktree(
  deps: Pick<WorktreeProvisionDeps, 'cloneDependencies'>,
  repoRoot: AbsPath,
  branch: string,
  wtPath: AbsPath,
  baseSha: string,
): Promise<{ headSha: string; clonedDeps: string[]; createdBranch: boolean }> {
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  const exists = (await gitExec(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
  await gitOrThrow(repoRoot, exists ? ['worktree', 'add', wtPath, branch] : ['worktree', 'add', '-b', branch, wtPath, baseSha]);
  try {
    return {
      headSha: exists ? await revParse(wtPath) : baseSha,
      clonedDeps: await deps.cloneDependencies(repoRoot, wtPath),
      createdBranch: !exists,
    };
  } catch (err) {
    await discardWorktreeCheckout(repoRoot, wtPath, branch, !exists);
    throw err;
  }
}

function recordWorktree(
  store: Store,
  taskId: TaskId,
  seatId: SeatId | null,
  repoRoot: AbsPath,
  wtPath: AbsPath,
  branch: string,
  baseSha: string,
  headSha: string,
  clonedDeps: string[],
  createdAt: number,
): WorktreeInfo {
  const prior = store.runtime.worktreeByPath(wtPath);
  if (prior?.state === 'removed' && prior.taskId === taskId && prior.seatId === seatId) {
    return store.tx(() => {
      store.runtime.updateWorktree(wtPath, { state: 'ready', baseSha, headSha, clonedDeps });
      const revived = store.runtime.worktreeByPath(wtPath)!;
      if (seatId) markEnvironmentPending(store, revived);
      return revived;
    });
  }
  const wt: WorktreeInfo = {
    taskId,
    seatId,
    repoRoot,
    path: wtPath,
    branch,
    baseSha,
    headSha,
    dirty: false,
    clonedDeps,
    state: 'ready',
    createdAt,
  };
  store.tx(() => {
    store.runtime.insertWorktree(wt);
    // Nobody works in the integration worktree of an ordinary task, so only seat worktrees are initialized.
    if (seatId) markEnvironmentPending(store, wt);
  });
  return wt;
}

function nonGitLockHolder(store: Store, taskId: TaskId, except: SeatId | null): Seat | null {
  const onDuty = (s: Seat | null): s is Seat => s !== null && s.lifecycle !== 'dismissed' && s.lifecycle !== 'failed_provisioning';
  const holderId = store.tasks.nonGitWriter(taskId);
  if (holderId) {
    const holder = holderId !== except ? store.tasks.getSeat(taskId, holderId) : null;
    return onDuty(holder) ? holder : null;
  }
  return (
    store.tasks
      .listSeats(taskId)
      .find(
        (s) =>
          s.id !== except &&
          s.access === 'write' &&
          s.role === 'member' &&
          s.lifecycle === 'active' &&
          store.tasks.seatExt(taskId, s.id).proposalSeq !== null,
      ) ?? null
  );
}

export async function createSeatWorktree(deps: WorktreeProvisionDeps, taskId: TaskId, seat: Seat): Promise<WorktreeInfo | null> {
  const task = deps.store.tasks.getTask(taskId);
  if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
  if (!task.projectDir) return null;

  const integration = await ensureIntegration(deps, taskId);
  if (!integration) {
    const blocker = nonGitLockHolder(deps.store, taskId, seat.id);
    if (blocker) {
      const probe = await deps.inspectProject(task.projectDir).catch(() => null);
      throw new KernelError(
        'conflict',
        probe?.isGit
          ? `目录 ${task.projectDir} 虽已是 Git 仓库，但本任务仍处于历史单写岗锁模式（写锁由 @${blocker.handle} 持有），暂无法启用第二个写岗。请先解雇 @${blocker.handle} 后再重试，或改为只读成员 / 新开会话。`
          : `目录 ${task.projectDir} 不是 Git 仓库，已降级为单写岗锁（当前已有写岗 @${blocker.handle}）。请先 git init 或改为只读成员。`,
      );
    }
    deps.store.tasks.setNonGitWriter(taskId, seat.id);
    return null;
  }

  return deps.mutex.run(integration.repoRoot, async () => {
    const existing = deps.store.runtime.worktree(taskId, seat.id);
    if (existing && fs.existsSync(existing.path)) return existing;

    const taskShort = shortOf(taskId, 8);
    const seatSlug = slugifySeat(seat.handle, seat.id);
    const branch = `swarm/${taskShort}/${seatSlug}`;
    const wtPath = path.join(path.dirname(integration.path), seatSlug);
    const baseSha = await revParse(integration.path);
    const { headSha, clonedDeps } = await checkoutWorktree(deps, integration.repoRoot, branch, wtPath, baseSha);
    return recordWorktree(deps.store, taskId, seat.id, integration.repoRoot, wtPath, branch, baseSha, headSha, clonedDeps, deps.now());
  });
}
