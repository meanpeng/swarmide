import { deriveCandidatesFromSeats } from '@swarmide/shared';
import type {
  AbsPath,
  BoardRecord,
  CreatedTaskSnapshot,
  MemberId,
  MentionCandidate,
  ModelRef,
  PermissionProfile,
  ProjectId,
  Seat,
  SeatId,
  Task,
  TaskId,
  WorktreeInfo,
} from '@swarmide/shared';
import { emptyCharter } from '../../db/store';
import { KernelError } from '../../errors';
import { newId } from '../../util/ids';
import type { GitCheckpoint } from '../../worktree/checkpoints';
import { markEnvironmentPending } from '../../worktree/environment-store';
import type { CheckpointForkOrigin } from '../turns/checkpoint-history';
import { emitSeat, emitTask, requireTask, type OrchestratorContext } from '../context';
import { makeSeat, resolveCheckTargets, type RosterServiceDeps } from './roster-shared';
import type { WorkspaceRosterSyncPort } from './workspace-roster-sync';

// Workspace drafts hold a member key in the mention slot until task creation resolves its seat.
function workspaceMentionId(memberId: MemberId): SeatId {
  const key: string = memberId;
  return key as SeatId;
}

export class TaskLifecycle {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RosterServiceDeps,
    private readonly workspaceSync: WorkspaceRosterSyncPort,
    private readonly retryPendingWorktreeCleanups: (taskId?: TaskId) => Promise<void>,
  ) {}

  async createTask(
    params: { title?: string; projectDir: AbsPath | null; lead: ModelRef; permission: PermissionProfile },
    fork?: { checkpoint: GitCheckpoint | null; origin: CheckpointForkOrigin; repo: string | null },
  ): Promise<{ taskId: TaskId; inheritedSeatIds: CreatedTaskSnapshot['inheritedSeatIds'] }> {
    const { store } = this.ctx;
    const proj = params.projectDir ? await this.ctx.worktrees.inspectProject(params.projectDir) : null;
    const now = this.ctx.now();
    const taskId = newId('tsk') as TaskId;
    const leadSeat = makeSeat({
      taskId,
      handle: '主控',
      role: 'lead',
      charter: { ...emptyCharter(), responsibility: '任务主理：理解目标、决定单聊或按需定岗雇佣、跨模型分工与验收把关' },
      model: params.lead,
      permission: params.permission,
      access: 'write',
      lifecycle: 'active',
      createdAt: now,
    });
    const title = params.title?.trim() || '新任务';
    let inherited: [MemberId, Seat][] = [];

    let forkEvent: BoardRecord | undefined;
    const register = (worktree?: WorktreeInfo) =>
      store.tx(() => {
        // Re-read the workspace roster inside the registration transaction so forked tasks never inherit stale members.
        const roster = params.projectDir ? store.tasks.workspaceMembers(params.projectDir).filter((m) => m.handle !== leadSeat.handle) : [];
        inherited = roster.map((m): [MemberId, Seat] => [m.id, this.workspaceSync.rosterSeat(taskId, m, now)]);
        const projectId = params.projectDir
          ? store.tasks.upsertProject(newId('prj') as ProjectId, proj?.repoRoot ?? params.projectDir, proj?.repoHash ?? null, now)
          : null;
        store.tasks.insertTask({
          id: taskId,
          title,
          projectId,
          projectDir: params.projectDir,
          status: 'active',
          leadSeatId: leadSeat.id,
          createdAt: now,
          updatedAt: now,
        });
        store.tasks.insertSeat(leadSeat);
        for (const [, seat] of inherited) store.tasks.insertSeat(seat, { inheritedFromRoster: true });
        const idsByHandle = new Map(inherited.map(([, s]) => [s.handle, s.id]));
        for (const m of roster) {
          const checkerId = idsByHandle.get(m.handle)!;
          const checks = resolveCheckTargets(m.checksHandles, idsByHandle, checkerId);
          if (checks.length) store.tasks.setChecks(taskId, checkerId, checks);
        }
        if (proj)
          store.tasks.updateTaskExt(taskId, {
            repoRoot: proj.repoRoot,
            targetBranch: proj.targetBranch,
            nonGit: !proj.isGit,
            mainDirtyAtStart: proj.dirty,
          });
        store.board.reindexTaskTitle(taskId, title);
        if (worktree) {
          store.tasks.updateTask(taskId, { integrationBranch: worktree.branch, baseSha: worktree.baseSha }, now);
          store.runtime.insertWorktree(worktree);
          // A forked task's lead works in this worktree, unlike the integration worktree of an ordinary task.
          markEnvironmentPending(store, worktree);
        }
        if (fork) {
          forkEvent = store.board.appendEvent({
            taskId,
            kind: 'system',
            from: { kind: 'kernel' },
            createdAt: now,
            body: `从历史任务第 #${fork.origin.sourceTurnSeq} 回合${fork.origin.phase === 'after' ? '结束后' : '开始前'}分叉${worktree ? '，已建立独立工作树' : ''}。`,
            payload: fork.origin,
          });
        }
      });
    if (fork?.checkpoint && proj?.repoRoot !== fork.repo) throw new KernelError('conflict', '源任务的工作区已离开检查点所在的仓库');
    const forkWorktree =
      fork?.checkpoint && proj ? await this.ctx.worktrees.createForkIntegration(taskId, proj, fork.checkpoint, register) : null;
    if (!forkWorktree) register();

    emitTask(this.ctx, taskId);
    if (forkWorktree) this.ctx.emit('worktree/updated', { worktree: forkWorktree });
    if (forkEvent) this.ctx.emit('board/appended', { event: forkEvent });
    if (forkWorktree) this.deps.wtFlow.environments.begin(leadSeat);
    this.ctx.emit('seat/updated', { seat: leadSeat });
    const inheritedSeatIds: CreatedTaskSnapshot['inheritedSeatIds'] = {};
    for (const [srcId, seat] of inherited) {
      inheritedSeatIds[workspaceMentionId(srcId)] = seat.id;
      emitSeat(this.ctx, taskId, seat.id);
    }
    if (proj?.isGit && proj.dirty && !fork) {
      this.ctx.emit('kernel/notice', {
        level: 'info',
        message: '主工作区存在未提交改动；后续写岗工作树将从当前 HEAD 拉出，不包含这些未提交改动。',
        taskId,
      });
    }
    return { taskId, inheritedSeatIds };
  }

  renameTask(taskId: TaskId, title: string): Task {
    const { store } = this.ctx;
    const clean = title.trim();
    if (!clean) throw new KernelError('bad_request', 'title must not be empty');
    requireTask(store, taskId);
    store.tx(() => {
      store.tasks.updateTask(taskId, { title: clean }, this.ctx.now());
      store.board.reindexTaskTitle(taskId, clean);
    });
    const updated = store.tasks.getTask(taskId)!;
    this.ctx.emit('task/updated', { task: updated });
    return updated;
  }

  private readonly archiving = new Set<TaskId>();

  unarchiveTask(taskId: TaskId): Task {
    const { store } = this.ctx;
    if (this.archiving.has(taskId)) throw new KernelError('conflict', '归档中，请稍后恢复');
    const task = requireTask(store, taskId);
    if (task.status !== 'archived') return task;
    const completed = store.runtime.listMergeIntentsOfTask(taskId).some((intent) => intent.state === 'completed');
    store.tasks.updateTask(taskId, { status: completed ? 'completed' : 'active' }, this.ctx.now());
    emitTask(this.ctx, taskId);
    return store.tasks.getTask(taskId)!;
  }

  async archiveTask(taskId: TaskId): Promise<Task> {
    if (this.archiving.has(taskId)) throw new KernelError('conflict', '正在归档');
    this.archiving.add(taskId);
    try {
      return await this.finishArchive(taskId);
    } finally {
      this.archiving.delete(taskId);
    }
  }

  private async finishArchive(taskId: TaskId): Promise<Task> {
    const { store } = this.ctx;
    requireTask(store, taskId);
    store.tasks.updateTask(taskId, { status: 'archived' }, this.ctx.now());
    const checksStopped = Promise.all([this.deps.checks.cancel(taskId), this.deps.wtFlow.environments.stop(taskId)]);
    this.deps.sessions.revokeTaskMcp(taskId);
    for (const turn of this.deps.turns.cancelPendingStartupTurns(taskId)) {
      this.deps.steer.clear(turn.seatId);
      store.board.setDeliveryState(
        taskId,
        turn.seatId,
        turn.deliveredSeqs,
        turn.launchState === 'sending' ? 'unknown_outcome' : 'pending',
        this.ctx.now(),
      );
      store.tasks.updateSeat(taskId, turn.seatId, { runtime: 'idle' });
      emitSeat(this.ctx, taskId, turn.seatId);
    }
    for (const s of store.tasks.listSeats(taskId)) if (s.currentSessionId) await this.deps.sessions.dropSeatSession(s);
    await checksStopped;
    await this.deps.terminals.closeTask(taskId);
    await this.deps.wtFlow.settled(taskId);
    await this.retryPendingWorktreeCleanups(taskId);
    await this.deps.wtFlow.cleanupTask(taskId, (seat) => this.deps.sessions.dropSeatSession(seat));
    const updated = store.tasks.getTask(taskId)!;
    this.ctx.emit('task/updated', { task: updated });
    return updated;
  }

  mentionCandidates(taskId: TaskId): MentionCandidate[] {
    requireTask(this.ctx.store, taskId);
    return deriveCandidatesFromSeats(taskId, this.ctx.store.tasks.listSeats(taskId));
  }

  workspaceMentionCandidates(projectDir: AbsPath): MentionCandidate[] {
    return this.ctx.store.tasks.workspaceMembers(projectDir).map((s) => ({
      taskId: 'workspace' as TaskId,
      seatId: workspaceMentionId(s.id),
      handle: s.handle,
      backend: s.model.backend,
      modelId: s.model.modelId,
      effort: s.model.effort,
      runtime: 'idle',
    }));
  }
}
