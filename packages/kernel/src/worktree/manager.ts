import { changeBranch } from './branches';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AbsPath, MergePreviewResult, Seat, SeatId, Task, TaskId, WorktreeCleanupReport, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { KeyedMutex } from '../util/emitter';
import { sha256 } from '../util/ids';
import { type GitCheckpoint } from './checkpoints';
import {
  captureTurnCheckpoint as captureTurnCheckpointOp,
  createForkIntegration as createForkIntegrationOp,
  restoreTaskCheckpoints as restoreTaskCheckpointsOp,
  restoreTurnCheckpoint as restoreTurnCheckpointOp,
  type TaskWorktreeRestore,
} from './checkpoint-restore';
import {
  discardWorktreeCheckout,
  dirtyFiles,
  gitExec,
  gitOrThrow,
  parsePorcelainPaths,
  resolveTargetBranch,
  revParse,
  touchedFiles,
  unmergedFiles,
} from './git';
import {
  assertSeatNotFrozen,
  assertTaskNotFrozen,
  commitSeatWork as commitSeatWorkOp,
  detectForeignCommit as detectForeignCommitOp,
  inspectSeatDelivery as inspectSeatDeliveryOp,
  integrateSeatBranch as integrateSeatBranchOp,
  syncSeatWorktreeFromIntegration as syncSeatWorktreeFromIntegrationOp,
  type WorktreeSyncDeps,
} from './integration';
import { executeMergeApplyLocked, type MergeFinalizer } from './merge-apply';
import { mergePreview as mergePreviewOp, prepareMergeCheck as prepareMergeCheckOp, reintegrateTarget } from './merge-check';
import {
  rebuildIsolatedIntegration as rebuildIsolatedIntegrationOp,
  type IsolatedWorktreeRebuildMode,
  type IsolatedWorktreeRebuildResult,
  type RebuildIsolatedOptions,
} from './isolated-rebuild';
import {
  createIsolatedIntegration as createIsolatedIntegrationOp,
  createSeatWorktree as createSeatWorktreeOp,
  ensureIntegration as ensureIntegrationOp,
  type WorktreeProvisionDeps,
} from './provision';
import { deliveryStatus } from './delivery-paths';
import { localPathsOf } from './environment-store';
import {
  assertRemovableWorktree as assertRemovableWorktreeOp,
  cleanupTaskWorktrees as cleanupTaskWorktreesOp,
  deleteBranchIfAt as deleteBranchIfAtOp,
  removeSeatWorktree as removeSeatWorktreeOp,
  type CleanupOptions,
} from './removal';
import type {
  AutoCommitResult,
  IntegrateResult,
  MergeApplyResult,
  ProjectInspection,
  SyncResult,
  WorktreeManagerOptions,
} from './worktree-types';

export type {
  AutoCommitResult,
  IntegrateResult,
  MergeApplyResult,
  ProjectInspection,
  SyncResult,
  WorktreeManagerOptions,
} from './worktree-types';
export type { MergePreviewResult } from '@swarmide/shared';
export type { CleanupOptions } from './removal';
export type { IsolatedWorktreeRebuildMode, IsolatedWorktreeRebuildReason } from './isolated-rebuild';
export type { TaskWorktreeRestore } from './checkpoint-restore';

const FORBIDDEN_CLONE = new Set(['.venv', 'venv', 'env', '.conda', '__pycache__']);

const defaultWorktreeRoot = (): AbsPath =>
  process.env.SWARMIDE_WORKTREE_ROOT
    ? path.resolve(process.env.SWARMIDE_WORKTREE_ROOT)
    : path.join(process.env.SWARMIDE_DATA_DIR ?? path.join(os.homedir(), 'Library/Application Support/SwarmIDE'), 'worktrees');

const copyCowDir = (src: string, dst: string): Promise<boolean> =>
  process.platform !== 'darwin'
    ? Promise.resolve(false)
    : new Promise((resolve) => execFile('cp', ['-c', '-R', src, dst], { timeout: 60_000 }, (err) => resolve(!err)));

/**
 * Git worktrees of a task: one integration worktree plus one per write seat. The lifecycle stages live in sibling
 * modules — `provision` (create), `integration` (commit / integrate / sync), `merge-check` and `merge-apply`
 * (land on the target), `checkpoint-restore`, and `removal` (cleanup); this class holds shared state and wires them.
 */
export class WorktreeManager {
  private readonly mutex = new KeyedMutex();
  private readonly now: () => number;
  private readonly cloneDepDirs: string[];
  private readonly repoMetaCache = new Map<string, { repoRoot: AbsPath; repoHash: string }>();

  constructor(
    private readonly store: Store,
    private readonly opts: WorktreeManagerOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.cloneDepDirs = (opts.cloneDepDirs ?? ['node_modules']).filter((d) => !FORBIDDEN_CLONE.has(d));
  }

  get rootDir(): AbsPath {
    return this.opts.worktreeRoot ?? defaultWorktreeRoot();
  }
  portOffsetForSeat(seatId: SeatId): number {
    return 100 + (parseInt(sha256(seatId).slice(0, 6), 16) % 900);
  }

