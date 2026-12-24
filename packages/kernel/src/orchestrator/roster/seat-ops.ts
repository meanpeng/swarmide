import {
  isHostInterruptedStatusReason,
  type AbsPath,
  type BoardRecord,
  type BoardSeq,
  type ClearIdleRosterResult,
  type Seat,
  type SeatId,
  type Task,
  type TaskId,
} from '@swarmide/shared';
import { leadUsesIntegrationWorktree } from '../../util/lead-worktree';
import { KernelError } from '../../errors';
import type { McpArgs } from '../../mcp/schemas';
import { resolveRepoKey } from '../../experience/repo-key';
import { normalizeProjectDir } from '../../experience/similarity';
import {
  emitSeat,
  emitTask,
  type OrchestratorContext,
  RECOVERABLE_RUNTIMES,
  requireSeat,
  requireTask,
  requeueStuckMail,
  stuckMailOfSeat,
} from '../context';
import { IDLE_ROSTER_CLEARED, OPEN_ASSIGNMENT_STATES, type RosterServiceDeps, type RosterState } from './roster-shared';
import { clearHostInterruptBarrier } from '../sessions/host-interrupt-barriers';
import { recoverNonGitTasks } from './git-recovery';
import type { WorkspaceRosterSyncPort } from './workspace-roster-sync';

export interface RetrySeatOptions {
  mode?: 'manual' | 'auto';
  alsoResumingHandles?: string[];
  drain?: boolean;
}

