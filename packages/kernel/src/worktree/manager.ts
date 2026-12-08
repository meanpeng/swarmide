import { readDiffStats } from './diff-stats';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AbsPath, MergePreviewResult, Seat, SeatId, Task, TaskId, WorktreeCleanupReport, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { KeyedMutex } from '../util/emitter';
import { sha256, shortOf } from '../util/ids';
import { type GitCheckpoint } from './checkpoints';
import {
  captureTurnCheckpoint as captureTurnCheckpointOp,
  createForkIntegration as createForkIntegrationOp,
  restoreTaskCheckpoints as restoreTaskCheckpointsOp,
  restoreTurnCheckpoint as restoreTurnCheckpointOp,
  type TaskWorktreeRestore,
} from './checkpoint-restore';
import { gitExec, gitOrThrow } from './git';
import { executeMergeApplyLocked, type GitExecFn, type MergeApplyOutcome, type MergeApplyTestHooks, type MergeFinalizer } from './merge-apply';
import { syncStashRef, syncWorktreeWithPrivateStash } from './private-stash';
import {
  assertRemovableWorktree as assertRemovableWorktreeOp,
  cleanupTaskWorktrees as cleanupTaskWorktreesOp,
  deleteBranchIfAt as deleteBranchIfAtOp,
  removeSeatWorktree as removeSeatWorktreeOp,
  type CleanupOptions,
} from './removal';

export interface ProjectInspection {
  isGit: boolean; repoRoot: AbsPath | null; repoHash: string | null;
  targetBranch: string | null; baseSha: string | null; dirty: boolean;
}
export interface AutoCommitResult { committed: boolean; sha: string; diffStat: string; }
export interface IntegrateResult { status: 'merged' | 'conflict' | 'up_to_date'; integrationHead: string; conflictFiles: string[]; }
export type { MergePreviewResult } from '@swarmide/shared';
export type MergeApplyResult = MergeApplyOutcome;
export interface SyncResult {
  status: 'up_to_date' | 'fast_forward' | 'merged' | 'conflict' | 'skipped';
  head: string | null; conflictFiles: string[]; reason: string | null; stashed?: boolean;
}
export type { CleanupOptions } from './removal';
export interface WorktreeManagerOptions { worktreeRoot?: AbsPath; cloneDepDirs?: string[]; now?: () => number; mergeTestHooks?: MergeApplyTestHooks; gitRunner?: GitExecFn; }
export type { TaskWorktreeRestore } from './checkpoint-restore';