  invalidateProjectCache(projectDir: AbsPath): void {
    this.repoMetaCache.delete(projectDir);
    try {
      const real = fs.realpathSync(projectDir);
      this.repoMetaCache.delete(real);
      for (const [key, meta] of this.repoMetaCache) {
        if (meta.repoRoot === real) this.repoMetaCache.delete(key);
      }
    } catch {
      /* directory may no longer exist */
    }
  }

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
      isGit: true,
      repoRoot: meta.repoRoot,
      repoHash: meta.repoHash,
      targetBranch: branchRes.code === 0 ? branchRes.stdout.trim() : null,
      baseSha: headRes.code === 0 ? headRes.stdout.trim() : null,
      dirty: statusRes.code === 0 && statusRes.stdout.trim().length > 0,
    };
  }

  async createIsolatedIntegration(taskId: TaskId, project: ProjectInspection, register: (wt: WorktreeInfo) => void): Promise<WorktreeInfo> {
    return createIsolatedIntegrationOp(this.provisionDeps(), taskId, project, register);
  }

  async rebuildIsolatedIntegration(
    taskId: TaskId,
    mode: IsolatedWorktreeRebuildMode,
    opts?: RebuildIsolatedOptions,
  ): Promise<IsolatedWorktreeRebuildResult> {
    return rebuildIsolatedIntegrationOp(this.provisionDeps(), taskId, mode, opts);
  }

  async ensureIntegration(taskId: TaskId, _requester: SeatId | null = null): Promise<WorktreeInfo | null> {
    return ensureIntegrationOp(this.provisionDeps(), taskId);
  }

  async createSeatWorktree(taskId: TaskId, seat: Seat): Promise<WorktreeInfo | null> {
    return createSeatWorktreeOp(this.provisionDeps(), taskId, seat);
  }

  private provisionDeps(): WorktreeProvisionDeps {
    return {
      store: this.store,
      mutex: this.mutex,
      now: this.now,
      rootDir: () => this.rootDir,
      inspectProject: (dir) => this.inspectProject(dir),
      cloneDependencies: (root, wtPath) => this.cloneDependencies(root, wtPath),
    };
  }

  private syncDeps(): WorktreeSyncDeps {
    return { store: this.store, mutex: this.mutex, now: this.now };
  }

  private checkpointDeps() {
    return {
      store: this.store,
      mutex: this.mutex,
      now: this.now,
      rootDir: () => this.rootDir,
      assertSeatNotFrozen: (tid: TaskId, sid: SeatId) => assertSeatNotFrozen(this.store, tid, sid),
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
      dirtyFiles,
    };
  }

  async captureTurnCheckpoint(wt: WorktreeInfo, projectDir: AbsPath, ref: string): Promise<void> {
    return captureTurnCheckpointOp(this.checkpointDeps(), wt, projectDir, ref);
  }

  async restoreTurnCheckpoint(
    wt: WorktreeInfo,
    projectDir: AbsPath,
    checkpoint: GitCheckpoint,
    recoveryRef: string,
    closeSession: () => Promise<void>,
  ): Promise<WorktreeInfo> {
    return restoreTurnCheckpointOp(this.checkpointDeps(), wt, projectDir, checkpoint, recoveryRef, closeSession);
  }

  async restoreTaskCheckpoints(
    taskId: TaskId,
    projectDir: AbsPath,
    repo: AbsPath,
    entries: TaskWorktreeRestore[],
    validate: () => void,
  ): Promise<WorktreeInfo[]> {
    return restoreTaskCheckpointsOp(this.checkpointDeps(), taskId, projectDir, repo, entries, validate);
  }

  async createForkIntegration(
    taskId: TaskId,
    project: ProjectInspection,
    checkpoint: GitCheckpoint,
    register: (wt: WorktreeInfo) => void,
  ): Promise<WorktreeInfo> {
    return createForkIntegrationOp(this.checkpointDeps(), taskId, project, checkpoint, register);
  }

  async detectForeignCommit(taskId: TaskId, seatId: SeatId): Promise<{ from: string; to: string } | null> {
    return detectForeignCommitOp(this.syncDeps(), taskId, seatId);
  }

  async commitSeatWork(
    taskId: TaskId,
    seat: Seat,
    summary: string,
    worktreeSeatId: SeatId | null = seat.id,
    validate?: () => void,
  ): Promise<AutoCommitResult | null> {
    return commitSeatWorkOp(this.syncDeps(), taskId, seat, summary, worktreeSeatId, validate);
  }

  async inspectSeatDelivery(taskId: TaskId, seatId: SeatId): Promise<{ path: AbsPath; sha: string }> {
    return inspectSeatDeliveryOp(this.syncDeps(), taskId, seatId);
  }

  async integrateSeatBranch(taskId: TaskId, seatId: SeatId, reviewed?: { sha: string; validate: () => void }): Promise<IntegrateResult> {
    return integrateSeatBranchOp(this.syncDeps(), taskId, seatId, reviewed);
  }

  async mergePreview(taskId: TaskId): Promise<MergePreviewResult> {
    return mergePreviewOp(this.syncDeps(), taskId);
  }

  async syncSeatWorktreeFromIntegration(taskId: TaskId, seatId: SeatId, opts: { stashDirty?: boolean } = {}): Promise<SyncResult> {
    return syncSeatWorktreeFromIntegrationOp(this.syncDeps(), taskId, seatId, opts);
  }

  async cleanupTaskWorktrees(taskId: TaskId, opts: CleanupOptions = {}): Promise<WorktreeCleanupReport> {
    return cleanupTaskWorktreesOp(this.removalDeps(), taskId, opts);
  }

  async deleteBranchIfAt(repoRoot: AbsPath, branch: string, verifiedSha: string): Promise<boolean> {
    return deleteBranchIfAtOp(repoRoot, branch, verifiedSha);
  }
  async prepareMergeCheck(
    taskId: TaskId,
    targetHead: string,
    candidateSha: string,
    signal: AbortSignal,
  ): Promise<{ repoRoot: AbsPath; candidateSha: string }> {
    return prepareMergeCheckOp(this.syncDeps(), taskId, targetHead, candidateSha, signal);
  }

  changeBranch(dir: string, change: { branch: string; create: boolean } | null) {
    return changeBranch(this.store, this.mutex, dir, change);
  }
  async mergeApply(
    taskId: TaskId,
    expectedTargetHead: string,
    expectedCandidateSha: string,
    validateChecks?: (task: Task, targetHead: string, candidateSha: string) => void,
    finalizeInTx?: MergeFinalizer,
  ): Promise<MergeApplyResult> {
    assertTaskNotFrozen(this.store, taskId);
    const task = this.store.tasks.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    const integration = this.store.runtime.worktree(taskId, null);
    if (!integration) throw new KernelError('conflict', '该任务尚未创建集成工作树，无法合入');
    const ext = this.store.tasks.taskExt(taskId);

    return this.mutex.run(integration.repoRoot, () =>
      executeMergeApplyLocked(
        {
          store: this.store,
          now: this.now,
          assertTaskNotFrozen: (tid) => assertTaskNotFrozen(this.store, tid),
          resolveTargetBranch,
          revParse,
          parsePorcelainPaths,
          touchedFiles,
          reintegrateTarget: (wt, branch, head) => reintegrateTarget(this.syncDeps(), wt, branch, head),
          unmergedFiles,
          hooks: this.opts.mergeTestHooks,
        },
        {
          task,
          integration,
          expectedTargetHead,
          expectedCandidateSha,
          storedTargetBranch: ext.targetBranch,
          validateChecks,
          finalizeInTx,
        },
      ),
    );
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
    const files = await dirtyFiles(wtPath);
    return files === null || files.size > 0;
  }

  /** Whether a managed worktree has deliverable uncommitted changes (excluding kernel-copied local paths). */
  async hasUncommittedDelivery(wtPath: AbsPath): Promise<boolean> {
    if (!fs.existsSync(wtPath)) return false;
    const status = await deliveryStatus(wtPath, localPathsOf(this.store, wtPath));
    return status.trim().length > 0;
  }

  /** Throwaway detached checkout of the project's current commit, for a trial run of the environment settings. */
  async createTrialWorktree(project: ProjectInspection, wtPath: AbsPath): Promise<void> {
    const { repoRoot, baseSha } = project;
    if (!repoRoot || !baseSha) throw new KernelError('conflict', 'Git 仓库尚无任何提交，请先做出初始提交');
    await this.mutex.run(repoRoot, async () => {
      fs.mkdirSync(path.dirname(wtPath), { recursive: true });
      await gitOrThrow(repoRoot, ['worktree', 'add', '--detach', wtPath, baseSha]);
      await this.cloneDependencies(repoRoot, wtPath);
    });
  }

  /** False when the directory could not be removed, so the caller keeps its path for another attempt. */
  async discardTrialWorktree(repoRoot: AbsPath, wtPath: AbsPath): Promise<boolean> {
    return this.mutex.run(repoRoot, async () => {
      await discardWorktreeCheckout(repoRoot, wtPath, '', false);
      if (fs.existsSync(wtPath)) return false;
      await gitExec(repoRoot, ['worktree', 'prune']);
      return true;
    });
  }

  async cloneDependencies(repoRoot: AbsPath, wtPath: AbsPath): Promise<string[]> {
    const cloned: string[] = [];
    for (const dirName of this.cloneDepDirs) {
      if (FORBIDDEN_CLONE.has(dirName)) continue;
      const src = path.join(repoRoot, dirName),
        dst = path.join(wtPath, dirName);
      if (!fs.existsSync(src) || fs.existsSync(dst)) continue;
      const st = fs.lstatSync(src);
      if (st.isDirectory() && !st.isSymbolicLink() && (await copyCowDir(src, dst))) cloned.push(dirName);
    }
    return cloned;
  }
}
