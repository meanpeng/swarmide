import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AbsPath, BoardEvent, MergePreviewResult, Seat, SeatId, Task, TaskId, WorktreeCleanupReport, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { KeyedMutex } from '../util/emitter';
import { sha256, shortOf } from '../util/ids';
import { assertManagedCheckout, captureCheckpoint, forkCheckpointBase, restoreCheckpoint, type GitCheckpoint } from './checkpoints';
import { gitExec, gitOrThrow } from './git';

export interface ProjectInspection {
  isGit: boolean; repoRoot: AbsPath | null; repoHash: string | null;
  targetBranch: string | null; baseSha: string | null; dirty: boolean;
}
export interface AutoCommitResult { committed: boolean; sha: string; diffStat: string; }
export interface IntegrateResult { status: 'merged' | 'conflict' | 'up_to_date'; integrationHead: string; conflictFiles: string[]; }
export type { MergePreviewResult } from '@swarmide/shared';
export interface MergeApplyResult { status: 'merged' | 'stale' | 'conflict'; mergedSha: string | null; conflictFiles?: string[]; receipt?: BoardEvent; }
export interface SyncResult {
  status: 'up_to_date' | 'fast_forward' | 'merged' | 'conflict' | 'skipped';
  head: string | null; conflictFiles: string[]; reason: string | null; stashed?: boolean;
}
export interface CleanupOptions { keepPaths?: Map<AbsPath, string>; }
export interface WorktreeManagerOptions { worktreeRoot?: AbsPath; cloneDepDirs?: string[]; now?: () => number; }
export interface TaskWorktreeRestore {
  worktree: WorktreeInfo;
  recoveryRef: string;
  target?: { checkpoint: GitCheckpoint; state: WorktreeInfo['state']; baseSha: string };
}

const FORBIDDEN_CLONE = new Set(['.venv', 'venv', 'env', '.conda', '__pycache__']);
const REGENERABLE_IGNORED = new Set([
  'dist', 'build', 'out', 'coverage', '.turbo', '.next', '.nuxt', '.vite', '.cache',
  '.parcel-cache', '.rollup.cache', '.svelte-kit', '.output', 'storybook-static',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache',
]);
const GIT_ID = ['-c', 'user.name=SwarmIDE Kernel', '-c', 'user.email=kernel@swarmide.local'];

const defaultWorktreeRoot = (): AbsPath =>
  process.env.SWARMIDE_WORKTREE_ROOT
    ? path.resolve(process.env.SWARMIDE_WORKTREE_ROOT)
    : path.join(process.env.SWARMIDE_DATA_DIR ?? path.join(os.homedir(), 'Library/Application Support/SwarmIDE'), 'worktrees');

const slugifySeat = (handle: string, seatId: SeatId): string => {
  const ascii = handle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  const tail = shortOf(seatId, 6);
  return ascii ? `${ascii}-${tail}` : `seat-${tail}`;
};

const copyCowDir = (src: string, dst: string): Promise<boolean> =>
  process.platform !== 'darwin'
    ? Promise.resolve(false)
    : new Promise((resolve) => execFile('cp', ['-c', '-R', src, dst], { timeout: 60_000 }, (err) => resolve(!err)));

const parsePorcelainPaths = (stdout: string): string[] =>
  stdout.split('\n').filter((l) => l.length >= 4).map((l) => {
    const raw = l.slice(3).trim();
    return (raw.includes(' -> ') ? raw.split(' -> ').pop()!.trim() : raw).replace(/^"|"$/g, '');
  });

