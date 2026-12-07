import type {
  AbsPath, BoardRecord, BoardSeq, ClearIdleRosterResult, Seat, SeatId, TalentCandidate, Task, TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { resolveRepoKey } from '../experience/repo-key';
import { normalizeProjectDir } from '../experience/similarity';
import {
  emitSeat, emitTask, type OrchestratorContext, RECOVERABLE_RUNTIMES, requireSeat, requireTask, requeueStuckMail, stuckMailOfSeat,
} from './context';
import { IDLE_ROSTER_CLEARED, OPEN_ASSIGNMENT_STATES, type RosterServiceDeps, type RosterState } from './roster-shared';
import type { WorkspaceRosterSyncPort } from './workspace-roster-sync';

export class SeatOps {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RosterServiceDeps,
    private readonly state: RosterState,
    private readonly workspaceSync: WorkspaceRosterSyncPort,
  ) {}

  idleRosterSeatIds(task: Task): SeatId[] {
    if (!task?.projectDir || task.status === 'archived') return [];
    const candidates = this.ctx.store.tasks.idleRosterCandidateIds(task.id).filter(
      (id) => !this.deps.turns.has(id) && !this.deps.isAssigning(id) && !this.deps.sessions.hasActiveContextAction(id),
    );
    if (!candidates.length) return [];
    const nonIdle = this.ctx.store.tasks.nonIdleRosterSeatIds(task.id, candidates);
    return candidates.filter((id) => !nonIdle.has(id));
  }

  idleRosterSeatReason(task: Task | null, seat: Seat): string | null {
    const { store } = this.ctx;
    const { taskId, id } = seat;
    if (!task?.projectDir || task.status === 'archived') return '当前任务无可清理的工作区花名册';
    if (seat.role !== 'member' || seat.lifecycle !== 'active') return '成员当前不在岗';
    if (!store.tasks.isInheritedRosterSeat(taskId, id)) return '成员并非来自其他任务的花名册副本';
    if (seat.runtime !== 'idle' || this.deps.turns.has(id) || this.deps.isAssigning(id)
        || this.deps.sessions.hasActiveContextAction(id)) return '成员正在处理工作';
    if (seat.currentSessionId || store.runtime.sessionsOfSeat(taskId, id).length) return '成员已建立过会话';
    if (seat.worktree || store.runtime.worktree(taskId, id)) return '成员已有工作树';
    if (store.workflow.verdictsByChecker(taskId, id).length
        || store.workflow.assignmentsOf(taskId).some((a) => a.seatId === id || a.checkerSeatIds.includes(id))) return '成员已有派活或审查记录';
    if (store.board.listQueued(taskId).some((q) => q.seatId === id)) return '成员有排队消息';
    if (store.board.deliveriesFor(taskId, id, ['pending', 'delivered']).length) return '成员有待投递消息';
    if (store.workflow.pendingApprovals(taskId).some((a) => a.seatId === id)) return '成员有待批审批';
    return store.tasks.hasSeatBoardActivity(taskId, id) ? '成员已参与任务看板' : null;
  }

  async clearIdleRoster(taskId: TaskId, seatIds: SeatId[]): Promise<ClearIdleRosterResult> {
    const { store } = this.ctx;
    requireTask(store, taskId);
    if (!Array.isArray(seatIds) || !seatIds.every((id) => typeof id === 'string' && id.length > 0)) {
      throw new KernelError('bad_request', '请提供有效的成员 ID 列表');
    }
    const result: ClearIdleRosterResult = { removed: [], skipped: [] };
    for (const seatId of new Set(seatIds)) {
      const seat = store.tasks.getSeat(taskId, seatId);
      try {
        result.removed.push(await this.dismissSeat(taskId, seatId, false, {
          cascadeWorkspaceRoster: false, requireIdleRoster: true,
        }));
      } catch (err) {
        if (!(err instanceof KernelError)) throw err;
        result.skipped.push({ seatId, handle: seat?.handle ?? seatId, reason: err.message });
      }
    }
    return result;
  }

  async dismissSeat(
    taskId: TaskId, seatId: SeatId, discardUnmergedWork: boolean, { cascadeWorkspaceRoster = true, preserveWorkspaceRoster = false, requireIdleRoster = false } = {},
  ): Promise<Seat> {
    const { store } = this.ctx;
    const seat = requireSeat(store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    if (seat.role === 'lead') throw new KernelError('bad_request', 'cannot dismiss the lead seat');
    if (seat.lifecycle === 'dismissed' && !requireIdleRoster) return seat;
    const task = store.tasks.getTask(taskId);
    if (task?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能解雇成员');
    const run = async (): Promise<Seat> => {
      const cur = store.tasks.getSeat(taskId, seatId)!;
      if (requireIdleRoster) {
        const assertIdle = () => {
          const reason = this.idleRosterSeatReason(store.tasks.getTask(taskId), store.tasks.getSeat(taskId, seatId)!);
          if (reason) throw new KernelError('conflict', reason);
        };
        assertIdle();
        await this.deps.closeTerminals(taskId, seatId);
        // Messages and assignments can arrive while terminal closure is pending.
        assertIdle();
        return this.markDismissed(taskId, seatId, IDLE_ROSTER_CLEARED, true);
      }
      if (cur.lifecycle === 'dismissed') return cur;
      if (store.tasks.getTask(taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能解雇成员');
      const updated = await this.retireSeat(cur, discardUnmergedWork, preserveWorkspaceRoster);
      if (!preserveWorkspaceRoster && cur.memberId) await this.workspaceSync.leaveWorkspaceRoster(cur, cascadeWorkspaceRoster);
      return updated;
    };
    const updated = task?.projectDir && seat.role === 'member' ? await this.state.withRosterLock(task.projectDir, seat.handle, run) : await run();
    this.ctx.drainQueue();
    return updated;
  }

  async mcpDismiss(taskId: TaskId, args: Record<string, unknown>): Promise<Seat> {
    if (args.scope !== undefined && args.scope !== 'task') {
      throw new KernelError('bad_request', 'dismiss 仅支持将成员移出本任务（scope="task"）；彻底移出工作区花名册或合并成员请使用 revise_roster');
    }
    const target = this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? ''));
    return this.dismissSeat(taskId, target.id, args.discardUnmergedWork === true, {
      cascadeWorkspaceRoster: false, preserveWorkspaceRoster: true,
    });
  }

  async renameSeat(taskId: TaskId, seatId: SeatId, rawHandle: string): Promise<{ seat: Seat; migratedExperiences: number; renamedSeatIds: SeatId[] }> {
    const { store } = this.ctx;
    const task = requireTask(store, taskId);
    if (task.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能重命名成员');
    const seat = requireSeat(store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    if (seat.lifecycle === 'dismissed') throw new KernelError('conflict', '已解雇成员不能重命名');

    const newHandle = String(rawHandle ?? '').trim();
    if (!newHandle) throw new KernelError('bad_request', '岗位名不能为空');
    if (newHandle.length > 40) throw new KernelError('bad_request', '岗位名不能超过 40 个字符');
    if (/[\r\n\t\0]/.test(newHandle)) throw new KernelError('bad_request', '岗位名不能包含换行或控制字符');
    if (newHandle.startsWith('@')) throw new KernelError('bad_request', '岗位名无需以 @ 开头');
    if (newHandle === seat.handle) return { seat, migratedExperiences: 0, renamedSeatIds: [] };

    const execute = async () => {
      const curTask = store.tasks.getTask(taskId);
      if (!curTask || curTask.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能重命名成员');
      const curSeat = store.tasks.getSeat(taskId, seatId);
      if (!curSeat || curSeat.lifecycle === 'dismissed') throw new KernelError('conflict', '已解雇成员不能重命名');
      if (curSeat.handle === newHandle) return { seat: curSeat, migratedExperiences: 0, renamedSeatIds: [] as SeatId[] };

      const oldHandle = curSeat.handle;
      if (store.tasks.seatByHandle(taskId, newHandle)) throw new KernelError('conflict', `本任务已存在成员 @${newHandle}，请换一个名称`);
      const projectDir = curTask.projectDir;
      const normDir = projectDir ? normalizeProjectDir(projectDir) : null;
      const repoKey = normDir && curSeat.memberId ? await resolveRepoKey(normDir) : null;
      const now = this.ctx.now();
      let boardEv!: BoardRecord;
      let targets: Seat[] = [];
      let mirrorDirs: AbsPath[] = [];
      store.tx(() => {
        const live = store.tasks.getSeat(taskId, seatId);
        if (store.tasks.getTask(taskId)?.status === 'archived' || !live || live.lifecycle === 'dismissed' || live.handle !== oldHandle) {
          throw new KernelError('conflict', '成员或任务状态已变化，请刷新后重试');
        }
        if (store.tasks.seatByHandle(taskId, newHandle)) throw new KernelError('conflict', `本任务已存在成员 @${newHandle}，请换一个名称`);
        targets = this.workspaceSync.resolveRenameTargets(projectDir, live, newHandle);
        const member = store.tasks.workspaceMember(live.memberId);
        store.tasks.renameSeatDisplay(targets.map((target) => target.id), newHandle);
        if (member && normDir) {
          store.tasks.renameWorkspaceMember(member, newHandle, now);
          const dirs = store.experience.renameMemberDisplay(member.id, newHandle);
          if (dirs.length) {
            mirrorDirs = store.experience.listMirrorDirsForRepos([normDir, ...dirs], [repoKey, member.repoKey]);
            for (const dir of mirrorDirs) store.experience.bumpMirrorDirtyGen(dir, dir === normDir ? repoKey : null);
          }
        }
        boardEv = store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' }, body: `成员已原位更名：@${oldHandle} → @${newHandle}`,
          payload: { type: 'seat_renamed', seatId: curSeat.id, oldHandle, newHandle, migratedExperiences: 0, renamedSeatIds: targets.map((s) => s.id) },
          createdAt: now,
        });
        store.tasks.touchTask(taskId, now);
      });

      const affected = new Set<TaskId>([taskId]);
      for (const t of targets) { affected.add(t.taskId); emitSeat(this.ctx, t.taskId, t.id); }
      for (const tid of affected) { emitTask(this.ctx, tid); this.deps.touchSeatPlans?.(tid); }
      this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, boardEv.seq)! });
      if (mirrorDirs.length) await this.deps.publishMemberRename(mirrorDirs, newHandle, taskId);
      return { seat: store.tasks.getSeat(taskId, seatId)!, migratedExperiences: 0, renamedSeatIds: targets.map((s) => s.id) };
    };

    if (task.projectDir && seat.role === 'member') {
      const [first, second] = seat.handle < newHandle ? [seat.handle, newHandle] : [newHandle, seat.handle];
      return this.state.withRosterLock(task.projectDir, first, () => this.state.withRosterLock(task.projectDir!, second, execute));
    }
    return execute();
  }

  async mcpRenameSeat(taskId: TaskId, args: Record<string, unknown>) {
    return this.renameSeat(taskId, this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? '')).id, String(args.newHandle ?? ''));
  }

  private async retireSeat(seat: Seat, discardUnmergedWork: boolean, suppressRosterRefill = false): Promise<Seat> {
    await this.deps.closeTerminals(seat.taskId, seat.id);
    if (seat.worktree) {
      await this.ctx.worktrees.removeSeatWorktree(seat.taskId, seat.id, { discardUnmergedWork });
      const wt = this.ctx.store.runtime.worktreeByPath(seat.worktree.path);
      if (wt) this.ctx.emit('worktree/updated', { worktree: wt });
    }
    if (seat.currentSessionId) await this.deps.sessions.closeSession(seat.currentSessionId);
    if (this.ctx.store.tasks.getTask(seat.taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），成员未解雇');
    return this.markDismissed(seat.taskId, seat.id, undefined, suppressRosterRefill);
  }

  markDismissedInTx(taskId: TaskId, seatId: SeatId, now: number, statusReason?: string, suppressRosterRefill = false): SeatId[] {
    const { store } = this.ctx;
    const pending = store.board.deliveriesFor(taskId, seatId, ['pending', 'delivered']).map((d) => d.seq);
    if (pending.length) store.board.setDeliveryState(taskId, seatId, pending, 'failed', now);
    const relinked = store.tasks.clearChecksOf(taskId, seatId);
    const seat = store.tasks.getSeat(taskId, seatId);
    store.tasks.updateSeat(taskId, seatId, { lifecycle: 'dismissed', runtime: 'idle', dismissedAt: now, statusReason, currentSessionId: null });
    if (store.tasks.nonGitWriter(taskId) === seatId) store.tasks.clearNonGitWriter(taskId);
    if (suppressRosterRefill && seat?.memberId) store.tasks.setSuppressRosterRefill(taskId, seatId, true);
    return relinked;
  }

  markDismissed(taskId: TaskId, seatId: SeatId, statusReason?: string, suppressRosterRefill = false): Seat {
    const { store } = this.ctx;
    void this.deps.cancelReviewChecks(taskId, seatId);
    this.deps.sessions.revokeSeatMcp(seatId);
    this.deps.turns.delete(seatId);
    const now = this.ctx.now();
    let relinked: SeatId[] = [];
    store.tx(() => {
      relinked = this.markDismissedInTx(taskId, seatId, now, statusReason, suppressRosterRefill);
    });
    const updated = store.tasks.getSeat(taskId, seatId)!;
    this.ctx.emit('seat/updated', { seat: updated });
    for (const id of relinked) emitSeat(this.ctx, taskId, id);
    this.deps.touchSeatPlans?.(taskId);
    return updated;
  }

  seatBusyReason(seat: Seat): string | null {
    const { store } = this.ctx;
    if (seat.lifecycle === 'provisioning') return '正在初始化';
    if (this.deps.isAssigning(seat.id)) return '正在被派活';
    if (this.deps.sessions.hasOpeningSession(seat.id)) return '正在启动会话';
    if (this.deps.turns.has(seat.id) || this.deps.sessions.hasActiveContextAction(seat.id) || seat.runtime !== 'idle') return '正在工作或有未恢复的回合';
    if (store.board.deliveriesFor(seat.taskId, seat.id, ['pending', 'delivered']).length > 0) return '有待投递的消息';
    if (store.board.listQueued(seat.taskId).some((q) => q.seatId === seat.id)) return '有排队中的消息';
    return null;
  }

  /** Comprehensive check for governance actions (merge / dismiss / check_resources): runtime busy + open assignments / reviews / escalations / review checks / approvals. */
  outstandingWorkReason(taskId: TaskId, seatId: SeatId): string | null {
    const { store } = this.ctx;
    const seat = store.tasks.getSeat(taskId, seatId);
    if (!seat || seat.lifecycle === 'dismissed') return null;
    const busy = this.seatBusyReason(seat);
    if (busy) return busy;
    if (this.deps.hasReviewCheckForSeat(taskId, seatId)) return '正在执行审查复跑';
    if (store.workflow.pendingApprovals(taskId).some((a) => a.seatId === seatId)) return '有待处理审批';

    const reports = seat.access === 'read'
      ? store.talent.seatEventsOfKind(taskId, seatId, 'agent_message')
        .filter((e) => e.payload?.type === 'report_done')
        .map((e) => ({ createdAt: e.createdAt, assignmentId: typeof e.payload?.assignmentId === 'string' && e.payload.assignmentId ? e.payload.assignmentId : null }))
      : [];

    const openAssignments = store.workflow.assignmentsOf(taskId).filter((a) => OPEN_ASSIGNMENT_STATES.has(a.state));
    for (const a of openAssignments) {
      if (a.seatId === seatId) {
        if (seat.access === 'read' && a.checkerSeatIds.length === 0 && a.state !== 'in_review') {
          const reported = reports.some((r) => r.assignmentId === a.id) || reports.some((r) => r.assignmentId === null && r.createdAt >= a.createdAt);
          if (reported) continue;
        }
        return a.state === 'in_review' ? '有待审交付' : a.state === 'escalated' ? '有待裁决的审查升级' : '有未结派活';
      }
      if (a.checkerSeatIds.includes(seatId)) {
        return a.state === 'in_review' ? '有待完成的审查交付' : a.state === 'escalated' ? '涉及未结审查升级' : '被指定为在途派活的审查人';
      }
    }
    for (const gate of store.gates.pendingGates(taskId, ['review_escalation'])) {
      const gp = gate.payload as { authorHandle?: string; checkerHandle?: string };
      if (gp.authorHandle === seat.handle || gp.checkerHandle === seat.handle) return '涉及未结审查升级';
    }
    return null;
  }

  governanceBusyReason(taskId: TaskId, seatId: SeatId): string | null {
    return this.outstandingWorkReason(taskId, seatId);
  }

  async retrySeat(taskId: TaskId, seatId: SeatId): Promise<{ seat: Seat; requeued: BoardSeq[] }> {
    const { store } = this.ctx;
    let seat = requireSeat(store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    const task = store.tasks.getTask(taskId)!;
    if (task.status === 'archived' || task.status === 'completed') throw new KernelError('conflict', `任务已${task.status === 'archived' ? '归档' : '完成'}，无法重试成员`);
    if (this.deps.turns.has(seatId)) throw new KernelError('conflict', `成员 @${seat.handle} 仍有回合在运行`);
    const reprovision = seat.lifecycle === 'failed_provisioning';
    if (reprovision) {
      store.tasks.updateSeat(taskId, seatId, { lifecycle: 'active', runtime: 'idle', statusReason: null });
      seat = await this.deps.wtFlow.ensureSeatWorktree(taskId, seatId);
    }
    if (seat.lifecycle !== 'active') throw new KernelError('conflict', `成员 @${seat.handle} 当前不在岗（${seat.lifecycle}），无法重试`);
    if (!reprovision && !RECOVERABLE_RUNTIMES.has(seat.runtime) && !(seat.runtime === 'idle' && stuckMailOfSeat(store, taskId, seatId).length > 0)) {
      throw new KernelError('conflict', `成员 @${seat.handle} 当前状态为 ${seat.runtime}，没有需要重试的消息`);
    }
    const requeued = store.tx(() => {
      const r = requeueStuckMail(store, taskId, seatId, this.ctx.now());
      store.tasks.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: null });
      return r;
    });
    this.ctx.emit('seat/updated', { seat: store.tasks.getSeat(taskId, seatId)! });
    this.deps.gates.resolveQuotaGatesOfSeat(taskId, seatId, 'superseded');
    this.ctx.drainQueue();
    return { seat: store.tasks.getSeat(taskId, seatId)!, requeued };
  }

  async retryPendingWorktreeCleanups(filterTaskId?: TaskId): Promise<void> {
    const { store } = this.ctx;
    for (const item of store.runtime.listPendingWorktreeCleanups(filterTaskId)) {
      const wt = store.runtime.worktree(item.taskId, item.seatId);
      if (!wt || wt.state === 'removed') {
        store.runtime.deletePendingWorktreeCleanup(item.worktreePath);
        continue;
      }
      if (wt.path !== item.worktreePath || wt.repoRoot !== item.repoRoot || wt.branch !== item.branch) {
        // Identity drifted; never remove an unrelated worktree.
        store.runtime.deletePendingWorktreeCleanup(item.worktreePath);
        continue;
      }
      const seat = store.tasks.getSeat(item.taskId, item.seatId);
      if (!seat || seat.lifecycle !== 'dismissed' || this.deps.turns.has(item.seatId)) continue;
      try {
        await this.ctx.worktrees.removeSeatWorktree(item.taskId, item.seatId, { discardUnmergedWork: item.discardUnmergedWork });
        store.runtime.deletePendingWorktreeCleanup(item.worktreePath);
        const updated = store.runtime.worktreeByPath(item.worktreePath);
        if (updated) this.ctx.emit('worktree/updated', { worktree: updated });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        store.runtime.recordPendingWorktreeCleanupError(item.worktreePath, msg, this.ctx.now());
        this.ctx.emit('kernel/notice', {
          level: 'warn',
          message: `重试清理已退场成员 @${seat.handle} 的工作树失败（归档任务或重启时可重试）：${msg}`,
          taskId: item.taskId,
        });
      }
    }
  }

  async reconcileOnStartup(): Promise<void> {
    const { store } = this.ctx;
    this.deps.sessions.reconcileDeadSessions(this.ctx.now());
    await this.retryPendingWorktreeCleanups();
    for (const task of store.tasks.listTasks(false)) {
      this.deps.gates.reconcileStale(task.id, (id) => this.deps.reconcileEscalations(id), true);
      if ((task.status !== 'active' && task.status !== 'paused') || !task.projectDir || !task.projectId) continue;
      if (!store.tasks.taskExt(task.id).nonGit || !store.tasks.project(task.projectId)?.repoHash) continue;
      const probe = await this.ctx.worktrees.inspectProject(task.projectDir).catch(() => null);
      if (!probe?.isGit || !probe.repoRoot || probe.dirty) continue;
      const healed: Seat[] = [];
      store.tx(() => {
        store.tasks.updateTaskExt(task.id, { nonGit: false, repoRoot: probe.repoRoot, targetBranch: probe.targetBranch ?? 'HEAD', mainDirtyAtStart: false });
        store.tasks.clearNonGitWriter(task.id);
        for (const s of store.tasks.listSeats(task.id)) {
          if (s.lifecycle === 'failed_provisioning' && ((s.statusReason ?? '').includes('不是 Git 仓库') || (s.statusReason ?? '').includes('历史单写岗锁模式'))) {
            store.tasks.updateSeat(task.id, s.id, { lifecycle: 'active', runtime: 'idle', statusReason: null });
            healed.push(store.tasks.getSeat(task.id, s.id)!);
          }
        }
      });
      for (const s of healed) this.ctx.emit('seat/updated', { seat: s });
    }
  }

  listTalent(): TalentCandidate[] { return this.ctx.store.talent.candidates(); }
}
