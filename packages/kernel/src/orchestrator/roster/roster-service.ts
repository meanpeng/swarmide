import type {
  AbsPath,
  BackendModelList,
  BoardSeq,
  ClearIdleRosterResult,
  MentionCandidate,
  ModelRef,
  PermissionProfile,
  Seat,
  SeatId,
  StaffingRow,
  Task,
  TaskId,
} from '@swarmide/shared';
import type { GitCheckpoint } from '../../worktree/checkpoints';
import type { GitInitOptions } from '../../worktree/git-init';
import type { CheckpointForkOrigin } from '../turns/checkpoint-history';
import type { OrchestratorContext } from '../context';
import type { RosterState, RosterServiceDeps } from './roster-shared';
import type { McpArgs } from '../../mcp/schemas';
import { applyEnableGit, GitInitDirGuard, previewEnableGit } from './git-recovery';
import { SeatOps, type RetrySeatOptions } from './seat-ops';
import { StaffingService } from './staffing';
import { TaskLifecycle } from './task-lifecycle';
import { WorkspaceRosterSync } from './workspace-roster-sync';

export type { RosterServiceDeps };

export class RosterService {
  private readonly workspaceSync: WorkspaceRosterSync;
  private readonly seatOps: SeatOps;
  private readonly tasks: TaskLifecycle;
  private readonly staffing: StaffingService;
  private readonly gitInitGuard = new GitInitDirGuard();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: RosterServiceDeps,
    private readonly state: RosterState,
  ) {
    this.workspaceSync = new WorkspaceRosterSync(this.ctx, this.deps, this.state, {
      idleRosterSeatReason: (task, seat) => this.seatOps.idleRosterSeatReason(task, seat),
      seatBusyReason: (seat) => this.seatOps.seatBusyReason(seat),
      markDismissed: (taskId, seatId, statusReason, suppressRosterRefill) =>
        this.seatOps.markDismissed(taskId, seatId, statusReason, suppressRosterRefill),
    });
    this.seatOps = new SeatOps(this.ctx, this.deps, this.state, this.workspaceSync);
    this.tasks = new TaskLifecycle(this.ctx, this.deps, this.workspaceSync, (taskId) => this.seatOps.retryPendingWorktreeCleanups(taskId));
    this.staffing = new StaffingService(this.ctx, this.deps, this.state, this.workspaceSync);
  }

  createTask(
    params: { title?: string; projectDir: AbsPath | null; lead: ModelRef; permission: PermissionProfile; isolatedWorktree?: boolean },
    fork?: { checkpoint: GitCheckpoint | null; origin: CheckpointForkOrigin; repo: string | null },
  ) {
    return this.tasks.createTask(params, fork);
  }

  renameTask(taskId: TaskId, title: string): Task {
    return this.tasks.renameTask(taskId, title);
  }

  unarchiveTask(taskId: TaskId) {
    return this.tasks.unarchiveTask(taskId);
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
    leadOwned = false,
  ): { proposalSeq: BoardSeq; proposedSeats: Seat[]; autoApply: boolean } {
    return this.staffing.proposeStaffing(taskId, callerSeatId, rationale, rows, availableModels, leadOwned);
  }

  decideStaffing(
    params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] },
    actor: 'user' | 'lead' = 'user',
  ): Promise<{ seats: Seat[] }> {
    return this.staffing.decideStaffing(params, actor);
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

  mcpDismiss(taskId: TaskId, args: McpArgs<'dismiss'>): Promise<Seat> {
    return this.seatOps.mcpDismiss(taskId, args);
  }

  renameSeat(taskId: TaskId, seatId: SeatId, rawHandle: string): Promise<{ seat: Seat; renamedSeatIds: SeatId[] }> {
    return this.seatOps.renameSeat(taskId, seatId, rawHandle);
  }

  outstandingWorkReason(taskId: TaskId, seatId: SeatId): string | null {
    return this.seatOps.outstandingWorkReason(taskId, seatId);
  }

  governanceBusyReason(taskId: TaskId, seatId: SeatId): string | null {
    return this.seatOps.governanceBusyReason(taskId, seatId);
  }

  retrySeat(taskId: TaskId, seatId: SeatId, opts?: RetrySeatOptions): Promise<{ seat: Seat; requeued: BoardSeq[] }> {
    return this.seatOps.retrySeat(taskId, seatId, opts);
  }

  reconcileOnStartup(): Promise<void> {
    return this.seatOps.reconcileOnStartup();
  }

  isGitInitBusy(projectDir: AbsPath): boolean {
    return this.gitInitGuard.isBusy(projectDir);
  }

  trackTaskCreate<T>(projectDir: AbsPath | null, fn: () => Promise<T>): Promise<T> {
    return this.gitInitGuard.trackCreate(projectDir, fn);
  }

  previewGitInit(projectDir: AbsPath, opts?: GitInitOptions) {
    return previewEnableGit(this.ctx, this.deps, this.gitInitGuard, projectDir, opts);
  }

  applyGitInit(params: { projectDir: AbsPath; previewToken: string; includeLargeFiles?: string[] }, opts?: GitInitOptions) {
    return applyEnableGit(this.ctx, this.deps, this.gitInitGuard, params, opts);
  }
}
