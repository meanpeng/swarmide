import type {
  AbsPath, BackendModelList, BoardSeq, ClearIdleRosterResult, CreatedTaskSnapshot, MentionCandidate,
  ModelRef, PermissionProfile, RosterChangeAppliedItem, RosterChangeDecisionResult, RosterChangePlanItem,
  Seat, SeatId, StaffingRow, TalentCandidate, Task, TaskId, TaskSummary,
} from '@swarmide/shared';
import type { GitCheckpoint } from '../worktree/checkpoints';
import type { CheckpointForkOrigin } from './checkpoints';
import type { OrchestratorContext } from './context';
import { RosterChangeService } from './roster-change-plan';
import { RosterState, type RosterServiceDeps } from './roster-shared';
import { SeatOps } from './seat-ops';
import { StaffingService } from './staffing';
import { TaskLifecycle, taskParticipantIds } from './task-lifecycle';
import { WorkspaceRosterSync } from './workspace-roster-sync';

export { taskParticipantIds, type RosterServiceDeps };

export class RosterService {
  private readonly state = new RosterState();
  private readonly workspaceSync: WorkspaceRosterSync;
  private readonly seatOps: SeatOps;
  private readonly tasks: TaskLifecycle;
  private readonly staffing: StaffingService;
  private readonly changes: RosterChangeService;

  constructor(private readonly ctx: OrchestratorContext, private readonly deps: RosterServiceDeps) {
    this.workspaceSync = new WorkspaceRosterSync(this.ctx, this.deps, this.state, {
      idleRosterSeatReason: (task, seat) => this.seatOps.idleRosterSeatReason(task, seat),
      seatBusyReason: (seat) => this.seatOps.seatBusyReason(seat),
      markDismissed: (taskId, seatId, statusReason, suppressRosterRefill) =>
        this.seatOps.markDismissed(taskId, seatId, statusReason, suppressRosterRefill),
    });
    this.seatOps = new SeatOps(this.ctx, this.deps, this.state, this.workspaceSync);
    this.tasks = new TaskLifecycle(this.ctx, this.deps, this.workspaceSync, (taskId) => this.seatOps.retryPendingWorktreeCleanups(taskId));
    this.staffing = new StaffingService(this.ctx, this.deps, this.state, this.workspaceSync);
    this.changes = new RosterChangeService(this.ctx, this.deps, this.state, this.workspaceSync, this.seatOps);
  }

  isRetiring(seatId: SeatId): boolean { return this.state.isRetiring(seatId); }

  listTasks(opts: { query?: string; includeArchived?: boolean } = {}): TaskSummary[] {
    return this.tasks.listTasks(opts);
  }

  createTask(
    params: { title?: string; projectDir: AbsPath | null; lead: ModelRef; permission: PermissionProfile },
    fork?: { checkpoint: GitCheckpoint | null; origin: CheckpointForkOrigin; repo: string | null },
  ): Promise<CreatedTaskSnapshot> {
    return this.tasks.createTask(params, fork);
  }

  renameTask(taskId: TaskId, title: string): Task {
    return this.tasks.renameTask(taskId, title);
  }

  archiveTask(taskId: TaskId): Promise<Task> {
    return this.tasks.archiveTask(taskId);
  }

  mentionCandidates(taskId: TaskId): MentionCandidate[] {
    return this.tasks.mentionCandidates(taskId);
  }

  workspaceMentionCandidates(projectDir: AbsPath): MentionCandidate[] {
    return this.tasks.workspaceMentionCandidates(projectDir);
  }

  proposeStaffing(
    taskId: TaskId,
    callerSeatId: SeatId,
    rationale: string | undefined,
    rows: StaffingRow[],
    availableModels?: readonly BackendModelList[],
  ): { proposalSeq: BoardSeq; proposedSeats: Seat[] } {
    return this.staffing.proposeStaffing(taskId, callerSeatId, rationale, rows, availableModels);
  }

  decideStaffing(
    params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] },
    actor: 'user' | 'lead' = 'user',
  ): Promise<{ seats: Seat[] }> {
    return this.staffing.decideStaffing(params, actor);
  }

  requestStaff(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq } {
    return this.staffing.requestStaff(taskId, fromSeat, args);
  }

  idleRosterSeatIds(task: Task): SeatId[] {
    return this.seatOps.idleRosterSeatIds(task);
  }

  clearIdleRoster(taskId: TaskId, seatIds: SeatId[]): Promise<ClearIdleRosterResult> {
    return this.seatOps.clearIdleRoster(taskId, seatIds);
  }

  dismissSeat(
    taskId: TaskId,
    seatId: SeatId,
    discardUnmergedWork: boolean,
    opts?: { cascadeWorkspaceRoster?: boolean; preserveWorkspaceRoster?: boolean; requireIdleRoster?: boolean },
  ): Promise<Seat> {
    return this.seatOps.dismissSeat(taskId, seatId, discardUnmergedWork, opts);
  }

  mcpDismiss(taskId: TaskId, args: Record<string, unknown>): Promise<Seat> {
    return this.seatOps.mcpDismiss(taskId, args);
  }

  renameSeat(taskId: TaskId, seatId: SeatId, rawHandle: string): Promise<{ seat: Seat; migratedExperiences: number; renamedSeatIds: SeatId[] }> {
    return this.seatOps.renameSeat(taskId, seatId, rawHandle);
  }

  mcpRenameSeat(taskId: TaskId, args: Record<string, unknown>) {
    return this.seatOps.mcpRenameSeat(taskId, args);
  }

  outstandingWorkReason(taskId: TaskId, seatId: SeatId): string | null {
    return this.seatOps.outstandingWorkReason(taskId, seatId);
  }

  governanceBusyReason(taskId: TaskId, seatId: SeatId): string | null {
    return this.seatOps.governanceBusyReason(taskId, seatId);
  }

  retrySeat(taskId: TaskId, seatId: SeatId): Promise<{ seat: Seat; requeued: BoardSeq[] }> {
    return this.seatOps.retrySeat(taskId, seatId);
  }

  reconcileOnStartup(): Promise<void> {
    return this.seatOps.reconcileOnStartup();
  }

  listTalent(): TalentCandidate[] {
    return this.seatOps.listTalent();
  }

  proposeRosterChange(
    taskId: TaskId,
    callerSeatId: SeatId,
    args: Record<string, unknown>,
    availableModels?: readonly BackendModelList[],
  ): Promise<{ gateSeq: BoardSeq; status: 'pending'; seatIds: SeatId[]; items: RosterChangePlanItem[] }> {
    return this.changes.proposeRosterChange(taskId, callerSeatId, args, availableModels);
  }

  applyRosterChangeImmediate(
    taskId: TaskId,
    callerSeatId: SeatId,
    args: Record<string, unknown>,
    availableModels?: readonly BackendModelList[],
  ): Promise<{ status: 'approved'; mode: 'auto_applied'; auditSeq: BoardSeq; applied: RosterChangeAppliedItem[] }> {
    return this.changes.applyRosterChangeImmediate(taskId, callerSeatId, args, availableModels);
  }

  decideRosterChange(
    params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' },
    actor: 'user' | 'lead' = 'user',
  ): Promise<RosterChangeDecisionResult> {
    return this.changes.decideRosterChange(params, actor);
  }
}
