import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath, GitInitApplyResult, GitInitPreviewResult, ProjectId, Seat, Task, TaskId } from '@swarmide/shared';
import { KernelError } from '../../errors';
import { KeyedMutex } from '../../util/emitter';
import { newId } from '../../util/ids';
import { applyGitInit, previewGitInit, type GitInitOptions } from '../../worktree/git-init';
import { emitTask, type OrchestratorContext } from '../context';
import type { RosterServiceDeps } from './roster-shared';

const HEALABLE_PROVISION_REASONS = ['不是 Git 仓库', '历史单写岗锁模式', '尚无任何提交'];

function realpathOrResolve(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export interface RecoverNonGitTasksOptions {
  /** When set, only recover non-archived tasks matching this directory (post `git/initApply`). */
  filterProjectDir?: AbsPath;
  /** When true (startup reconciliation), skip tasks whose working tree is dirty. */
  requireClean?: boolean;
  /** Closes idle non-lead write sessions that were opened directly in the main project directory. */
  closeIdleSession?: (sessionId: NonNullable<Seat['currentSessionId']>) => Promise<void>;
}

function needsGitRecovery(ctx: OrchestratorContext, task: Task, explicitFilter: boolean): boolean {
  const { store } = ctx;
  const ext = store.tasks.taskExt(task.id);
  if (ext.nonGit) return true;
  if (!explicitFilter) return false;
  if (!ext.repoRoot || !ext.targetBranch) return true;
  if (task.projectId && !store.tasks.project(task.projectId)?.repoHash) return true;
  return store.tasks
    .listSeats(task.id)
    .some((s) => s.lifecycle === 'failed_provisioning' && HEALABLE_PROVISION_REASONS.some((r) => (s.statusReason ?? '').includes(r)));
}

/**
 * Shared recovery logic for tasks whose project directory has become a usable Git repository.
 * Used by both `SeatOps.reconcileOnStartup` and live `git/initApply` so both paths stay identical.
 */
export async function recoverNonGitTasks(ctx: OrchestratorContext, opts: RecoverNonGitTasksOptions = {}): Promise<TaskId[]> {
  const { store } = ctx;
  const filterReal = opts.filterProjectDir ? realpathOrResolve(opts.filterProjectDir) : null;
  const recovered: TaskId[] = [];
  const now = ctx.now();

  for (const task of store.tasks.listTasks(false)) {
    if (!task.projectDir) continue;
    if (filterReal) {
      if (realpathOrResolve(task.projectDir) !== filterReal) continue;
    } else if (task.status !== 'active' && task.status !== 'paused') {
      continue;
    }
    if (!needsGitRecovery(ctx, task, filterReal !== null)) continue;

    const probe = await ctx.worktrees.inspectProject(task.projectDir).catch(() => null);
    if (!probe?.isGit || !probe.repoRoot || !probe.repoHash || !probe.baseSha) continue;
    if (opts.requireClean && probe.dirty) continue;

    if (opts.closeIdleSession && (task.status === 'active' || task.status === 'paused')) {
      for (const s of store.tasks.listSeats(task.id)) {
        if (
          s.role === 'member' &&
          s.access === 'write' &&
          s.lifecycle === 'active' &&
          s.runtime === 'idle' &&
          s.currentSessionId &&
          !store.runtime.worktree(task.id, s.id)
        ) {
          await opts.closeIdleSession(s.currentSessionId).catch(() => undefined);
        }
      }
    }

    const healed: Seat[] = [];
    store.tx(() => {
      store.tasks.upsertProject(newId('prj') as ProjectId, task.projectDir!, probe.repoHash!, now);
      if (probe.repoRoot !== task.projectDir) {
        store.tasks.upsertProject(newId('prj') as ProjectId, probe.repoRoot!, probe.repoHash!, now);
      }
      store.tasks.updateTaskExt(task.id, {
        nonGit: false,
        repoRoot: probe.repoRoot,
        targetBranch: probe.targetBranch ?? 'HEAD',
        mainDirtyAtStart: probe.dirty,
      });
      store.tasks.clearNonGitWriter(task.id);
      if (task.status === 'active' || task.status === 'paused') {
        for (const s of store.tasks.listSeats(task.id)) {
          if (
            s.lifecycle === 'failed_provisioning' &&
            HEALABLE_PROVISION_REASONS.some((reason) => (s.statusReason ?? '').includes(reason))
          ) {
            store.tasks.updateSeat(task.id, s.id, { lifecycle: 'active', runtime: 'idle', statusReason: null });
            healed.push(store.tasks.getSeat(task.id, s.id)!);
          }
        }
      }
    });
    for (const s of healed) ctx.emit('seat/updated', { seat: s });
    emitTask(ctx, task.id);
    recovered.push(task.id);
  }
  return recovered;
}

function findActiveWriterBlocker(ctx: OrchestratorContext, deps: RosterServiceDeps, realDir: AbsPath): string | null {
  const { store } = ctx;
  const targetReal = realpathOrResolve(realDir);
  for (const task of store.tasks.listTasks(false)) {
    if (!task.projectDir || realpathOrResolve(task.projectDir) !== targetReal) continue;
    for (const seat of store.tasks.listSeats(task.id)) {
      if (seat.lifecycle === 'dismissed') continue;
      const busy =
        deps.turns.has(seat.id) ||
        deps.assignments.isAssigning(seat.id) ||
        deps.checks.hasPreflight(task.id, seat.id) ||
        deps.sessions.hasOpeningSession(seat.id) ||
        deps.sessions.hasActiveContextAction(seat.id) ||
        seat.lifecycle === 'provisioning' ||
        seat.runtime === 'running' ||
        seat.runtime === 'awaiting_approval' ||
        seat.runtime === 'queued';
      if (busy) {
        return `任务「${task.title}」中的 @${seat.handle} 正在运行中，请等待当前回合结束后再启用 Git，以免丢失改动`;
      }
    }
  }
  return null;
}

/** Coordinates `git/initApply` with concurrent `task/create` and `task/unarchive` on the same project directory. */
export class GitInitDirGuard {
  readonly mutex = new KeyedMutex();
  private readonly inFlightCreates = new Map<string, number>();

  isBusy(projectDir: AbsPath): boolean {
    return this.mutex.busy(realpathOrResolve(projectDir));
  }

  hasInFlightCreate(projectDir: AbsPath): boolean {
    return (this.inFlightCreates.get(realpathOrResolve(projectDir)) ?? 0) > 0;
  }

  async trackCreate<T>(projectDir: AbsPath | null, fn: () => Promise<T>): Promise<T> {
    if (!projectDir) return fn();
    const key = realpathOrResolve(projectDir);
    if (this.mutex.busy(key)) {
      throw new KernelError('conflict', '该目录正在启用 Git，请稍后再新建任务');
    }
    this.inFlightCreates.set(key, (this.inFlightCreates.get(key) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (this.inFlightCreates.get(key) ?? 1) - 1;
      if (next <= 0) this.inFlightCreates.delete(key);
      else this.inFlightCreates.set(key, next);
    }
  }
}

export function previewEnableGit(
  ctx: OrchestratorContext,
  deps: RosterServiceDeps,
  guard: GitInitDirGuard,
  projectDir: AbsPath,
  opts: GitInitOptions = {},
): Promise<GitInitPreviewResult> {
  return previewGitInit(projectDir, {
    ...opts,
    activeWriterBlocker:
      opts.activeWriterBlocker ??
      ((realDir) => {
        if (guard.isBusy(realDir)) return '该目录正在启用 Git，请稍后重试';
        if (guard.hasInFlightCreate(realDir)) return '该目录有正在创建中的任务，请稍后再启用 Git';
        return findActiveWriterBlocker(ctx, deps, realDir);
      }),
  });
}

export async function applyEnableGit(
  ctx: OrchestratorContext,
  deps: RosterServiceDeps,
  guard: GitInitDirGuard,
  params: { projectDir: AbsPath; previewToken: string; includeLargeFiles?: string[] },
  opts: GitInitOptions = {},
): Promise<GitInitApplyResult> {
  const lockKey = realpathOrResolve(params.projectDir);
  if (guard.isBusy(params.projectDir)) {
    throw new KernelError('conflict', '该目录正在启用 Git，请勿重复操作');
  }
  if (guard.hasInFlightCreate(params.projectDir)) {
    throw new KernelError('conflict', '该目录有正在创建中的任务，请稍后再启用 Git');
  }
  return guard.mutex.run(lockKey, async () => {
    if (guard.hasInFlightCreate(params.projectDir)) {
      throw new KernelError('conflict', '该目录有正在创建中的任务，请稍后再启用 Git');
    }
    const lockedTaskIds: TaskId[] = [];
    for (const task of ctx.store.tasks.listTasks(true)) {
      if (!task.projectDir || realpathOrResolve(task.projectDir) !== lockKey) continue;
      if (deps.rewinding.has(task.id)) {
        throw new KernelError('conflict', `任务「${task.title}」正在回退或执行独占操作，请稍后再启用 Git`);
      }
      lockedTaskIds.push(task.id);
    }
    for (const id of lockedTaskIds) deps.rewinding.add(id);
    try {
      return await applyGitInit(
        params.projectDir,
        { previewToken: params.previewToken, includeLargeFiles: params.includeLargeFiles },
        {
          ...opts,
          activeWriterBlocker: opts.activeWriterBlocker ?? ((realDir) => findActiveWriterBlocker(ctx, deps, realDir)),
        },
        {
          afterCommit: async (realDir) => {
            ctx.worktrees.invalidateProjectCache(params.projectDir);
            ctx.worktrees.invalidateProjectCache(realDir);
            return recoverNonGitTasks(ctx, {
              filterProjectDir: realDir,
              requireClean: false,
              closeIdleSession: (sessionId) => deps.sessions.closeSession(sessionId),
            });
          },
        },
      );
    } finally {
      for (const id of lockedTaskIds) deps.rewinding.delete(id);
      if (!ctx.isClosed()) ctx.drainQueue();
    }
  });
}
