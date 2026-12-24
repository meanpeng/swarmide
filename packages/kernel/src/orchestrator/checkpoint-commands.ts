import type { CommandParams, TaskId, TaskSnapshot } from '@swarmide/shared';
import { KernelError } from '../errors';
import { markEnvironmentPending } from '../worktree/environment-store';
import type { BackgroundChecks } from './checks/background-checks';
import type { OrchestratorContext } from './context';
import type { DecisionGates } from './gates';
import type { RosterService } from './roster/roster-service';
import type { SeatPlans } from './seat-plans';
import type { SessionPool } from './sessions/session-pool';
import { forkOrigin } from './turns/checkpoint-history';
import type { TurnCheckpoints } from './turns/checkpoints';
import type { WorktreeFlow } from './worktree-flow';

type CreatedTask = TaskSnapshot & Pick<Awaited<ReturnType<RosterService['createTask']>>, 'inheritedSeatIds'>;

export interface CheckpointCommandDeps {
  readonly checkpoints: TurnCheckpoints;
  readonly sessions: SessionPool;
  readonly wtFlow: WorktreeFlow;
  readonly checks: BackgroundChecks;
  readonly rosterService: RosterService;
  readonly seatPlans: SeatPlans;
  readonly gates: DecisionGates;
  /** Tasks in a task-wide rollback; the coordinator rejects other mutations while one is listed. */
  readonly rewinding: Set<TaskId>;
  assertNotRewinding(taskId: TaskId): void;
  cancelPendingLaunches(taskId: TaskId, stateFor: () => 'unknown_outcome'): void;
  createTask(
    params: CommandParams<'task/create'>,
    fork: Parameters<RosterService['createTask']>[1],
    eventSeq?: () => number,
  ): Promise<CreatedTask>;
}

/**
 * Checkpoint rollback and fork commands. A seat rollback runs under that seat's session lock; a task rollback stops every
 * seat, background check and worktree operation of the task first and holds the task in `rewinding` until it settles.
 */
export class CheckpointCommands {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: CheckpointCommandDeps,
  ) {}

  rollbackTurn(params: CommandParams<'checkpoint/rollback'>) {
    this.deps.assertNotRewinding(params.taskId);
    const seat = this.deps.checkpoints.rollbackSeat(params);
    if (this.deps.checkpoints.isTaskCheckpoint(params)) return this.rollbackTask(params);
    return this.deps.wtFlow.track(seat.taskId, () =>
      this.deps.sessions.withCheckpointRollback(seat, async () => {
        await this.deps.wtFlow.environments.stop(seat.taskId, seat.id);
        return this.deps.checkpoints.rollback(params, seat, () => this.deps.sessions.dropSeatSession(seat));
      }),
    );
  }

  private async rollbackTask(params: CommandParams<'checkpoint/rollback'>) {
    const { taskId } = params;
    // Must run before the first await: `rollbackTurn`'s `assertNotRewinding` and this add form one synchronous check-and-set.
    this.deps.rewinding.add(taskId);
    try {
      const result = await this.deps.checkpoints.rollbackTask(
        params,
        async () => {
          const seats = this.ctx.store.tasks.listSeats(taskId);
          this.deps.cancelPendingLaunches(taskId, () => 'unknown_outcome');
          await Promise.all([
            ...seats.map((seat) => this.deps.sessions.stopForTaskRollback(seat)),
            this.deps.wtFlow.settled(taskId),
            this.deps.wtFlow.environments.stop(taskId),
            this.deps.checks.cancel(taskId),
          ]);
          // Second pass: tracked operations already in flight (MCP tool calls, staffing, model switches) may hire seats,
          // open sessions or start checks while `settled` drains them, after the first stop and the `cancel` snapshot.
          // Once they have settled nothing new can start (new mutations and mailbox launches see `rewinding`).
          await Promise.all([
            ...this.ctx.store.tasks.listSeats(taskId).map((seat) => this.deps.sessions.stopForTaskRollback(seat)),
            this.deps.checks.cancel(taskId),
            this.deps.wtFlow.environments.stop(taskId),
          ]);
        },
        (seat) =>
          this.deps.rosterService.dismissSeat(taskId, seat.id, true, {
            cascadeWorkspaceRoster: false,
            preserveWorkspaceRoster: false,
          }),
        async () => {
          const origin = forkOrigin(this.ctx.store, taskId);
          if (!origin || origin.isolatedWorktree === false || this.ctx.store.runtime.worktree(taskId, null)) return;
          const worktree = await this.ctx.worktrees.ensureIntegration(taskId);
          if (!worktree) throw new KernelError('conflict', '分叉任务的独立工作树已不可用');
          markEnvironmentPending(this.ctx.store, worktree);
          this.ctx.emit('worktree/updated', { worktree });
        },
        (seatIds) => this.deps.seatPlans.clearTask(taskId, seatIds),
      );
      for (const seat of this.ctx.store.tasks.listSeats(taskId)) this.deps.gates.resolveQuotaGatesOfSeat(taskId, seat.id, 'superseded');
      return result;
    } finally {
      this.deps.rewinding.delete(taskId);
      this.ctx.drainQueue();
    }
  }

  /**
   * Deliberately not guarded by `assertNotRewinding`: a fork only reads state a rollback never changes and writes only
   * the new task. It reads the source turn's board event and checkpoint marker (append-only board), the create-only
   * `refs/swarm/…` checkpoint refs and the commits they name (rollback adds recovery refs, never moves or deletes these),
   * and the source task's title, lead model/permission, project dir and repo root (rollback dismisses only later
   * members). The new integration worktree gets its own branch from those commits under the repo mutex that rollback's
   * restores also hold, so it never observes a half-restored source worktree.
   */
  async forkTurn(params: CommandParams<'checkpoint/fork'>, eventSeq?: () => number) {
    const { checkpoint, origin, source, projectDir, repo } = await this.deps.checkpoints.forkSource(params);
    const task = this.ctx.store.tasks.getTask(source.taskId)!;
    const lead = this.ctx.store.tasks.getSeat(task.id, task.leadSeatId)!;
    return this.deps.createTask(
      {
        title: `${task.title} · 分叉 #${source.seq}`,
        projectDir,
        lead: lead.model,
        permission: lead.permission,
      },
      { checkpoint, origin, repo },
      eventSeq,
    );
  }
}