export class SeatOps {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RosterServiceDeps,
    private readonly state: RosterState,
    private readonly workspaceSync: WorkspaceRosterSyncPort,
  ) {}

  idleRosterSeatIds(task: Task): SeatId[] {
    if (!task?.projectDir || task.status === 'archived') return [];
    const candidates = this.ctx.store.tasks
      .idleRosterCandidateIds(task.id)
      .filter((id) => !this.deps.turns.has(id) && !this.deps.assignments.isAssigning(id) && !this.deps.sessions.hasActiveContextAction(id));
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
    if (
      seat.runtime !== 'idle' ||
      this.deps.turns.has(id) ||
      this.deps.assignments.isAssigning(id) ||
      this.deps.sessions.hasActiveContextAction(id)
    )
      return '成员正在处理工作';
    if (seat.currentSessionId || store.runtime.sessionsOfSeat(taskId, id).length) return '成员已建立过会话';
    if (seat.worktree || store.runtime.worktree(taskId, id)) return '成员已有工作树';
    if (
      store.workflow.verdictsByChecker(taskId, id).length ||
      store.workflow.assignmentsOf(taskId).some((a) => a.seatId === id || a.checkerSeatIds.includes(id))
    )
      return '成员已有派活或审查记录';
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
        result.removed.push(
          await this.dismissSeat(taskId, seatId, false, {
            cascadeWorkspaceRoster: false,
            requireIdleRoster: true,
          }),
        );
      } catch (err) {
        if (!(err instanceof KernelError)) throw err;
        result.skipped.push({ seatId, handle: seat?.handle ?? seatId, reason: err.message });
      }
    }
    return result;
  }

  async dismissSeat(
    taskId: TaskId,
    seatId: SeatId,
    discardUnmergedWork: boolean,
    {
      cascadeWorkspaceRoster = true,
      preserveWorkspaceRoster = false,
      retireIfUnusedNewMember = false,
      requireIdleRoster = false,
      persistCleanup = false,
    } = {},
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
        await this.deps.terminals.closeSeat(taskId, seatId);
        // Messages and assignments can arrive while terminal closure is pending.
        assertIdle();
        return this.markDismissed(taskId, seatId, IDLE_ROSTER_CLEARED, true);
      }
      if (cur.lifecycle === 'dismissed') return cur;
      if (store.tasks.getTask(taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能解雇成员');
      const updated = await this.retireSeat(cur, discardUnmergedWork, preserveWorkspaceRoster, persistCleanup);
      if (!preserveWorkspaceRoster && cur.memberId) {
        await this.workspaceSync.leaveWorkspaceRoster(cur, cascadeWorkspaceRoster);
      } else if (retireIfUnusedNewMember && cur.memberId) {
        // Re-verify inside the roster lock and an atomic transaction after all awaits so a concurrently
        // created task that inherited this member cannot have its shared workspace member retired.
        store.tx(() => {
          const fresh = store.tasks.getSeat(taskId, seatId);
          if (fresh && fresh.memberId && this.isUnusedNewWorkspaceMember(taskId, fresh)) {
            store.tasks.retireWorkspaceMember(fresh.memberId, this.ctx.now());
          }
        });
      }
      return updated;
    };
    const updated =
      task?.projectDir && seat.role === 'member' ? await this.state.withRosterLock(task.projectDir, seat.handle, run) : await run();
    this.ctx.drainQueue();
    return updated;
  }

  private isUnusedNewWorkspaceMember(taskId: TaskId, seat: Seat): boolean {
    const { store } = this.ctx;
    if (seat.role !== 'member' || !seat.memberId || seat.ephemeral) return false;
    if (store.tasks.isInheritedRosterSeat(taskId, seat.id)) return false;
    if (store.tasks.activeSeatsForMember(seat.memberId).some((s) => s.id !== seat.id)) return false;
    if (seat.currentSessionId || store.runtime.sessionsOfSeat(taskId, seat.id).length > 0) return false;
    if (store.workflow.verdictsByChecker(taskId, seat.id).length > 0) return false;
    if (store.workflow.assignmentsOf(taskId).some((a) => a.seatId === seat.id || a.checkerSeatIds.includes(seat.id))) return false;
    if (store.execution.seatEventsOfKind(taskId, seat.id, 'agent_message').length > 0) return false;
    if (store.execution.seatEventsOfKind(taskId, seat.id, 'handoff').length > 0) return false;
    return true;
  }

  /** `scope` can only be `task` (enforced by the dismiss runtime schema). */
  async mcpDismiss(taskId: TaskId, args: McpArgs<'dismiss'>): Promise<Seat> {
    const target = this.ctx.resolveTargetSeat(taskId, args.seatHandle);
    return this.dismissSeat(taskId, target.id, args.discardUnmergedWork === true, {
      cascadeWorkspaceRoster: false,
      preserveWorkspaceRoster: true,
      retireIfUnusedNewMember: true,
      persistCleanup: true,
    });
  }

  async renameSeat(taskId: TaskId, seatId: SeatId, rawHandle: string): Promise<{ seat: Seat; renamedSeatIds: SeatId[] }> {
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
    if (newHandle === seat.handle) return { seat, renamedSeatIds: [] };

    const execute = async () => {
      const curTask = store.tasks.getTask(taskId);
      if (!curTask || curTask.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能重命名成员');
      const curSeat = store.tasks.getSeat(taskId, seatId);
      if (!curSeat || curSeat.lifecycle === 'dismissed') throw new KernelError('conflict', '已解雇成员不能重命名');
      if (curSeat.handle === newHandle) return { seat: curSeat, renamedSeatIds: [] as SeatId[] };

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
        store.tasks.renameSeatDisplay(
          targets.map((target) => target.id),
          newHandle,
        );
        if (member && normDir) {
          store.tasks.renameWorkspaceMember(member, newHandle, now);
          const dirs = store.experience.renameMemberDisplay(member.id, newHandle);
          if (dirs.length) {
            mirrorDirs = store.experience.listMirrorDirsForRepos([normDir, ...dirs], [repoKey, member.repoKey]);
            for (const dir of mirrorDirs) store.experience.bumpMirrorDirtyGen(dir, dir === normDir ? repoKey : null);
          }
        }
        boardEv = store.board.appendEvent({
          taskId,
          kind: 'system',
          from: { kind: 'kernel' },
          body: `成员已原位更名：@${oldHandle} → @${newHandle}`,
          payload: { type: 'seat_renamed', seatId: curSeat.id, oldHandle, newHandle, renamedSeatIds: targets.map((s) => s.id) },
          createdAt: now,
        });
        store.tasks.touchTask(taskId, now);
      });

      const affected = new Set<TaskId>([taskId]);
      for (const t of targets) {
        affected.add(t.taskId);
        emitSeat(this.ctx, t.taskId, t.id);
      }
      for (const tid of affected) emitTask(this.ctx, tid);
      this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, boardEv.seq)! });
      if (mirrorDirs.length) await this.deps.experience.publishMemberRename(mirrorDirs, newHandle, taskId);
      return { seat: store.tasks.getSeat(taskId, seatId)!, renamedSeatIds: targets.map((s) => s.id) };
    };

    if (task.projectDir && seat.role === 'member') {
      const [first, second] = seat.handle < newHandle ? [seat.handle, newHandle] : [newHandle, seat.handle];
      return this.state.withRosterLock(task.projectDir, first, () => this.state.withRosterLock(task.projectDir!, second, execute));
    }
    return execute();
  }

  private async retireSeat(
    seat: Seat,
    discardUnmergedWork: boolean,
    suppressRosterRefill: boolean,
    persistCleanup: boolean,
  ): Promise<Seat> {
    const { store } = this.ctx;
    this.state.retiring.add(seat.id);
    try {
      await Promise.all([this.deps.checks.cancel(seat.taskId, seat.id), this.deps.wtFlow.environments.stop(seat.taskId, seat.id)]);
      return await this.deps.assignments.runSeatExclusive(seat.taskId, seat.id, async () => {
        await this.ctx.worktrees.assertRemovableWorktree(seat.taskId, seat.id, { discardUnmergedWork });
        await this.deps.terminals.closeSeat(seat.taskId, seat.id);
        const current = requireSeat(store, seat.taskId, seat.id);
        if (current.currentSessionId) await this.deps.sessions.closeSession(current.currentSessionId);
        if (store.tasks.getTask(seat.taskId)?.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），成员未解雇');
        if (!persistCleanup && current.worktree) {
          await this.ctx.worktrees.removeSeatWorktree(seat.taskId, seat.id, { discardUnmergedWork });
          const worktree = store.runtime.worktreeByPath(current.worktree.path);
          if (worktree) this.ctx.emit('worktree/updated', { worktree });
        }
        const dismissed = this.markDismissed(
          seat.taskId,
          seat.id,
          undefined,
          suppressRosterRefill,
          persistCleanup ? discardUnmergedWork : undefined,
        );
        if (persistCleanup) await this.retryPendingWorktreeCleanups(seat.taskId, seat.id);
        return dismissed;
      });
    } finally {
      this.state.retiring.delete(seat.id);
    }
  }

  markDismissedInTx(
    taskId: TaskId,
    seatId: SeatId,
    now: number,
    statusReason?: string,
    suppressRosterRefill = false,
    supersededGates?: BoardSeq[],
  ): SeatId[] {
    const { store } = this.ctx;
    const pending = store.board.deliveriesFor(taskId, seatId, ['pending', 'delivered']).map((d) => d.seq);
    if (pending.length) store.board.setDeliveryState(taskId, seatId, pending, 'failed', now);
    const relinked = store.tasks.clearChecksOf(taskId, seatId);
    const seat = store.tasks.getSeat(taskId, seatId);
    const cancelledIds = new Set<string>();
    for (const a of store.workflow.assignmentsOf(taskId, seatId)) {
      if (OPEN_ASSIGNMENT_STATES.has(a.state)) {
        store.workflow.updateAssignment(taskId, a.id, { state: 'cancelled' }, now);
        cancelledIds.add(a.id);
      }
    }
    if (cancelledIds.size > 0) {
      for (const gate of store.gates.pendingGates(taskId, ['review_escalation'])) {
        const gp = gate.payload as (Record<string, unknown> & { assignmentId?: string }) | null;
        if (!gp?.assignmentId || !cancelledIds.has(gp.assignmentId)) continue;
        store.gates.updatePayload(taskId, gate.seq, 'pending', {
          ...gp,
          status: 'resolved',
          decision: 'superseded',
          decidedAt: now,
          resolution: '作者已退场，对应派工单已取消，该升级决策卡已自动收口。',
        });
        supersededGates?.push(gate.seq);
      }
    }
    store.tasks.updateSeat(taskId, seatId, {
      lifecycle: 'dismissed',
      runtime: 'idle',
      dismissedAt: now,
      statusReason,
      currentSessionId: null,
    });
    clearHostInterruptBarrier(store, seatId);
    if (store.tasks.nonGitWriter(taskId) === seatId) store.tasks.clearNonGitWriter(taskId);
    if (suppressRosterRefill && seat?.memberId) store.tasks.setSuppressRosterRefill(taskId, seatId, true);
    return relinked;
  }

  markDismissed(taskId: TaskId, seatId: SeatId, statusReason?: string, suppressRosterRefill = false, discardUnmergedWork?: boolean): Seat {
    const { store } = this.ctx;
    void this.deps.checks.cancel(taskId, seatId);
    this.deps.sessions.revokeSeatMcp(seatId);
    this.deps.turns.delete(seatId);
    const now = this.ctx.now();
    let relinked: SeatId[] = [];
    const supersededGates: BoardSeq[] = [];
    store.tx(() => {
      relinked = this.markDismissedInTx(taskId, seatId, now, statusReason, suppressRosterRefill, supersededGates);
      const wt = store.runtime.worktree(taskId, seatId);
      if (discardUnmergedWork !== undefined && wt && wt.state !== 'removed') {
        store.runtime.upsertPendingWorktreeCleanup({
          worktreePath: wt.path,
          taskId,
          seatId,
          repoRoot: wt.repoRoot,
          branch: wt.branch,
          discardUnmergedWork,
          createdAt: now,
        });
      }
    });
    const updated = store.tasks.getSeat(taskId, seatId)!;
    this.ctx.emit('seat/updated', { seat: updated });
    for (const id of relinked) emitSeat(this.ctx, taskId, id);
    for (const seq of supersededGates) this.deps.gates.emitGateUpdated(taskId, seq);
    return updated;
  }

  seatBusyReason(seat: Seat): string | null {
    const { store } = this.ctx;
    if (seat.lifecycle === 'provisioning') return '正在初始化';
    if (this.deps.assignments.isAssigning(seat.id)) return '正在被派活';
    if (this.deps.checks.hasPreflight(seat.taskId, seat.id)) return '正在执行提审检查';
    if (this.deps.sessions.hasOpeningSession(seat.id)) return '正在启动会话';
    if (this.deps.turns.has(seat.id) || this.deps.sessions.hasActiveContextAction(seat.id) || seat.runtime !== 'idle')
      return '正在工作或有未恢复的回合';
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
    if (store.workflow.pendingApprovals(taskId).some((a) => a.seatId === seatId)) return '有待处理审批';

    const reports =
      seat.access === 'read'
        ? store.execution
            .seatEventsOfKind(taskId, seatId, 'agent_message')
            .filter((e) => e.payload?.type === 'report_done')
            .map((e) => ({
              createdAt: e.createdAt,
              assignmentId: typeof e.payload?.assignmentId === 'string' && e.payload.assignmentId ? e.payload.assignmentId : null,
            }))
        : [];

    const activeSeatIds = new Set(
      store.tasks
        .listSeats(taskId)
        .filter((s) => s.lifecycle === 'active')
        .map((s) => s.id),
    );
    const openAssignments = store.workflow
      .assignmentsOf(taskId)
      .filter((a) => activeSeatIds.has(a.seatId) && OPEN_ASSIGNMENT_STATES.has(a.state));
    for (const a of openAssignments) {
      if (a.seatId === seatId) {
        if (seat.access === 'read' && a.checkerSeatIds.length === 0 && a.state !== 'in_review') {
          const reported =
            reports.some((r) => r.assignmentId === a.id) || reports.some((r) => r.assignmentId === null && r.createdAt >= a.createdAt);
          if (reported) continue;
        }
        return a.state === 'in_review'
          ? '有待审交付'
          : a.state === 'arbitrating' || a.state === 'needs_user'
            ? '有待裁决的派工单'
            : '有未结派活';
      }
      if (a.checkerSeatIds.includes(seatId)) {
        return a.state === 'in_review'
          ? '有待完成的审查交付'
          : a.state === 'arbitrating' || a.state === 'needs_user'
            ? '涉及待裁决的派工单'
            : '被指定为在途派活的审查人';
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

  async retrySeat(taskId: TaskId, seatId: SeatId, opts: RetrySeatOptions = {}): Promise<{ seat: Seat; requeued: BoardSeq[] }> {
    const { store } = this.ctx;
    const mode = opts.mode ?? 'manual';
    let seat = requireSeat(store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    const task = store.tasks.getTask(taskId)!;
    if (
      task.status === 'archived' ||
      (task.status === 'completed' && !(seatId === task.leadSeatId && leadUsesIntegrationWorktree(store, taskId)))
    )
      throw new KernelError('conflict', `任务已${task.status === 'archived' ? '归档' : '完成'}，无法重试成员`);
    if (mode === 'auto' && task.status !== 'active') throw new KernelError('conflict', '任务未处于进行中，无法自动续跑');
    if (this.deps.turns.has(seatId)) throw new KernelError('conflict', `成员 @${seat.handle} 仍有回合在运行`);
    const interrupted = seat.runtime === 'idle' && isHostInterruptedStatusReason(seat.statusReason);
    const previousReason = isHostInterruptedStatusReason(seat.statusReason) ? seat.statusReason : null;
    const reprovision = mode === 'manual' && seat.lifecycle === 'failed_provisioning';
    if (reprovision) {
      store.tasks.updateSeat(taskId, seatId, { lifecycle: 'active', runtime: 'idle', statusReason: null });
      seat = await this.deps.wtFlow.ensureSeatWorktree(taskId, seatId);
    }
    if (seat.lifecycle !== 'active') throw new KernelError('conflict', `成员 @${seat.handle} 当前不在岗（${seat.lifecycle}），无法重试`);
    if (
      !interrupted &&
      !reprovision &&
      !RECOVERABLE_RUNTIMES.has(seat.runtime) &&
      !(seat.runtime === 'idle' && stuckMailOfSeat(store, taskId, seatId).length > 0)
    ) {
      throw new KernelError('conflict', `成员 @${seat.handle} 当前状态为 ${seat.runtime}，没有需要重试的消息`);
    }
    let resumedTask: Task | null = null;
    let resumeEvent: BoardRecord | null = null;
    const requeued = store.tx(() => {
      const now = this.ctx.now();
      let r: BoardSeq[];
      if (interrupted) {
        const stuck = stuckMailOfSeat(store, taskId, seatId);
        const pendingSeqs = store.board.deliveriesFor(taskId, seatId, ['pending']).map((d) => d.seq);
        const priorResumeSeqs = new Set(
          store.board
            .eventsBySeqs(taskId, [...new Set([...stuck, ...pendingSeqs])])
            .filter((e) => e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'seat_resumed')
            .map((e) => e.seq),
        );
        if (priorResumeSeqs.size > 0) store.board.setDeliveryState(taskId, seatId, [...priorResumeSeqs], 'failed', now);
        r = stuck.filter((seq) => !priorResumeSeqs.has(seq));
        store.tasks.updateSeatExt(taskId, seatId, { crashCount: 0 });
        if (r.length > 0) store.board.setDeliveryState(taskId, seatId, r, 'pending', now);
      } else {
        r = requeueStuckMail(store, taskId, seatId, now);
      }
      store.tasks.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: null });
      clearHostInterruptBarrier(store, seatId);
      if (mode === 'manual' && task.status === 'paused') {
        store.tasks.updateTaskExt(taskId, { pauseReason: null });
        store.tasks.updateTask(taskId, { status: 'active' }, now);
        resumedTask = store.tasks.getTask(taskId);
      }
      if (interrupted) {
        const alsoResumingHandles = opts.alsoResumingHandles?.length ? opts.alsoResumingHandles : undefined;
        const body = mode === 'auto' ? `应用重启后已自动继续 @${seat.handle}` : `已手动继续 @${seat.handle}（上次运行被中断）`;
        resumeEvent = store.board.appendEvent({
          taskId,
          kind: 'system',
          from: { kind: 'kernel' },
          body,
          payload: {
            type: 'seat_resumed',
            seatId,
            mode,
            previousReason: previousReason ?? 'host_crash',
            ...(alsoResumingHandles ? { alsoResumingHandles } : {}),
          },
          createdAt: now,
        });
        store.board.insertDelivery(taskId, resumeEvent.seq, seatId, seat.role === 'lead' ? 'lead' : 'direct');
        if (!resumedTask) store.tasks.touchTask(taskId, now);
      }
      // Together with the requeued mail: a crash must not leave a settled card with a seat nobody retries.
      this.deps.gates.resolveQuotaGatesOfSeat(taskId, seatId, 'superseded');
      return r;
    });
    if (resumedTask) this.ctx.emit('task/updated', { task: resumedTask });
    if (resumeEvent) this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, (resumeEvent as BoardRecord).seq)! });
    this.ctx.emit('seat/updated', { seat: store.tasks.getSeat(taskId, seatId)! });
    if (opts.drain !== false) this.ctx.drainQueue();
    return { seat: store.tasks.getSeat(taskId, seatId)!, requeued };
  }

  async retryPendingWorktreeCleanups(filterTaskId?: TaskId, filterSeatId?: SeatId): Promise<void> {
    const { store } = this.ctx;
    for (const item of store.runtime.listPendingWorktreeCleanups(filterTaskId)) {
      if (filterSeatId !== undefined && item.seatId !== filterSeatId) continue;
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
    await this.retryPendingWorktreeCleanups();
    for (const task of store.tasks.listTasks(false)) {
      this.deps.gates.reconcileStale(task.id, (id) => this.deps.assignments.reconcileEscalations(id));
    }
    await recoverNonGitTasks(this.ctx, { requireClean: true });
  }
}