const revParse = async (dir: AbsPath, ref = 'HEAD') => (await gitOrThrow(dir, ['rev-parse', ref])).trim();
const isAncestor = async (dir: AbsPath, a: string, b: string) => (await gitExec(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;
const unmergedFiles = async (dir: AbsPath) => (await gitExec(dir, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((l) => l.trim()).filter(Boolean);

async function pushStash(dir: AbsPath, msg: string): Promise<{ ok: boolean; err: string }> {
  const before = (await gitExec(dir, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).stdout.trim();
  const res = await gitExec(dir, [...GIT_ID, 'stash', 'push', '--include-untracked', '-m', msg]);
  const after = (await gitExec(dir, ['rev-parse', '--verify', '--quiet', 'refs/stash'])).stdout.trim();
  return res.code === 0 && Boolean(after) && after !== before
    ? { ok: true, err: '' }
    : { ok: false, err: (res.stderr || res.stdout).trim().slice(0, 200) || 'git stash 失败' };
}

async function popStash(dir: AbsPath, allowFallback = false): Promise<{ ok: boolean; conflictFiles: string[]; err: string }> {
  let res = await gitExec(dir, ['stash', 'pop', '--index']);
  if (res.code !== 0 && allowFallback) res = await gitExec(dir, ['stash', 'pop']);
  if (res.code === 0) return { ok: true, conflictFiles: [], err: '' };
  return { ok: false, conflictFiles: await unmergedFiles(dir), err: (res.stderr || res.stdout).trim().slice(0, 300) };
}

export class WorktreeManager {
  private readonly mutex = new KeyedMutex();
  private readonly now: () => number;
  private readonly cloneDepDirs: string[];
  private readonly repoMetaCache = new Map<string, { repoRoot: AbsPath; repoHash: string }>();

  constructor(private readonly store: Store, private readonly opts: WorktreeManagerOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.cloneDepDirs = (opts.cloneDepDirs ?? ['node_modules']).filter((d) => !FORBIDDEN_CLONE.has(d));
  }

  get rootDir(): AbsPath { return this.opts.worktreeRoot ?? defaultWorktreeRoot(); }
  portOffsetForSeat(seatId: SeatId): number { return 100 + (parseInt(sha256(seatId).slice(0, 6), 16) % 900); }

  async inspectProject(projectDir: AbsPath): Promise<ProjectInspection> {
    if (!fs.existsSync(projectDir)) throw new KernelError('bad_request', `projectDir does not exist: ${projectDir}`);
    let meta = this.repoMetaCache.get(projectDir);
    if (!meta || !fs.existsSync(path.join(meta.repoRoot, '.git'))) {
      const top = await gitExec(projectDir, ['rev-parse', '--show-toplevel']);
      if (top.enoent) throw new KernelError('internal', '未找到 git 命令，无法检测 Git 仓库状态');
      if (top.code !== 0) {
        const detail = (top.stderr || top.stdout).trim();
        if (/not a git repository/i.test(detail)) {
          return { isGit: false, repoRoot: null, repoHash: null, targetBranch: null, baseSha: null, dirty: false };
        }
        throw new KernelError('internal', `检测 Git 仓库状态失败：${detail || `git exit ${top.code}`}`);
      }
      const repoRoot = fs.realpathSync(top.stdout.trim());
      const commonAbs = fs.realpathSync(path.resolve(repoRoot, (await gitOrThrow(repoRoot, ['rev-parse', '--git-common-dir'])).trim()));
      meta = { repoRoot, repoHash: sha256(commonAbs).slice(0, 16) };
      this.repoMetaCache.set(projectDir, meta);
    }
    const [headRes, branchRes, statusRes] = await Promise.all([
      gitExec(meta.repoRoot, ['rev-parse', '--verify', 'HEAD']),
      gitExec(meta.repoRoot, ['symbolic-ref', '--short', 'HEAD']),
      gitExec(meta.repoRoot, ['status', '--porcelain']),
    ]);
    return {
      isGit: true, repoRoot: meta.repoRoot, repoHash: meta.repoHash,
      targetBranch: branchRes.code === 0 ? branchRes.stdout.trim() : null,
      baseSha: headRes.code === 0 ? headRes.stdout.trim() : null,
      dirty: statusRes.code === 0 && statusRes.stdout.trim().length > 0,
    };
  }

  async ensureIntegration(taskId: TaskId, requester: SeatId | null = null): Promise<WorktreeInfo | null> {
    const task = this.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) return null;

    const ext = this.store.taskExt(taskId);
    if (ext.nonGit) {
      const rec = this.store.nonGitWriter(taskId);
      const recSeat = rec ? this.store.getSeat(taskId, rec) : null;
      const held = rec ? recSeat !== null && recSeat.lifecycle !== 'dismissed' && recSeat.lifecycle !== 'failed_provisioning' : this.nonGitLockHolder(taskId, requester) !== null;
      if (held) return null;
      const probe = await this.inspectProject(task.projectDir);
      if (!probe.isGit || !probe.repoRoot || !probe.repoHash) return null;
      this.store.updateTaskExt(taskId, { nonGit: false, repoRoot: probe.repoRoot, targetBranch: probe.targetBranch ?? 'HEAD', mainDirtyAtStart: probe.dirty });
    }

    const existing = this.store.worktree(taskId, null);
    if (existing && fs.existsSync(existing.path)) return existing;

    const info = await this.inspectProject(task.projectDir);
    if (!info.isGit || !info.repoRoot || !info.repoHash) {
      this.store.updateTaskExt(taskId, { nonGit: true, repoRoot: null, targetBranch: null });
      return null;
    }
    if (!info.baseSha) throw new KernelError('conflict', 'Git 仓库尚无任何提交（HEAD 不存在），请先做出初始提交后再雇佣写岗');

    return this.mutex.run(info.repoRoot, async () => {
      const again = this.store.worktree(taskId, null);
      if (again && fs.existsSync(again.path)) return again;

      const taskShort = shortOf(taskId, 8);
      const branch = `swarm/${taskShort}/_integration`;
      const wtPath = path.join(this.rootDir, info.repoHash!, taskShort, '_integration');
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });
      const exists = (await gitExec(info.repoRoot!, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
      await gitOrThrow(info.repoRoot!, exists ? ['worktree', 'add', wtPath, branch] : ['worktree', 'add', '-b', branch, wtPath, info.baseSha!]);

      const clonedDeps = await this.cloneDependencies(info.repoRoot!, wtPath);
      const headSha = exists ? await revParse(wtPath) : info.baseSha!;
      const now = this.now();
      const wt: WorktreeInfo = {
        taskId, seatId: null, repoRoot: info.repoRoot!, path: wtPath, branch,
        baseSha: info.baseSha!, headSha, dirty: false, clonedDeps, state: 'ready', createdAt: now,
      };
      this.store.tx(() => {
        this.store.updateTask(taskId, { integrationBranch: branch, baseSha: info.baseSha! }, now);
        this.store.updateTaskExt(taskId, { repoRoot: info.repoRoot!, targetBranch: info.targetBranch ?? 'HEAD', nonGit: false, mainDirtyAtStart: info.dirty });
        const prior = this.store.worktreeByPath(wtPath);
        if (prior?.state === 'removed' && prior.taskId === taskId && prior.seatId === null) {
          this.store.updateWorktree(wtPath, { headSha, baseSha: wt.baseSha, state: 'ready', clonedDeps });
        } else {
          this.store.insertWorktree(wt);
        }
      });
      return this.store.worktree(taskId, null)!;
    });
  }

  async captureTurnCheckpoint(wt: WorktreeInfo, projectDir: AbsPath, ref: string): Promise<void> {
    await this.mutex.run(wt.repoRoot, async () => {
      const head = await assertManagedCheckout(wt, projectDir);
      await captureCheckpoint(wt.path, ref, head);
    });
  }

  async restoreTurnCheckpoint(
    wt: WorktreeInfo, projectDir: AbsPath, checkpoint: GitCheckpoint, recoveryRef: string, closeSession: () => Promise<void>,
  ): Promise<WorktreeInfo> {
    return this.mutex.run(wt.repoRoot, async () => {
      if (wt.seatId) this.assertSeatNotFrozen(wt.taskId, wt.seatId);
      const current = this.store.worktree(wt.taskId, wt.seatId);
      if (this.store.getTask(wt.taskId)?.status === 'archived' || current?.path !== wt.path) {
        throw new KernelError('conflict', '此回合的独立工作树已不可回退');
      }
      const head = await assertManagedCheckout(current, projectDir);
      if (current.seatId === null && head !== checkpoint.head) {
        // Protect accepted deliveries already present in the integration history.
        // An accepted delivery awaiting integration must not block an unrelated rewind.
        const deliveryShas = new Set(this.store.assignmentsOf(wt.taskId)
          .filter((a) => a.state === 'accepted' && a.deliverySha && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(a.deliverySha))
          .map((a) => a.deliverySha!));
        for (const sha of deliveryShas) {
          if (await isAncestor(current.path, sha, head) && !(await isAncestor(current.path, sha, checkpoint.head))) {
            throw new KernelError('conflict', '此检查点早于已合入的成员交付，请保留当前改动回退，或从此回合分叉');
          }
        }
      }
      await closeSession();
      const previous = await captureCheckpoint(current.path, recoveryRef, head);
      await restoreCheckpoint(current, previous, checkpoint, recoveryRef);
      this.store.updateWorktree(current.path, { headSha: checkpoint.head, state: 'ready' });
      return this.store.worktree(current.taskId, current.seatId)!;
    });
  }

  async restoreTaskCheckpoints(
    taskId: TaskId, projectDir: AbsPath, repo: AbsPath, entries: TaskWorktreeRestore[], validate: () => void,
  ): Promise<WorktreeInfo[]> {
    return this.mutex.run(repo, async () => {
      validate();
      const prepared = [];
      for (const entry of entries) {
        const { worktree, recoveryRef } = entry;
        const current = this.store.worktree(taskId, worktree.seatId);
        if (!current || current.path !== worktree.path || current.repoRoot !== repo) {
          throw new KernelError('conflict', '回退涉及的独立工作树已变更，请刷新检查点后重试');
        }
        if (current.seatId) this.assertSeatNotFrozen(taskId, current.seatId);
        const head = await assertManagedCheckout(current, projectDir);
        const previous = await captureCheckpoint(current.path, recoveryRef, head);
        prepared.push({ ...entry, worktree: current, previous });
      }

      const restored: typeof prepared = [];
      try {
        for (const entry of prepared) {
          if (!entry.target) continue;
          await restoreCheckpoint(entry.worktree, entry.previous, entry.target.checkpoint, entry.recoveryRef);
          restored.push(entry);
        }
      } catch (error) {
        const failed = [];
        for (const entry of restored.reverse()) {
          try { await restoreCheckpoint(entry.worktree, entry.target!.checkpoint, entry.previous, entry.recoveryRef); }
          catch { failed.push(entry.recoveryRef); }
        }
        if (failed.length) throw new KernelError('conflict', `级联还原中断，未能复原的工作树状态已保存在 ${failed.join('、')}`);
        throw error;
      }
      return this.store.tx(() => restored.map(({ worktree, target }) => {
        const { checkpoint, state, baseSha } = target!;
        this.store.updateWorktree(worktree.path, { headSha: checkpoint.head, state, baseSha });
        if (worktree.seatId === null) this.store.updateTask(taskId, { baseSha }, this.now());
        return this.store.worktree(taskId, worktree.seatId)!;
      }));
    });
  }

  async createForkIntegration(
    taskId: TaskId, project: ProjectInspection, checkpoint: GitCheckpoint, register: (wt: WorktreeInfo) => void,
  ): Promise<WorktreeInfo> {
    const { repoRoot, repoHash } = project;
    if (!repoRoot || !repoHash) throw new KernelError('conflict', '分叉需要原检查点所在的 Git 仓库');
    return this.mutex.run(repoRoot, async () => {
      const baseSha = await forkCheckpointBase(repoRoot, checkpoint);
      const taskShort = shortOf(taskId, 8);
      const branch = `swarm/${taskShort}/_integration`;
      const wtPath = path.join(this.rootDir, repoHash, taskShort, '_integration');
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });
      await gitOrThrow(repoRoot, ['worktree', 'add', '-b', branch, wtPath, baseSha]);
      try {
        const wt: WorktreeInfo = {
          taskId, seatId: null, repoRoot, path: wtPath, branch, baseSha, headSha: baseSha, dirty: false,
          clonedDeps: await this.cloneDependencies(repoRoot, wtPath), state: 'ready', createdAt: this.now(),
        };
        register(wt);
        return wt;
      } catch (err) {
        await gitExec(repoRoot, ['worktree', 'remove', '--force', wtPath]);
        await this.deleteBranchIfAt(repoRoot, branch, baseSha);
        throw err;
      }
    });
  }

  private nonGitLockHolder(taskId: TaskId, except: SeatId | null): Seat | null {
    const onDuty = (s: Seat | null): s is Seat => s !== null && s.lifecycle !== 'dismissed' && s.lifecycle !== 'failed_provisioning';
    const holderId = this.store.nonGitWriter(taskId);
    if (holderId) {
      const holder = holderId !== except ? this.store.getSeat(taskId, holderId) : null;
      return onDuty(holder) ? holder : null;
    }
    return this.store.listSeats(taskId).find((s) =>
      s.id !== except && s.access === 'write' && s.role === 'member' && s.lifecycle === 'active' && this.store.seatExt(taskId, s.id).proposalSeq !== null) ?? null;
  }

  async createSeatWorktree(taskId: TaskId, seat: Seat): Promise<WorktreeInfo | null> {
    const task = this.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) return null;

    const integration = await this.ensureIntegration(taskId, seat.id);
    if (!integration) {
      const blocker = this.nonGitLockHolder(taskId, seat.id);
      if (blocker) {
        const probe = await this.inspectProject(task.projectDir).catch(() => null);
        throw new KernelError('conflict', probe?.isGit
          ? `目录 ${task.projectDir} 虽已是 Git 仓库，但本任务仍处于历史单写岗锁模式（写锁由 @${blocker.handle} 持有），暂无法启用第二个写岗。请先解雇 @${blocker.handle} 后再重试，或改为只读岗位 / 新开会话。`
          : `目录 ${task.projectDir} 不是 Git 仓库，已降级为单写岗锁（当前已有写岗 @${blocker.handle}）。请先 git init 或改为只读岗位。`);
      }
      this.store.setNonGitWriter(taskId, seat.id);
      return null;
    }

    return this.mutex.run(integration.repoRoot, async () => {
      const existing = this.store.worktree(taskId, seat.id);
      if (existing && fs.existsSync(existing.path)) return existing;

      const taskShort = shortOf(taskId, 8);
      const seatSlug = slugifySeat(seat.handle, seat.id);
      const branch = `swarm/${taskShort}/${seatSlug}`;
      const wtPath = path.join(path.dirname(integration.path), seatSlug);
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });

      const baseSha = await revParse(integration.path);
      const exists = (await gitExec(integration.repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
      await gitOrThrow(integration.repoRoot, exists ? ['worktree', 'add', wtPath, branch] : ['worktree', 'add', '-b', branch, wtPath, baseSha]);

      const clonedDeps = await this.cloneDependencies(integration.repoRoot, wtPath);
      const headSha = exists ? await revParse(wtPath) : baseSha;
      const prior = this.store.worktreeByPath(wtPath);
      if (prior && prior.state === 'removed' && prior.taskId === taskId && prior.seatId === seat.id) {
        this.store.updateWorktree(wtPath, { state: 'ready', baseSha, headSha, clonedDeps });
        return this.store.worktreeByPath(wtPath)!;
      }
      const wt: WorktreeInfo = {
        taskId, seatId: seat.id, repoRoot: integration.repoRoot, path: wtPath, branch,
        baseSha, headSha, dirty: false, clonedDeps, state: 'ready', createdAt: this.now(),
      };
      this.store.insertWorktree(wt);
      return wt;
    });
  }

  private assertSeatNotFrozen(taskId: TaskId, seatId: SeatId): void {
    const reason = this.store.seatExt(taskId, seatId).frozenReason;
    if (reason) throw new KernelError('conflict', `工作树写锁已冻结（${reason}），禁止提交或合入该工作树`);
  }

  private assertTaskNotFrozen(taskId: TaskId): void {
    for (const s of this.store.listSeats(taskId)) {
      const reason = this.store.seatExt(taskId, s.id).frozenReason;
      if (reason) throw new KernelError('conflict', `岗位 @${s.handle} 的工作树写锁已冻结（${reason}），请先解除冻结后再合入`);
    }
  }

  async detectForeignCommit(taskId: TaskId, seatId: SeatId): Promise<{ from: string; to: string } | null> {
    const wt = this.store.worktree(taskId, seatId);
    if (!wt || !fs.existsSync(wt.path)) return null;
    const head = await gitExec(wt.path, ['rev-parse', 'HEAD']);
    const cur = head.code === 0 ? head.stdout.trim() : '';
    if (!cur || !wt.headSha || cur === wt.headSha) return null;
    this.store.updateWorktree(wt.path, { headSha: cur });
    return { from: wt.headSha, to: cur };
  }

  async commitSeatWork(taskId: TaskId, seat: Seat, summary: string, worktreeSeatId: SeatId | null = seat.id): Promise<AutoCommitResult | null> {
    this.assertSeatNotFrozen(taskId, seat.id);
    const wt = this.store.worktree(taskId, worktreeSeatId);
    if (!wt || !fs.existsSync(wt.path)) return null;
    return this.mutex.run(wt.repoRoot, async () => {
      const [statusOut, currentHead] = await Promise.all([
        gitOrThrow(wt.path, ['status', '--porcelain', '--untracked-files=all']),
        revParse(wt.path),
      ]);
      if (!statusOut.trim()) {
        const diffStat = (await gitExec(wt.path, ['diff', '--stat', `${wt.baseSha}..${currentHead}`])).stdout.trim();
        this.store.updateWorktree(wt.path, { headSha: currentHead });
        return { committed: false, sha: currentHead, diffStat };
      }
      await gitOrThrow(wt.path, ['add', '-A']);
      const clean = summary.replace(/\r?\n/g, ' ').trim().slice(0, 120) || `Delivery from ${seat.handle}`;
      const msg = `[${seat.handle}] ${clean}\n\nCo-authored-by: ${seat.handle} (${seat.model.modelId}) <${seat.id}@swarmide.local>\n`;
      const commitRes = await gitExec(wt.path, [...GIT_ID, 'commit', '-m', msg]);
      if (commitRes.code !== 0) throw new KernelError('internal', `内核代提交失败：${(commitRes.stderr || commitRes.stdout).trim()}`);
      const newSha = await revParse(wt.path);
      const diffStat = (await gitExec(wt.path, ['diff', '--stat', `${wt.baseSha}..${newSha}`])).stdout.trim();
      this.store.updateWorktree(wt.path, { headSha: newSha, state: 'ready' });
      return { committed: true, sha: newSha, diffStat };
    });
  }

  async inspectSeatDelivery(taskId: TaskId, seatId: SeatId): Promise<{ path: AbsPath; sha: string }> {
    const wt = this.store.worktree(taskId, seatId);
    if (!wt) throw new KernelError('conflict', '验证需要岗位自己的 Git 工作树');
    return this.mutex.run(wt.repoRoot, async () => {
      this.assertSeatNotFrozen(taskId, seatId);
      const cur = this.store.worktree(taskId, seatId);
      if (!cur || cur.path !== wt.path || !fs.existsSync(cur.path)) throw new KernelError('conflict', '岗位工作树已变化，请重新准备验证');
      const sha = await revParse(cur.path);
      const status = await gitOrThrow(cur.path, ['status', '--porcelain', '--untracked-files=all']);
      const finalSha = await revParse(cur.path);
      if (status || finalSha !== sha) throw new KernelError('conflict', '验证要求工作树干净且 HEAD 一致，请重新准备并运行验证');
      return { path: cur.path, sha };
    });
  }

  async integrateSeatBranch(taskId: TaskId, seatId: SeatId, reviewed?: { sha: string; validate: () => void }): Promise<IntegrateResult> {
    this.assertSeatNotFrozen(taskId, seatId);
    const integration = this.store.worktree(taskId, null);
    const seatWt = this.store.worktree(taskId, seatId);
    if (!integration || !seatWt) throw new KernelError('not_found', 'worktree not found for integration');

    return this.mutex.run(integration.repoRoot, async () => {
      this.assertSeatNotFrozen(taskId, seatId);
      const [seatHead, intHeadBefore] = await Promise.all([revParse(seatWt.path), revParse(integration.path)]);
      const source = reviewed?.sha ?? seatHead;
      if (reviewed && (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(source) || !(await isAncestor(seatWt.path, source, seatHead)))) {
        throw new KernelError('conflict', '审查通过的提交已不在岗位工作树的提交历史中，请重新提审');
      }
      const seatState = source === seatHead ? 'merged' : 'ready';
      const already = await isAncestor(integration.path, source, intHeadBefore);
      reviewed?.validate();
      if (already) {
        this.store.updateWorktree(seatWt.path, { headSha: seatHead, state: seatState });
        return { status: 'up_to_date', integrationHead: intHeadBefore, conflictFiles: [] };
      }

      this.store.updateWorktree(seatWt.path, { state: 'merging' });
      const mergeRes = await gitExec(integration.path, [...GIT_ID, 'merge', '--no-ff', source, '-m', `Integrate ${seatWt.branch} into ${integration.branch}`]);
      if (mergeRes.code === 0) {
        const newIntHead = await revParse(integration.path);
        this.store.updateWorktree(integration.path, { headSha: newIntHead, state: 'ready' });
        this.store.updateWorktree(seatWt.path, { headSha: seatHead, state: seatState });
        return { status: 'merged', integrationHead: newIntHead, conflictFiles: [] };
      }

      const conflictFiles = await unmergedFiles(integration.path);
      if (conflictFiles.length === 0) {
        this.store.updateWorktree(seatWt.path, { state: 'ready' });
        throw new KernelError('conflict', (mergeRes.stderr || mergeRes.stdout).trim() || '合入失败');
      }
      await gitOrThrow(integration.path, ['merge', '--abort']);

      const [seatDirty, curSeatHead] = await Promise.all([this.dirtyFiles(seatWt.path), revParse(seatWt.path)]);
      if (seatDirty?.size === 0 && curSeatHead === source) {
        await gitExec(seatWt.path, [...GIT_ID, 'merge', '--no-ff', intHeadBefore, '-m', `Resolve conflict with ${integration.branch}`]);
      }
      this.store.updateWorktree(seatWt.path, { state: 'conflicted' });
      return { status: 'conflict', integrationHead: intHeadBefore, conflictFiles };
    });
  }

  async mergePreview(taskId: TaskId): Promise<MergePreviewResult> {
    if (!this.store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    const integration = this.store.worktree(taskId, null);
    if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树，没有可合入的代码变更');
    const ext = this.store.taskExt(taskId);
    const repoRoot = integration.repoRoot;
    const targetBranch = ext.targetBranch || (await gitExec(repoRoot, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim() || 'HEAD';
    const targetRef = targetBranch === 'HEAD' ? 'HEAD' : `refs/heads/${targetBranch}`;
    const [targetHead, candidateSha, dirty] = await Promise.all([
      revParse(repoRoot, targetRef), revParse(integration.path), this.dirtyFiles(repoRoot),
    ]);
    const diffStat = (await gitExec(repoRoot, ['diff', '--stat', `${targetHead}...${candidateSha}`])).stdout.trim();
    const checks = this.store.assignmentsOf(taskId).map((a) => ({
      name: `assignment:${a.id}`,
      ok: a.state === 'accepted' ? true : a.state === 'escalated' || a.state === 'changes_requested' ? false : null,
    }));
    const mainDirty = dirty === null || dirty.size > 0;
    const mainDirtyOverlap = dirty && dirty.size > 0 ? (await this.touchedFiles(repoRoot, targetHead, candidateSha)).filter((f) => dirty.has(f)) : [];
    return { targetBranch, targetHead, candidateSha, diffStat, checks, mainDirty, mainDirtyOverlap };
  }

  private async dirtyFiles(dir: AbsPath): Promise<Set<string> | null> {
    const out = await gitExec(dir, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
    return out.code === 0 ? new Set(parsePorcelainPaths(out.stdout)) : null;
  }

  private async touchedFiles(repoRoot: AbsPath, from: string, to: string): Promise<string[]> {
    return (await gitExec(repoRoot, ['diff', '--name-only', `${from}...${to}`])).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
  }

  async syncSeatWorktreeFromIntegration(taskId: TaskId, seatId: SeatId, opts: { stashDirty?: boolean } = {}): Promise<SyncResult> {
    const skip = (reason: string, head: string | null = null): SyncResult => ({ status: 'skipped', head, conflictFiles: [], reason });
    const integration = this.store.worktree(taskId, null);
    const seatWt = this.store.worktree(taskId, seatId);
    if (!integration || !seatWt) return skip('尚无工作树或集成工作树');
    if (!fs.existsSync(seatWt.path) || !fs.existsSync(integration.path)) return skip('工作树目录不存在');
    if (this.store.seatExt(taskId, seatId).frozenReason) return skip('工作树写锁已冻结');

    return this.mutex.run(integration.repoRoot, async () => {
      const [intHead, seatHead] = await Promise.all([revParse(integration.path), revParse(seatWt.path)]);
      if (await isAncestor(seatWt.path, intHead, seatHead)) return { status: 'up_to_date', head: seatHead, conflictFiles: [], reason: null };
      const seatDirty = await this.dirtyFiles(seatWt.path);
      if (seatDirty === null) return skip('无法确认写岗工作树状态，未自动同步', seatHead);

      let stashed = false;
      if (seatDirty.size > 0) {
        if (!opts.stashDirty) return skip('写岗工作树有未提交改动，未自动同步（避免覆盖作者工作；可传入 stashDirty: true 尝试安全暂存并同步）', seatHead);
        const s = await pushStash(seatWt.path, `swarmide-sync-${seatHead.slice(0, 8)}`);
        if (!s.ok) return skip(`无法安全暂存未提交改动：${s.err}`, seatHead);
        stashed = true;
      }

      const ff = await isAncestor(seatWt.path, seatHead, intHead);
      const res = await gitExec(seatWt.path, ff ? ['merge', '--ff-only', intHead] : [...GIT_ID, 'merge', '--no-ff', intHead, '-m', `Sync ${integration.branch} into ${seatWt.branch}`]);
      if (res.code !== 0) {
        const conflictFiles = await unmergedFiles(seatWt.path);
        if ((await gitExec(seatWt.path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0) await gitExec(seatWt.path, ['merge', '--abort']);
        if (stashed) await popStash(seatWt.path);
        return { status: 'conflict', head: seatHead, conflictFiles, reason: (res.stderr || res.stdout).trim().slice(0, 300) || null };
      }

      if (stashed) {
        const popped = await popStash(seatWt.path);
        if (!popped.ok) {
          await gitExec(seatWt.path, ['reset', '--hard', seatHead]);
          await gitExec(seatWt.path, ['clean', '-fd']);
          await popStash(seatWt.path, true);
          return { status: 'conflict', head: seatHead, conflictFiles: popped.conflictFiles, reason: `暂存改动恢复时与集成分支冲突，已无损回滚至同步前状态${popped.err ? `（${popped.err}）` : ''}` };
        }
      }
      const newHead = await revParse(seatWt.path);
      this.store.updateWorktree(seatWt.path, { headSha: newHead, state: 'ready' });
      return { status: ff ? 'fast_forward' : 'merged', head: newHead, conflictFiles: [], reason: null, ...(stashed ? { stashed: true } : {}) };
    });
  }

  async cleanupTaskWorktrees(taskId: TaskId, opts: CleanupOptions = {}): Promise<WorktreeCleanupReport> {
    const report: WorktreeCleanupReport = { removed: [], deletedBranches: [], retained: [] };
    const ext = this.store.taskExt(taskId);
    const repoRoot = this.store.worktrees(taskId)[0]?.repoRoot ?? ext.repoRoot;
    if (!repoRoot || !fs.existsSync(repoRoot)) return report;

    return this.mutex.run(repoRoot, async () => {
      const all = this.store.worktrees(taskId);
      const targetRef = ext.targetBranch && ext.targetBranch !== 'HEAD' ? `refs/heads/${ext.targetBranch}` : 'HEAD';
      const targetRes = await gitExec(repoRoot, ['rev-parse', '--verify', '--quiet', targetRef]);
      if (targetRes.code !== 0) return report;
      const targetHead = targetRes.stdout.trim();
      const retainedBranches = new Set<string>();

      for (const wt of [...all.filter((w) => w.seatId !== null), ...all.filter((w) => w.seatId === null)]) {
        const keep = (reason: string) => { report.retained.push({ path: wt.path, branch: wt.branch, seatId: wt.seatId, reason }); retainedBranches.add(wt.branch); };
        const busy = opts.keepPaths?.get(wt.path);
        if (busy) { keep(busy); continue; }
        if (fs.existsSync(wt.path)) {
          const dirty = await this.dirtyFiles(wt.path);
          if (dirty === null) { keep('无法确认工作树状态（git status 失败），已保留'); continue; }
          if (dirty.size > 0) { keep('有未提交的改动，已保留'); continue; }
          const headRes = await gitExec(wt.path, ['rev-parse', '--verify', 'HEAD']);
          const head = headRes.stdout.trim();
          if (headRes.code !== 0 || !head) { keep('无法读取工作树 HEAD，已保留'); continue; }
          if (!(await isAncestor(repoRoot, head, targetHead))) { keep('有未合入目标分支的提交，已保留'); continue; }
          const userIgnored = await this.unregisteredIgnored(wt);
          if (userIgnored === null) { keep('无法确认被忽略的文件（git ls-files 失败），已保留'); continue; }
          if (userIgnored.length > 0) { keep(`含被 .gitignore 忽略的非依赖文件（${userIgnored.slice(0, 3).join('、')}${userIgnored.length > 3 ? ' 等' : ''}），已保留`); continue; }
          const rm = await gitExec(repoRoot, ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', wt.path]);
          if (rm.code !== 0) { keep(`未移除：${(rm.stderr || rm.stdout).trim().slice(0, 200)}`); continue; }
        }
        this.store.updateWorktree(wt.path, { state: 'removed' });
        report.removed.push(wt.path);
      }
      await gitExec(repoRoot, ['worktree', 'prune']);

      const taskShort = shortOf(taskId, 8);
      const [refsOut, wtListOut] = await Promise.all([
        gitExec(repoRoot, ['for-each-ref', '--format=%(refname:short) %(objectname)', `refs/heads/swarm/${taskShort}/`]),
        gitExec(repoRoot, ['worktree', 'list', '--porcelain']),
      ]);
      const checkedOut = new Set(wtListOut.stdout.split('\n').filter((l) => l.startsWith('branch refs/heads/')).map((l) => l.slice(18).trim()));
      for (const line of refsOut.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
        const [branch, sha] = line.split(' ');
        if (!branch || !sha || retainedBranches.has(branch) || checkedOut.has(branch)) continue;
        if (!(await isAncestor(repoRoot, sha, targetHead))) { report.retained.push({ path: '' as AbsPath, branch, seatId: null, reason: '分支有未合入目标分支的提交，已保留' }); continue; }
        if (await this.deleteBranchIfAt(repoRoot, branch, sha)) report.deletedBranches.push(branch);
        else report.retained.push({ path: '' as AbsPath, branch, seatId: null, reason: '分支在检查后被移动或无法确认，已保留' });
      }
      for (const d of new Set(all.map((w) => path.dirname(w.path)))) {
        try { if (fs.existsSync(d) && fs.readdirSync(d).length === 0) fs.rmdirSync(d); } catch { /* best effort */ }
      }
      if (report.removed.some((p) => this.store.worktreeByPath(p)?.seatId === null)) {
        this.store.updateTask(taskId, { integrationBranch: null }, this.now());
      }
      return report;
    });
  }

  private static isRegenerableIgnored(relPath: string): boolean {
    const segs = relPath.replace(/\\/g, '/').split('/').filter(Boolean);
    return segs.length > 0 && (segs[segs.length - 1]!.endsWith('.tsbuildinfo') || segs.some((s) => REGENERABLE_IGNORED.has(s)));
  }

  private async unregisteredIgnored(wt: WorktreeInfo): Promise<string[] | null> {
    const r = await gitExec(wt.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']);
    if (r.code !== 0) return null;
    const deps = wt.clonedDeps.map((d) => d.replace(/\/+$/, '')).filter(Boolean);
    const allowed = (rel: string) => {
      const q = rel.replace(/\/+$/, '');
      return deps.some((d) => q === d || q.startsWith(`${d}/`)) || WorktreeManager.isRegenerableIgnored(q);
    };
    const offending: string[] = [];
    for (const p of r.stdout.split('\0').filter(Boolean)) {
      if (allowed(p)) continue;
      if (p.endsWith('/')) {
        const sub = await gitExec(wt.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z', '--', p.replace(/\/+$/, '')]);
        if (sub.code !== 0) return null;
        const subFiles = sub.stdout.split('\0').filter(Boolean);
        if (subFiles.length > 0 && subFiles.every(allowed)) continue;
      }
      offending.push(p);
    }
    return offending;
  }

  async deleteBranchIfAt(repoRoot: AbsPath, branch: string, verifiedSha: string): Promise<boolean> {
    return (await gitExec(repoRoot, ['update-ref', '-d', `refs/heads/${branch}`, verifiedSha])).code === 0;
  }

  async prepareMergeCheck(taskId: TaskId, targetHead: string, candidateSha: string, signal: AbortSignal): Promise<{ repoRoot: AbsPath; candidateSha: string }> {
    const integration = this.store.worktree(taskId, null);
    if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树');
    return this.mutex.run(integration.repoRoot, async () => {
      signal.throwIfAborted();
      this.assertTaskNotFrozen(taskId);
      const preview = await this.mergePreview(taskId);
      if (preview.targetHead !== targetHead || preview.candidateSha !== candidateSha) throw new KernelError('conflict', '目标或候选提交已变化，请刷新预览后重新检查');
      if (!preview.diffStat.trim()) throw new KernelError('conflict', '没有可检查的合入变更');
      const anc = await gitExec(integration.path, ['merge-base', '--is-ancestor', targetHead, candidateSha]);
      if (anc.code === 0) return { repoRoot: integration.repoRoot, candidateSha };
      if (anc.code !== 1) throw new KernelError('conflict', '无法确认集成分支的提交关系');
      const dirty = await this.dirtyFiles(integration.path);
      if (!dirty || dirty.size > 0) throw new KernelError('conflict', '集成工作树有未提交改动，请先处理后再检查');
      signal.throwIfAborted();
      const reint = await this.reintegrateTarget(integration, preview.targetBranch, targetHead);
      if (reint.status === 'conflict') throw new KernelError('conflict', `集成分支与目标分支有冲突：${reint.conflictFiles?.join('、') || '请检查集成工作树'}`);
      return { repoRoot: integration.repoRoot, candidateSha: await revParse(integration.path) };
    });
  }

  private async reintegrateTarget(integration: WorktreeInfo, targetBranch: string, targetHead: string): Promise<MergeApplyResult> {
    const reint = await gitExec(integration.path, [...GIT_ID, 'merge', '--no-ff', targetHead, '-m', `Re-integrate ${targetBranch} (${targetHead.slice(0, 8)}) into ${integration.branch}`]);
    if (reint.code !== 0) {
      const conflictFiles = await unmergedFiles(integration.path);
      await gitExec(integration.path, ['merge', '--abort']);
      this.store.updateWorktree(integration.path, { state: 'conflicted' });
      return { status: 'conflict', mergedSha: null, conflictFiles };
    }
    this.store.updateWorktree(integration.path, { headSha: await revParse(integration.path), state: 'ready' });
    return { status: 'stale', mergedSha: null };
  }

  async mergeApply(
    taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string,
    validateChecks?: (task: Task, targetHead: string, candidateSha: string) => void,
  ): Promise<MergeApplyResult> {
    this.assertTaskNotFrozen(taskId);
    const task = this.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    const integration = this.store.worktree(taskId, null);
    if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树，无法合入');
    const ext = this.store.taskExt(taskId);
    const repoRoot = integration.repoRoot;

    return this.mutex.run(repoRoot, async () => {
      this.assertTaskNotFrozen(taskId);
      const candidateSha = await revParse(integration.path);
      if (candidateSha !== expectedCandidateSha) return { status: 'stale', mergedSha: null };
      const targetBranch = ext.targetBranch || (await gitExec(repoRoot, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim() || 'HEAD';
      const currentTargetHead = await revParse(repoRoot, targetBranch === 'HEAD' ? 'HEAD' : `refs/heads/${targetBranch}`);
      if (currentTargetHead !== expectedTargetHead) return this.reintegrateTarget(integration, targetBranch, currentTargetHead);

      const currentBranch = (await gitExec(repoRoot, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
      if (targetBranch !== 'HEAD' && currentBranch !== targetBranch) {
        throw new KernelError('conflict', `主工作区当前分支为 ${currentBranch || '(detached)'}，与目标分支 ${targetBranch} 不一致；请先在主工作区切回 ${targetBranch} 后重试合入`);
      }

      const dirtyLines = (await gitOrThrow(repoRoot, ['status', '--porcelain'])).split('\n').filter((l) => l.length >= 4);
      const hasStaged = dirtyLines.some((l) => l[0] !== ' ' && l[0] !== '?');
      if (dirtyLines.length > 0) {
        const dirtySet = new Set(parsePorcelainPaths(dirtyLines.join('\n')));
        const overlapping = (await this.touchedFiles(repoRoot, currentTargetHead, candidateSha)).filter((f) => dirtySet.has(f));
        if (overlapping.length > 0) return { status: 'conflict', mergedSha: null, conflictFiles: overlapping };
      }

      const currentTask = this.store.getTask(taskId)!;
      if (currentTask.status === 'archived') throw new KernelError('conflict', '任务已归档');
      const checksRequired = Boolean(currentTask.contract?.integrationChecks?.length);
      if (checksRequired) {
        if (!validateChecks) throw new KernelError('conflict', '请先运行并通过集成检查');
        validateChecks(currentTask, currentTargetHead, candidateSha);
      }

      let stashedMain = false;
      if (hasStaged) {
        const s = await pushStash(repoRoot, `swarmide-merge-preserve-${currentTargetHead.slice(0, 8)}`);
        if (!s.ok) return { status: 'conflict', mergedSha: null, conflictFiles: [] };
        stashedMain = true;
      }

      const mergeRes = await gitExec(repoRoot, [...GIT_ID, 'merge', checksRequired ? '--ff-only' : '--no-ff', candidateSha, '-m', `Merge SwarmIDE task "${task.title}" (${integration.branch})`]);
      if (mergeRes.code !== 0) {
        const conflictFiles = await unmergedFiles(repoRoot);
        if ((await gitExec(repoRoot, ['rev-parse', '--verify', 'MERGE_HEAD'])).code === 0) await gitExec(repoRoot, ['merge', '--abort']);
        if (stashedMain) await popStash(repoRoot, true);
        return { status: 'conflict', mergedSha: null, conflictFiles };
      }
      if (stashedMain && !(await popStash(repoRoot, true)).ok) {
        await gitExec(repoRoot, ['reset', '--hard', currentTargetHead]);
        await gitExec(repoRoot, ['clean', '-fd']);
        await popStash(repoRoot, true);
        return { status: 'conflict', mergedSha: null, conflictFiles: [] };
      }
      const mergedSha = await revParse(repoRoot);
      const receipt = this.store.tx(() => {
        this.store.updateWorktree(integration.path, { state: 'merged', headSha: candidateSha });
        return this.store.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' }, body: '任务已合入目标分支。',
          payload: { type: 'merge_applied', mergedSha, candidateSha }, createdAt: this.now(),
        });
      });
      return { status: 'merged', mergedSha, receipt };
    });
  }

  async removeSeatWorktree(taskId: TaskId, seatId: SeatId, opts: { discardUnmergedWork: boolean }): Promise<boolean> {
    const wt = this.store.worktree(taskId, seatId);
    if (!wt) return false;
    return this.mutex.run(wt.repoRoot, async () => {
      if (fs.existsSync(wt.path)) {
        const status = await this.dirtyFiles(wt.path);
        const dirty = status === null || status.size > 0;
        const head = (await gitExec(wt.path, ['rev-parse', 'HEAD'])).stdout.trim();
        const integration = this.store.worktree(taskId, null);
        let merged = false;
        if (head && integration && fs.existsSync(integration.path)) {
          const intHead = (await gitExec(integration.path, ['rev-parse', 'HEAD'])).stdout.trim();
          if (intHead) merged = await isAncestor(wt.repoRoot, head, intHead);
        } else if (head && head === wt.baseSha) merged = true;

        if ((dirty || !merged) && !opts.discardUnmergedWork) {
          throw new KernelError('conflict', `职位工作树（分支 ${wt.branch}）包含未合入的更改，解雇前请先合入或显式传入 discardUnmergedWork: true`);
        }
        if (!opts.discardUnmergedWork) {
          const userIgnored = await this.unregisteredIgnored(wt);
          if (userIgnored === null || userIgnored.length > 0) {
            const what = userIgnored === null ? '无法确认被忽略的文件' : `含被 .gitignore 忽略的非依赖文件（${userIgnored.slice(0, 3).join('、')}）`;
            throw new KernelError('conflict', `职位工作树（分支 ${wt.branch}）${what}，解雇前请先处理或显式传入 discardUnmergedWork: true`);
          }
          const rm = await gitExec(wt.repoRoot, ['-c', 'status.showUntrackedFiles=all', 'worktree', 'remove', wt.path]);
          if (rm.code !== 0) throw new KernelError('conflict', `职位工作树（分支 ${wt.branch}）无法安全移除：${(rm.stderr || rm.stdout).trim().slice(0, 200)}`);
        } else {
          const projectDir = this.store.getTask(taskId)?.projectDir;
          if (!projectDir) throw new KernelError('conflict', '无法确认此任务的独立工作树');
          await assertManagedCheckout(wt, projectDir);
          await gitOrThrow(wt.repoRoot, ['worktree', 'remove', '--force', wt.path]);
        }
      }
      this.store.updateWorktree(wt.path, { state: 'removed' });
      return true;
    });
  }

  async isDirty(wtPath: AbsPath): Promise<boolean> {
    if (!fs.existsSync(wtPath)) return false;
    const files = await this.dirtyFiles(wtPath);
    return files === null || files.size > 0;
  }

  async cloneDependencies(repoRoot: AbsPath, wtPath: AbsPath): Promise<string[]> {
    const cloned: string[] = [];
    for (const dirName of this.cloneDepDirs) {
      if (FORBIDDEN_CLONE.has(dirName)) continue;
      const src = path.join(repoRoot, dirName), dst = path.join(wtPath, dirName);
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      const st = fs.lstatSync(src);
      if (st.isDirectory() && !st.isSymbolicLink() && (await copyCowDir(src, dst))) cloned.push(dirName);
    }
    return cloned;
  }
}