const FORBIDDEN_CLONE = new Set(['.venv', 'venv', 'env', '.conda', '__pycache__']);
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

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const revParse = async (dir: AbsPath, ref = 'HEAD') => (await gitOrThrow(dir, ['rev-parse', ref])).trim();
const isAncestor = async (dir: AbsPath, a: string, b: string) => (await gitExec(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;
const unmergedFiles = async (dir: AbsPath) => (await gitExec(dir, ['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').map((l) => l.trim()).filter(Boolean);

async function resolveTargetBranch(repoRoot: AbsPath, stored: string | null): Promise<{ branch: string; ref: string }> {
  const branch = stored || (await gitExec(repoRoot, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim() || 'HEAD';
  return { branch, ref: branch === 'HEAD' ? 'HEAD' : `refs/heads/${branch}` };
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
    const task = this.store.tasks.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) return null;

    const ext = this.store.tasks.taskExt(taskId);
    if (ext.nonGit) {
      const rec = this.store.tasks.nonGitWriter(taskId);
      const recSeat = rec ? this.store.tasks.getSeat(taskId, rec) : null;
      const held = rec ? recSeat !== null && recSeat.lifecycle !== 'dismissed' && recSeat.lifecycle !== 'failed_provisioning' : this.nonGitLockHolder(taskId, requester) !== null;
      if (held) return null;
      const probe = await this.inspectProject(task.projectDir);
      if (!probe.isGit || !probe.repoRoot || !probe.repoHash) return null;
      this.store.tasks.updateTaskExt(taskId, { nonGit: false, repoRoot: probe.repoRoot, targetBranch: probe.targetBranch ?? 'HEAD', mainDirtyAtStart: probe.dirty });
    }

    const existing = this.store.runtime.worktree(taskId, null);
    if (existing && fs.existsSync(existing.path)) return existing;

    const info = await this.inspectProject(task.projectDir);
    if (!info.isGit || !info.repoRoot || !info.repoHash) {
      this.store.tasks.updateTaskExt(taskId, { nonGit: true, repoRoot: null, targetBranch: null });
      return null;
    }
    if (!info.baseSha) throw new KernelError('conflict', 'Git 仓库尚无任何提交（HEAD 不存在），请先做出初始提交后再雇佣写岗');

    return this.mutex.run(info.repoRoot, async () => {
      const again = this.store.runtime.worktree(taskId, null);
      if (again && fs.existsSync(again.path)) return again;

      const taskShort = shortOf(taskId, 8);
      const branch = `swarm/${taskShort}/_integration`;
      const wtPath = path.join(this.rootDir, info.repoHash!, taskShort, '_integration');
      const { headSha, clonedDeps } = await this.checkoutWorktree(info.repoRoot!, branch, wtPath, info.baseSha!);
      const now = this.now();
      this.store.tx(() => {
        this.store.tasks.updateTask(taskId, { integrationBranch: branch, baseSha: info.baseSha! }, now);
        this.store.tasks.updateTaskExt(taskId, { repoRoot: info.repoRoot!, targetBranch: info.targetBranch ?? 'HEAD', nonGit: false, mainDirtyAtStart: info.dirty });
        this.recordWorktree(taskId, null, info.repoRoot!, wtPath, branch, info.baseSha!, headSha, clonedDeps, now);
      });
      return this.store.runtime.worktree(taskId, null)!;
    });
  }

  private async checkoutWorktree(repoRoot: AbsPath, branch: string, wtPath: AbsPath, baseSha: string): Promise<{ headSha: string; clonedDeps: string[] }> {
    fs.mkdirSync(path.dirname(wtPath), { recursive: true });
    const exists = (await gitExec(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
    await gitOrThrow(repoRoot, exists ? ['worktree', 'add', wtPath, branch] : ['worktree', 'add', '-b', branch, wtPath, baseSha]);
    const clonedDeps = await this.cloneDependencies(repoRoot, wtPath);
    return { headSha: exists ? await revParse(wtPath) : baseSha, clonedDeps };
  }

  private recordWorktree(
    taskId: TaskId, seatId: SeatId | null, repoRoot: AbsPath, wtPath: AbsPath, branch: string,
    baseSha: string, headSha: string, clonedDeps: string[], createdAt: number,
  ): WorktreeInfo {
    const prior = this.store.runtime.worktreeByPath(wtPath);
    if (prior?.state === 'removed' && prior.taskId === taskId && prior.seatId === seatId) {
      this.store.runtime.updateWorktree(wtPath, { state: 'ready', baseSha, headSha, clonedDeps });
      return this.store.runtime.worktreeByPath(wtPath)!;
    }
    const wt: WorktreeInfo = { taskId, seatId, repoRoot, path: wtPath, branch, baseSha, headSha, dirty: false, clonedDeps, state: 'ready', createdAt };
    this.store.runtime.insertWorktree(wt);
    return wt;
  }

  private checkpointDeps() {
    return {
      store: this.store,
      mutex: this.mutex,
      now: this.now,
      rootDir: () => this.rootDir,
      assertSeatNotFrozen: (tid: TaskId, sid: SeatId) => this.assertSeatNotFrozen(tid, sid),
      cloneDependencies: (root: AbsPath, wtPath: AbsPath) => this.cloneDependencies(root, wtPath),
      deleteBranchIfAt: (root: AbsPath, branch: string, sha: string) => this.deleteBranchIfAt(root, branch, sha),
    };
  }

  private removalDeps() {
    return {
      store: this.store,
      mutex: this.mutex,
      now: this.now,
      gitRunner: this.opts.gitRunner,
      dirtyFiles: (p: AbsPath) => this.dirtyFiles(p),
    };
  }

  async captureTurnCheckpoint(wt: WorktreeInfo, projectDir: AbsPath, ref: string): Promise<void> {
    return captureTurnCheckpointOp(this.checkpointDeps(), wt, projectDir, ref);
  }

  async restoreTurnCheckpoint(
    wt: WorktreeInfo, projectDir: AbsPath, checkpoint: GitCheckpoint, recoveryRef: string, closeSession: () => Promise<void>,
  ): Promise<WorktreeInfo> {
    return restoreTurnCheckpointOp(this.checkpointDeps(), wt, projectDir, checkpoint, recoveryRef, closeSession);
  }

  async restoreTaskCheckpoints(
    taskId: TaskId, projectDir: AbsPath, repo: AbsPath, entries: TaskWorktreeRestore[], validate: () => void,
  ): Promise<WorktreeInfo[]> {
    return restoreTaskCheckpointsOp(this.checkpointDeps(), taskId, projectDir, repo, entries, validate);
  }

  async createForkIntegration(
    taskId: TaskId, project: ProjectInspection, checkpoint: GitCheckpoint, register: (wt: WorktreeInfo) => void,
  ): Promise<WorktreeInfo> {
    return createForkIntegrationOp(this.checkpointDeps(), taskId, project, checkpoint, register);
  }

  private nonGitLockHolder(taskId: TaskId, except: SeatId | null): Seat | null {
    const onDuty = (s: Seat | null): s is Seat => s !== null && s.lifecycle !== 'dismissed' && s.lifecycle !== 'failed_provisioning';
    const holderId = this.store.tasks.nonGitWriter(taskId);
    if (holderId) {
      const holder = holderId !== except ? this.store.tasks.getSeat(taskId, holderId) : null;
      return onDuty(holder) ? holder : null;
    }
    return this.store.tasks.listSeats(taskId).find((s) =>
      s.id !== except && s.access === 'write' && s.role === 'member' && s.lifecycle === 'active' && this.store.tasks.seatExt(taskId, s.id).proposalSeq !== null) ?? null;
  }

  async createSeatWorktree(taskId: TaskId, seat: Seat): Promise<WorktreeInfo | null> {
    const task = this.store.tasks.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    if (!task.projectDir) return null;

    const integration = await this.ensureIntegration(taskId, seat.id);
    if (!integration) {
      const blocker = this.nonGitLockHolder(taskId, seat.id);
      if (blocker) {
        const probe = await this.inspectProject(task.projectDir).catch(() => null);
        throw new KernelError('conflict', probe?.isGit
          ? `目录 ${task.projectDir} 虽已是 Git 仓库，但本任务仍处于历史单写岗锁模式（写锁由 @${blocker.handle} 持有），暂无法启用第二个写岗。请先解雇 @${blocker.handle} 后再重试，或改为只读成员 / 新开会话。`
          : `目录 ${task.projectDir} 不是 Git 仓库，已降级为单写岗锁（当前已有写岗 @${blocker.handle}）。请先 git init 或改为只读成员。`);
      }
      this.store.tasks.setNonGitWriter(taskId, seat.id);
      return null;
    }

    return this.mutex.run(integration.repoRoot, async () => {
      const existing = this.store.runtime.worktree(taskId, seat.id);
      if (existing && fs.existsSync(existing.path)) return existing;

      const taskShort = shortOf(taskId, 8);
      const seatSlug = slugifySeat(seat.handle, seat.id);
      const branch = `swarm/${taskShort}/${seatSlug}`;
      const wtPath = path.join(path.dirname(integration.path), seatSlug);
      const baseSha = await revParse(integration.path);
      const { headSha, clonedDeps } = await this.checkoutWorktree(integration.repoRoot, branch, wtPath, baseSha);
      return this.recordWorktree(taskId, seat.id, integration.repoRoot, wtPath, branch, baseSha, headSha, clonedDeps, this.now());
    });
  }

  private assertSeatNotFrozen(taskId: TaskId, seatId: SeatId): void {
    const reason = this.store.tasks.seatExt(taskId, seatId).frozenReason;
    if (reason) throw new KernelError('conflict', `工作树写锁已冻结（${reason}），禁止提交或合入该工作树`);
  }

  private assertTaskNotFrozen(taskId: TaskId): void {
    for (const s of this.store.tasks.listSeats(taskId)) {
      const reason = this.store.tasks.seatExt(taskId, s.id).frozenReason;
      if (reason) throw new KernelError('conflict', `成员 @${s.handle} 的工作树写锁已冻结（${reason}），请先解除冻结后再合入`);
    }
  }

  async detectForeignCommit(taskId: TaskId, seatId: SeatId): Promise<{ from: string; to: string } | null> {
    const wt = this.store.runtime.worktree(taskId, seatId);
    if (!wt || !fs.existsSync(wt.path)) return null;
    const head = await gitExec(wt.path, ['rev-parse', 'HEAD']);
    const cur = head.code === 0 ? head.stdout.trim() : '';
    if (!cur || !wt.headSha || cur === wt.headSha) return null;
    this.store.runtime.updateWorktree(wt.path, { headSha: cur });
    return { from: wt.headSha, to: cur };
  }

  async commitSeatWork(taskId: TaskId, seat: Seat, summary: string, worktreeSeatId: SeatId | null = seat.id): Promise<AutoCommitResult | null> {
    this.assertSeatNotFrozen(taskId, seat.id);
    const wt = this.store.runtime.worktree(taskId, worktreeSeatId);
    if (!wt || !fs.existsSync(wt.path)) return null;
    return this.mutex.run(wt.repoRoot, async () => {
      const [statusOut, currentHead] = await Promise.all([
        gitOrThrow(wt.path, ['status', '--porcelain', '--untracked-files=all']),
        revParse(wt.path),
      ]);
      if (!statusOut.trim()) {
        const diffStat = (await gitExec(wt.path, ['diff', '--stat', `${wt.baseSha}..${currentHead}`])).stdout.trim();
        this.store.runtime.updateWorktree(wt.path, { headSha: currentHead });
        return { committed: false, sha: currentHead, diffStat };
      }
      await gitOrThrow(wt.path, ['add', '-A']);
      const clean = summary.replace(/\r?\n/g, ' ').trim().slice(0, 120) || `Delivery from ${seat.handle}`;
      const msg = `[${seat.handle}] ${clean}\n\nCo-authored-by: ${seat.handle} (${seat.model.modelId}) <${seat.id}@swarmide.local>\n`;
      const commitRes = await gitExec(wt.path, [...GIT_ID, 'commit', '-m', msg]);
      if (commitRes.code !== 0) throw new KernelError('internal', `内核代提交失败：${(commitRes.stderr || commitRes.stdout).trim()}`);
      const newSha = await revParse(wt.path);
      const diffStat = (await gitExec(wt.path, ['diff', '--stat', `${wt.baseSha}..${newSha}`])).stdout.trim();
      this.store.runtime.updateWorktree(wt.path, { headSha: newSha, state: 'ready' });
      return { committed: true, sha: newSha, diffStat };
    });
  }

  async inspectSeatDelivery(taskId: TaskId, seatId: SeatId): Promise<{ path: AbsPath; sha: string }> {
    const wt = this.store.runtime.worktree(taskId, seatId);
    if (!wt) throw new KernelError('conflict', '验证需要成员自己的 Git 工作树');
    return this.mutex.run(wt.repoRoot, async () => {
      this.assertSeatNotFrozen(taskId, seatId);
      const cur = this.store.runtime.worktree(taskId, seatId);
      if (!cur || cur.path !== wt.path || !fs.existsSync(cur.path)) throw new KernelError('conflict', '成员工作树已变化，请重新准备验证');
      const sha = await revParse(cur.path);
      const status = await gitOrThrow(cur.path, ['status', '--porcelain', '--untracked-files=all']);
      const finalSha = await revParse(cur.path);
      if (status || finalSha !== sha) throw new KernelError('conflict', '验证要求工作树干净且 HEAD 一致，请重新准备并运行验证');
      return { path: cur.path, sha };
    });
  }

  async integrateSeatBranch(taskId: TaskId, seatId: SeatId, reviewed?: { sha: string; validate: () => void }): Promise<IntegrateResult> {
    this.assertSeatNotFrozen(taskId, seatId);
    const integration = this.store.runtime.worktree(taskId, null);
    const seatWt = this.store.runtime.worktree(taskId, seatId);
    if (!integration || !seatWt) throw new KernelError('not_found', 'worktree not found for integration');

    return this.mutex.run(integration.repoRoot, async () => {
      this.assertSeatNotFrozen(taskId, seatId);
      const [seatHead, intHeadBefore] = await Promise.all([revParse(seatWt.path), revParse(integration.path)]);
      const source = reviewed?.sha ?? seatHead;
      if (reviewed && (!SHA_RE.test(source) || !(await isAncestor(seatWt.path, source, seatHead)))) {
        throw new KernelError('conflict', '审查通过的提交已不在成员工作树的提交历史中，请重新提审');
      }
      const seatState = source === seatHead ? 'merged' : 'ready';
      const already = await isAncestor(integration.path, source, intHeadBefore);
      reviewed?.validate();
      if (already) {
        this.store.runtime.updateWorktree(seatWt.path, { headSha: seatHead, state: seatState });
        return { status: 'up_to_date', integrationHead: intHeadBefore, conflictFiles: [] };
      }

      this.store.runtime.updateWorktree(seatWt.path, { state: 'merging' });
      const mergeRes = await gitExec(integration.path, [...GIT_ID, 'merge', '--no-ff', source, '-m', `Integrate ${seatWt.branch} into ${integration.branch}`]);
      if (mergeRes.code === 0) {
        const newIntHead = await revParse(integration.path);
        this.store.runtime.updateWorktree(integration.path, { headSha: newIntHead, state: 'ready' });
        this.store.runtime.updateWorktree(seatWt.path, { headSha: seatHead, state: seatState });
        return { status: 'merged', integrationHead: newIntHead, conflictFiles: [] };
      }

      const conflictFiles = await unmergedFiles(integration.path);
      if (conflictFiles.length === 0) {
        this.store.runtime.updateWorktree(seatWt.path, { state: 'ready' });
        throw new KernelError('conflict', (mergeRes.stderr || mergeRes.stdout).trim() || '合入失败');
      }
      await gitOrThrow(integration.path, ['merge', '--abort']);

      const [seatDirty, curSeatHead] = await Promise.all([this.dirtyFiles(seatWt.path), revParse(seatWt.path)]);
      if (seatDirty?.size === 0 && curSeatHead === source) {
        await gitExec(seatWt.path, [...GIT_ID, 'merge', '--no-ff', intHeadBefore, '-m', `Resolve conflict with ${integration.branch}`]);
      }
      this.store.runtime.updateWorktree(seatWt.path, { state: 'conflicted' });
      return { status: 'conflict', integrationHead: intHeadBefore, conflictFiles };
    });
  }

  async mergePreview(taskId: TaskId): Promise<MergePreviewResult> {
    if (!this.store.tasks.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    const integration = this.store.runtime.worktree(taskId, null);
    if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树，没有可合入的代码变更');
    const repoRoot = integration.repoRoot;
    const { branch: targetBranch, ref: targetRef } = await resolveTargetBranch(repoRoot, this.store.tasks.taskExt(taskId).targetBranch);
    const [targetHead, candidateSha, dirty] = await Promise.all([
      revParse(repoRoot, targetRef), revParse(integration.path), this.dirtyFiles(repoRoot),
    ]);
    const range = `${targetHead}...${candidateSha}`;
    const [stat, diffStats] = await Promise.all([gitExec(repoRoot, ['diff', '--stat', range]), readDiffStats(repoRoot, range)]);
    if (!diffStats) throw new KernelError('conflict', '无法读取候选提交的变更统计');
    const diffStat = stat.stdout.trim();
    const checks = this.store.workflow.assignmentsOf(taskId).map((a) => ({
      name: `assignment:${a.id}`,
      ok: a.state === 'accepted' ? true : a.state === 'escalated' || a.state === 'changes_requested' ? false : null,
    }));
    const mainDirty = dirty === null || dirty.size > 0;
    const mainDirtyOverlap = dirty && dirty.size > 0 ? (await this.touchedFiles(repoRoot, targetHead, candidateSha)).filter((f) => dirty.has(f)) : [];
    return { targetBranch, targetHead, candidateSha, diffStat, diffStats, checks, mainDirty, mainDirtyOverlap };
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
    const integration = this.store.runtime.worktree(taskId, null);
    const seatWt = this.store.runtime.worktree(taskId, seatId);
    if (!integration || !seatWt) return skip('尚无工作树或集成工作树');
    if (!fs.existsSync(seatWt.path) || !fs.existsSync(integration.path)) return skip('工作树目录不存在');
    if (this.store.tasks.seatExt(taskId, seatId).frozenReason) return skip('工作树写锁已冻结');

    return this.mutex.run(integration.repoRoot, async () => {
      const [intHead, seatHead] = await Promise.all([revParse(integration.path), revParse(seatWt.path)]);
      if (await isAncestor(seatWt.path, intHead, seatHead)) return { status: 'up_to_date', head: seatHead, conflictFiles: [], reason: null };
      const seatDirty = await this.dirtyFiles(seatWt.path);
      if (seatDirty === null) return skip('无法确认写岗工作树状态，未自动同步', seatHead);

      const ff = await isAncestor(seatWt.path, seatHead, intHead);
      let stashed = false;
      if (seatDirty.size > 0) {
        if (!opts.stashDirty) return skip('写岗工作树有未提交改动，未自动同步（避免覆盖作者工作；可传入 stashDirty: true 尝试安全暂存并同步）', seatHead);
        const synced = await syncWorktreeWithPrivateStash({
          seatPath: seatWt.path, seatHead, intHead, intBranch: integration.branch, seatBranch: seatWt.branch, ff,
          ref: syncStashRef(`${shortOf(taskId, 6)}-${shortOf(seatId, 6)}-${this.now()}`),
          msg: `swarmide-sync-${taskId}-${seatId}-${seatHead.slice(0, 8)}`, unmergedFiles,
        });
        if (!synced.ok) return { status: synced.kind, head: seatHead, conflictFiles: synced.conflictFiles, reason: synced.reason || null };
        stashed = true;
      } else {
        const res = await gitExec(seatWt.path, ff ? ['merge', '--ff-only', intHead] : [...GIT_ID, 'merge', '--no-ff', intHead, '-m', `Sync ${integration.branch} into ${seatWt.branch}`]);
        if (res.code !== 0) {
          const conflictFiles = await unmergedFiles(seatWt.path);
          if ((await gitExec(seatWt.path, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0) await gitExec(seatWt.path, ['merge', '--abort']);
          return { status: 'conflict', head: seatHead, conflictFiles, reason: (res.stderr || res.stdout).trim().slice(0, 300) || null };
        }
      }
      const newHead = await revParse(seatWt.path);
      this.store.runtime.updateWorktree(seatWt.path, { headSha: newHead, state: 'ready' });
      return { status: ff ? 'fast_forward' : 'merged', head: newHead, conflictFiles: [], reason: null, ...(stashed ? { stashed: true } : {}) };
    });
  }

  async cleanupTaskWorktrees(taskId: TaskId, opts: CleanupOptions = {}): Promise<WorktreeCleanupReport> {
    return cleanupTaskWorktreesOp(this.removalDeps(), taskId, opts);
  }

  async deleteBranchIfAt(repoRoot: AbsPath, branch: string, verifiedSha: string): Promise<boolean> {
    return deleteBranchIfAtOp(repoRoot, branch, verifiedSha);
  }

  async prepareMergeCheck(taskId: TaskId, targetHead: string, candidateSha: string, signal: AbortSignal): Promise<{ repoRoot: AbsPath; candidateSha: string }> {
    const integration = this.store.runtime.worktree(taskId, null);
    if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树');
    return this.mutex.run(integration.repoRoot, async () => {
      signal.throwIfAborted();
      this.assertTaskNotFrozen(taskId);
      const preview = await this.mergePreview(taskId);
      if (preview.targetHead !== targetHead || preview.candidateSha !== candidateSha) throw new KernelError('conflict', '目标或候选提交已变化，请刷新预览后重新检查');
      if (preview.diffStats.files === 0) throw new KernelError('conflict', '没有可检查的合入变更');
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
      this.store.runtime.updateWorktree(integration.path, { state: 'conflicted' });
      return { status: 'conflict', mergedSha: null, conflictFiles };
    }
    this.store.runtime.updateWorktree(integration.path, { headSha: await revParse(integration.path), state: 'ready' });
    return { status: 'stale', mergedSha: null };
  }

  async mergeApply(
    taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string,
    validateChecks?: (task: Task, targetHead: string, candidateSha: string) => void,
    finalizeInTx?: MergeFinalizer,
  ): Promise<MergeApplyResult> {
    this.assertTaskNotFrozen(taskId);
    const task = this.store.tasks.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    const integration = this.store.runtime.worktree(taskId, null);
    if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树，无法合入');
    const ext = this.store.tasks.taskExt(taskId);

    return this.mutex.run(integration.repoRoot, () => executeMergeApplyLocked({
      store: this.store,
      now: this.now,
      assertTaskNotFrozen: (tid) => this.assertTaskNotFrozen(tid),
      resolveTargetBranch,
      revParse,
      parsePorcelainPaths,
      touchedFiles: (root, base, head) => this.touchedFiles(root, base, head),
      reintegrateTarget: (wt, branch, head) => this.reintegrateTarget(wt, branch, head),
      unmergedFiles,
      hooks: this.opts.mergeTestHooks,
    }, {
      task,
      integration,
      expectedTargetHead,
      expectedCandidateSha,
      storedTargetBranch: ext.targetBranch,
      validateChecks,
      finalizeInTx,
    }));
  }

  /** Non-destructive pre-check mirroring `removeSeatWorktree` safety rules (zero disk or DB mutations). */
  async assertRemovableWorktree(taskId: TaskId, seatId: SeatId, opts: { discardUnmergedWork: boolean }): Promise<void> {
    return assertRemovableWorktreeOp(this.removalDeps(), taskId, seatId, opts);
  }

  async removeSeatWorktree(taskId: TaskId, seatId: SeatId, opts: { discardUnmergedWork: boolean }): Promise<boolean> {
    return removeSeatWorktreeOp(this.removalDeps(), taskId, seatId, opts);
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
