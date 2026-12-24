import type { AbsPath, EngineSessionId, Seat, SeatId, TaskId, WorktreeCleanupReport } from '@swarmide/shared';
import { KernelError } from '../errors';
import type { SyncResult } from '../worktree/manager';
import { emitSeat, emitTask, requireSeat, type OrchestratorContext } from './context';
import type { WorktreeEnvironments } from './worktree-environments';

export class WorktreeFlow {
  private readonly inflight = new Map<string, Promise<Seat>>();
  private readonly running = new Map<TaskId, Set<Promise<unknown>>>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly activeSessionIdsOfTask: (taskId: TaskId) => EngineSessionId[],
    readonly environments: WorktreeEnvironments,
  ) {}

  needsWorktree(seat: Seat): boolean {
    return (
      seat.role === 'member' && seat.access === 'write' && !seat.worktree && Boolean(this.ctx.store.tasks.getTask(seat.taskId)?.projectDir)
    );
  }

  /** Whether a turn of this seat must first create its worktree or wait for its initialization. */
  needsPreparation(seat: Seat): boolean {
    return this.needsWorktree(seat) || this.environments.isDue(seat);
  }

  async prepareSeat(seat: Seat): Promise<Seat> {
    const ready = this.needsWorktree(seat) ? await this.ensureSeatWorktree(seat.taskId, seat.id) : seat;
    await this.environments.settle(ready);
    return ready;
  }

  ensureSeatWorktree(taskId: TaskId, seatId: SeatId): Promise<Seat> {
    const key = `${taskId}/${seatId}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.track(taskId, () => this.provision(taskId, seatId)).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  track<T>(taskId: TaskId, create: () => Promise<T>): Promise<T> {
    if (this.ctx.store.tasks.getTask(taskId)?.status === 'archived')
      return Promise.reject(new KernelError('conflict', '任务已归档，不再创建工作树'));
    return this.trackOperation(taskId, create);
  }

  trackOperation<T>(taskId: TaskId, create: () => Promise<T>): Promise<T> {
    const p = create();
    const set = this.running.get(taskId) ?? new Set<Promise<unknown>>();
    set.add(p);
    this.running.set(taskId, set);
    const done = () => {
      set.delete(p);
      if (set.size === 0 && this.running.get(taskId) === set) this.running.delete(taskId);
    };
    p.then(done, done);
    return p;
  }

  async settled(taskId: TaskId): Promise<void> {
    await Promise.allSettled([...(this.running.get(taskId) ?? [])]);
  }

  private async provision(taskId: TaskId, seatId: SeatId): Promise<Seat> {
    const { ctx } = this;
    const seat = requireSeat(ctx.store, taskId, seatId);
    if (!this.needsWorktree(seat)) return seat;
    const prevInt = ctx.store.runtime.worktree(taskId, null);
    try {
      const wt = await ctx.worktrees.createSeatWorktree(taskId, seat);
      if (ctx.store.tasks.getSeat(taskId, seatId)?.lifecycle === 'dismissed') {
        await ctx.worktrees.removeSeatWorktree(taskId, seatId, { discardUnmergedWork: false }).catch(() => false);
        throw new KernelError('conflict', `成员 @${seat.handle} 已解雇`);
      }
      const curInt = ctx.store.runtime.worktree(taskId, null);
      if (!prevInt && curInt) {
        ctx.emit('worktree/updated', { worktree: curInt });
        for (const s of ctx.store.tasks.listSeats(taskId)) {
          if (s.id !== seatId && s.worktree) {
            ctx.emit('worktree/updated', { worktree: s.worktree });
            ctx.emit('seat/updated', { seat: s });
          }
        }
        emitTask(ctx, taskId);
      }
      if (wt) ctx.emit('worktree/updated', { worktree: wt });
      const fresh = ctx.store.tasks.getSeat(taskId, seatId)!;
      ctx.emit('seat/updated', { seat: fresh });
      this.environments.begin(fresh);
      return fresh;
    } catch (err) {
      if (ctx.store.tasks.getSeat(taskId, seatId)?.lifecycle === 'dismissed')
        throw err instanceof KernelError ? err : new KernelError('conflict', `成员 @${seat.handle} 已解雇`);
      const reason = err instanceof Error ? err.message : String(err);
      ctx.store.tasks.updateSeat(taskId, seatId, {
        lifecycle: 'failed_provisioning',
        runtime: 'idle',
        statusReason: `工作树初始化失败：${reason}`,
      });
      emitSeat(ctx, taskId, seatId);
      ctx.emit('kernel/notice', { level: 'error', message: `成员 @${seat.handle} 工作树初始化失败：${reason}`, taskId });
      throw err instanceof KernelError ? err : new KernelError('conflict', `成员 @${seat.handle} 工作树初始化失败：${reason}`);
    }
  }

  async syncSeat(taskId: TaskId, seatId: SeatId, opts: { stashDirty?: boolean } = {}): Promise<SyncResult> {
    const { ctx } = this;
    let res: SyncResult;
    try {
      res = await ctx.worktrees.syncSeatWorktreeFromIntegration(taskId, seatId, opts);
    } catch (err) {
      res = { status: 'skipped', head: null, conflictFiles: [], reason: err instanceof Error ? err.message : String(err) };
    }
    if (res.status === 'fast_forward' || res.status === 'merged') {
      const wt = ctx.store.runtime.worktree(taskId, seatId);
      if (wt) ctx.emit('worktree/updated', { worktree: wt });
    } else if (res.status === 'conflict') {
      const seat = ctx.store.tasks.getSeat(taskId, seatId);
      ctx.emit('kernel/notice', {
        level: 'warn',
        message: `@${seat?.handle ?? seatId} 的工作树与集成分支存在冲突（${res.conflictFiles.join(', ') || '未知文件'}），已放弃自动同步并保持其工作树原样。`,
        taskId,
      });
    }
    return res;
  }

  async cleanupTask(taskId: TaskId, closeSession: (seat: Seat) => Promise<void>): Promise<WorktreeCleanupReport> {
    const { ctx } = this;
    await this.environments.stop(taskId);
    const keepPaths = new Map<AbsPath, string>();
    for (const sessionId of this.activeSessionIdsOfTask(taskId)) {
      const cwd = ctx.store.runtime.getSession(sessionId)?.cwd;
      if (cwd) keepPaths.set(cwd, '成员回合进行中，已保留');
    }
    let report: WorktreeCleanupReport;
    try {
      report = await ctx.worktrees.cleanupTaskWorktrees(taskId, { keepPaths });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      ctx.emit('kernel/notice', { level: 'warn', message: `工作树清理失败：${reason}`, taskId });
      return { removed: [], deletedBranches: [], retained: [], failed: [{ path: '' as AbsPath, branch: '', seatId: null, reason }] };
    }
    const removed = new Set(report.removed);
    for (const p of report.removed) {
      const wt = ctx.store.runtime.worktreeByPath(p);
      if (wt) ctx.emit('worktree/updated', { worktree: wt });
    }
    if (removed.size > 0) {
      for (const seat of ctx.store.tasks.listSeats(taskId)) {
        const cwd = seat.currentSessionId ? ctx.store.runtime.getSession(seat.currentSessionId)?.cwd : null;
        if (cwd && removed.has(cwd)) await closeSession(seat);
        else ctx.emit('seat/updated', { seat });
      }
      emitTask(ctx, taskId);
    }
    if (report.retained.length > 0) {
      const lines = report.retained.map((r) => `${r.branch}${r.path ? `（${r.path}）` : ''}：${r.reason}`);
      ctx.emit('kernel/notice', {
        level: 'warn',
        message: `以下工作树/分支含未合入工作，已保留未清理：${lines.join('；')}`,
        taskId: ctx.store.tasks.getTask(taskId)?.status === 'archived' ? null : taskId,
      });
    }
    if (report.failed && report.failed.length > 0) {
      const lines = report.failed.map((f) => `${f.branch || f.path || 'worktree'}：${f.reason}`);
      ctx.emit('kernel/notice', {
        level: 'warn',
        message: `以下工作树清理暂时失败，将在后续启动时重试：${lines.join('；')}`,
        taskId: ctx.store.tasks.getTask(taskId)?.status === 'archived' ? null : taskId,
      });
    }
    return report;
  }
}
