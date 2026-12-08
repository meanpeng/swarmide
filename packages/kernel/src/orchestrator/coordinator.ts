import os from 'node:os';
import path from 'node:path';
import {
  type AbsPath, type AnswerAskUserParams, type BackendKind, type BoardSeq, type CommandParams, type DraftAttachment, type DraftMention,
  type EventName, type ExperienceCleanupParams, type ExperienceCreateParams, type ExperienceExportParams, type ExperienceId,
  type ExperienceListParams, type ExperienceStatus, type ExperienceUpdatePatch, type ModelRef,
  type PermissionProfile, type PermissionSettingsPatch, type QueuedMessageId, type ReviewEscalationDecision,
  type Seat, type SeatId, type StaffingRow, type TaskId, type TaskSnapshot, type ComposerDraft,
} from '@swarmide/shared';
import type { KernelEvents } from '../util/kernel-events';
import type { KernelAdapter } from '../adapters/types';
import { Store } from '../db/store';
import { KernelError } from '../errors';
import { buildAssignmentViews } from './assignments/assignment-views';
import { buildAttention } from './attention';
import { turnStepsOf } from './turns/turn-summaries';
import { ExperienceService } from '../experience/service';
import { dispatchRegisteredMcpTool, type McpDispatchServices } from '../mcp/registry';
import type { McpCallerContext, SwarmMcpServer } from '../mcp/server';
import { resolveSeatToolProfile, type SeatToolProfile } from '../mcp/tools';
import { TerminalManager, type PtySpawner } from '../terminal/manager';
import { Emitter } from '../util/emitter';
import { toolTurnScope } from '../util/turn-scope';
import type { WorktreeManager } from '../worktree/manager';
import { ApprovalDesk } from './approvals';
import { AssignmentFlow } from './assignments/assignment-flow';
import { BackgroundChecks } from './checks/background-checks';
import { AutoApprovalLedger } from './auto-approval-ledger';
import { forkOrigin, TurnCheckpoints } from './turns/checkpoints';
import { emitSeat, isLeadFullAccess, requireTask, type OrchestratorContext, resolveActiveSeat } from './context';
import type { AiCommandReviewer } from './decision-reviewer';
import { DeliveryReader } from './assignments/deliveries';
import { DecisionGates } from './gates';
import { IntegrationChecks } from './checks/integration-checks';
import { MailboxScheduler } from './mailbox/mailbox-scheduler';
import { reconcileMergeIntentsOnStartup, resolveMergeReconcileIntent } from './merge-intent';
import { computeSeatSessionHints, ProjectionPublisher } from './projection-publisher';
import { ReviewChecks } from './checks/review-checks';
import { RosterService } from './roster/roster-service';
import { RosterState } from './roster/roster-shared';
import { SteerRequests } from './mailbox/steer-requests';
import { SeatPlans } from './seat-plans';
import { SessionPool } from './sessions/session-pool';
import { TurnStream } from './turns/turn-stream';
import { WorktreeFlow } from './worktree-flow';

export interface OrchestratorOptions {
  dataDir?: AbsPath;
  experienceMirrorEnabled?: boolean;
  maxGlobalConcurrent?: number;
  maxPerBackendConcurrent?: number;
  pingpongLimit?: number;
  maxReviewRounds?: number;
  maxCrashRestarts?: number;
  now?: () => number;
  aiReviewer?: AiCommandReviewer;
  terminalSpawner?: PtySpawner;
}

/** How many recent turn summaries the task snapshot carries; older pages use `turn/summaries`. */
const RECENT_TURN_SUMMARIES = 100;

export class Coordinator {
  private readonly eventBus = new Emitter<{ event: EventName; payload: KernelEvents[EventName] }>();
  private closed = false;
  private readonly ctx: OrchestratorContext;
  private readonly steer = new SteerRequests();
  private readonly checks = new BackgroundChecks();
  private readonly turns: TurnStream;
  private readonly wtFlow: WorktreeFlow;
  private readonly projections: ProjectionPublisher;
  private readonly rewinding = new Set<TaskId>();
  readonly checkpoints: TurnCheckpoints;
  readonly gates: DecisionGates;
  readonly approvals: ApprovalDesk;
  readonly deliveries: DeliveryReader;
  readonly sessions: SessionPool;
  readonly rosterService: RosterService;
  readonly assignments: AssignmentFlow;
  readonly reviewChecks: ReviewChecks;
  readonly integrationChecks: IntegrationChecks;
  readonly mailbox: MailboxScheduler;
  readonly experience: ExperienceService;
  readonly seatPlans: SeatPlans;
  readonly terminals: TerminalManager;

  constructor(
    readonly store: Store,
    readonly adapters: Record<BackendKind, KernelAdapter>,
    readonly worktrees: WorktreeManager,
    mcpServer: SwarmMcpServer | null = null,
    opts: OrchestratorOptions = {},
  ) {
    const now = opts.now ?? Date.now;
    const ledger = new AutoApprovalLedger();
    const rosterState = new RosterState();
    this.ctx = {
      store, adapters, worktrees, maxReviewRounds: opts.maxReviewRounds ?? 2,
      now: () => now(), emit: (event, payload) => this.emitDomainEvent(event, payload),
      drainQueue: () => this.mailbox.drainQueue(), isClosed: () => this.closed,
      resolveTargetSeat: (tid, h) => resolveActiveSeat(store, tid, h),
    };

    this.terminals = new TerminalManager((event, payload) => this.emitDomainEvent(event, payload), opts.terminalSpawner);
    this.turns = new TurnStream(this.ctx);
    this.seatPlans = new SeatPlans(this.ctx);
    this.checkpoints = new TurnCheckpoints(this.ctx);
    this.experience = new ExperienceService({
      store, dataDir: opts.dataDir ?? path.join(os.homedir(), 'Library/Application Support/SwarmIDE'),
      mirrorEnabled: opts.experienceMirrorEnabled ?? Boolean(opts.dataDir || !Store.isInMemory(store)),
      now: () => now(), emit: (event, payload) => this.emitDomainEvent(event, payload),
      getActiveTurnKey: (sid) => this.turns.get(sid)?.kernelTurnId ?? null,
    });
    this.gates = new DecisionGates(this.ctx, this.turns, (tid, sid) => this.retrySeat(tid, sid), async (tid) => {
      // 先收口尚在启动（还没有 sessionId）的回合，避免用户已暂停任务后台仍启动模型；投递回到 pending，恢复后重投。
      this.cancelPendingLaunches(tid, (t) => (t.launchState === 'sending' ? 'unknown_outcome' : 'pending'), true);
      for (const sessionId of this.turns.activeSessionIdsOfTask(tid)) await this.sessions.interruptHandle(sessionId).catch(() => false);
    });
    this.deliveries = new DeliveryReader(store);
    this.wtFlow = new WorktreeFlow(this.ctx, (tid) => this.turns.activeSessionIdsOfTask(tid));
    this.approvals = new ApprovalDesk(
      this.ctx,
      { getHandle: (id) => this.sessions.getHandle(id), hasActiveTurn: (sid) => this.turns.has(sid) },
      ledger, undefined, opts.aiReviewer,
    );
    this.sessions = new SessionPool(this.ctx, {
      turns: this.turns, checkpoints: this.checkpoints, approvals: this.approvals, gates: this.gates, wtFlow: this.wtFlow, ledger,
      experience: this.experience, seatPlans: this.seatPlans, maxCrashRestarts: opts.maxCrashRestarts ?? 3,
      steer: this.steer,
      checkStall: (tid) => this.mailbox.checkStall(tid),
    }, mcpServer);
    this.reviewChecks = new ReviewChecks(this.ctx, this.checks);
    this.integrationChecks = new IntegrationChecks(this.ctx, this.checks);
    this.assignments = new AssignmentFlow(this.ctx, {
      turns: this.turns, deliveries: this.deliveries, gates: this.gates, wtFlow: this.wtFlow,
      integrationChecks: this.integrationChecks, experience: this.experience,
      checks: this.checks,
      sessions: this.sessions,
    });
    this.rosterService = new RosterService(this.ctx, {
      turns: this.turns, gates: this.gates, wtFlow: this.wtFlow, sessions: this.sessions,
      assignments: this.assignments, checks: this.checks, steer: this.steer,
      terminals: this.terminals, experience: this.experience,
    }, rosterState);
    this.mailbox = new MailboxScheduler(this.ctx, {
      turns: this.turns, sessions: this.sessions,
      retiring: rosterState.retiring, rewinding: this.rewinding, steer: this.steer,
      checks: this.checks,
    }, { maxGlobalConcurrent: opts.maxGlobalConcurrent, maxPerBackendConcurrent: opts.maxPerBackendConcurrent, pingpongLimit: opts.pingpongLimit });
    this.projections = new ProjectionPublisher({
      store,
      rosterService: this.rosterService,
      isClosed: () => this.closed,
      emitProjection: (event, payload) => {
        if (!this.closed) this.eventBus.emit({ event, payload });
      },
    });
  }

  private emitDomainEvent<E extends EventName>(event: E, payload: KernelEvents[E]): void {
    this.eventBus.emit({ event, payload });
    this.projections.onDomainEvent(event, payload);
    this.seatPlans.onDomainEvent(event, payload);
  }

  attachMcpServer(server: SwarmMcpServer): void { this.sessions.attachMcpServer(server); }
  seatToolProfile(ctx: McpCallerContext): SeatToolProfile {
    if (ctx.role === 'lead') return { role: 'lead' };
    const seat = this.store.tasks.getSeat(ctx.taskId, ctx.seatId);
    return seat ? resolveSeatToolProfile(seat, this.store.workflow.assignmentsOf(ctx.taskId)) : { role: ctx.role };
  }
  onEvent(listener: <E extends EventName>(event: E, payload: KernelEvents[E]) => void): () => void {
    return this.eventBus.on(({ event, payload }) => listener(event, payload as never));
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    this.seatPlans.close();
    this.projections.close();
    await this.terminals.shutdown();
    this.gates.shutdown();
    await Promise.all([this.sessions.shutdown(), this.checks.cancel()]);
  }
  async reconcileOnStartup(): Promise<void> {
    this.sessions.reconcileDeadSessions(this.ctx.now());
    await reconcileMergeIntentsOnStartup(this.ctx, (tid) => this.wtFlow.cleanupTask(tid, (seat) => this.sessions.dropSeatSession(seat)));
    await this.rosterService.reconcileOnStartup();
    await this.experience.reconcilePendingMirrors();
    for (const task of this.store.tasks.listTasks(false)) {
      if (task.status !== 'active' && task.status !== 'paused') continue;
      if (isLeadFullAccess(this.store, task.id)) this.gates.syncDecisionOwnership(task.id);
      this.gates.restoreAskTimeouts(task.id);
    }
  }
  ensureSessionHandle(seat: Seat) { return this.sessions.ensureHandle(seat); }

  private assertNotRewinding(taskId: TaskId): void {
    if (this.rewinding.has(taskId)) throw new KernelError('conflict', '任务正在回退，请稍后重试');
  }

  async trackTaskMutation<T>(taskId: TaskId, apply: () => Promise<T>): Promise<T> {
    this.assertNotRewinding(taskId);
    return this.wtFlow.trackOperation(taskId, apply);
  }

  private cancelPendingLaunches(taskId: TaskId, stateFor: (turn: { launchState: 'preparing' | 'sending' | 'sent' }) => 'pending' | 'unknown_outcome', holdCancelled = false): void {
    for (const seat of this.store.tasks.listSeats(taskId)) this.steer.cancel(seat.id);
    for (const turn of this.turns.cancelPendingStartupTurns(taskId)) {
      this.steer.clear(turn.seatId);
      if (holdCancelled) this.sessions.holdCancelledLaunch(turn);
      this.store.board.setDeliveryState(taskId, turn.seatId, turn.deliveredSeqs, stateFor(turn), this.ctx.now());
      this.store.tasks.updateSeat(taskId, turn.seatId, { runtime: 'idle' });
      emitSeat(this.ctx, taskId, turn.seatId);
    }
  }

  listTasks(opts: { query?: string; includeArchived?: boolean } = {}) { return this.rosterService.listTasks(opts); }
  async createTask(
    params: CommandParams<'task/create'>, fork?: Parameters<RosterService['createTask']>[1], eventSeq?: () => number,
  ) {
    const { taskId, inheritedSeatIds } = await this.rosterService.createTask(params, fork);
    return { ...this.getTaskSnapshot(taskId), inheritedSeatIds, asOfEventSeq: eventSeq?.() ?? 0 };
  }
  renameTask(taskId: TaskId, title: string) { return this.rosterService.renameTask(taskId, title); }
  archiveTask(taskId: TaskId) { this.assertNotRewinding(taskId); return this.rosterService.archiveTask(taskId); }

  getTaskSnapshot(taskId: TaskId): TaskSnapshot {
    const task = requireTask(this.store, taskId);
    const seats = this.store.tasks.listSeats(taskId);
    const sessions = this.store.runtime.sessionsOfTask(taskId);
    const assignments = buildAssignmentViews(this.store, taskId);
    const attention = buildAttention(this.store, taskId);
    const seatPlans = this.seatPlans.forTask(taskId);
    const idleRosterSeatIds = this.rosterService.idleRosterSeatIds(task);
    const seatSessionHints = computeSeatSessionHints(seats, sessions, this.store.board.contextResetEvents(taskId));
    this.projections.seedTaskSnapshot(taskId, {
      assignments,
      attention,
      idleSeatIds: idleRosterSeatIds,
    });
    return {
      task, seats, sessions, asOfEventSeq: 0,
      worktrees: this.store.runtime.worktrees(taskId),
      headSeq: this.store.board.headSeq(taskId), activeTurns: this.turns.snapshots(taskId), queue: this.store.board.listQueued(taskId),
      seatSessionHints,
      seatPlans,
      idleRosterSeatIds,
      turnSummaries: this.store.turnSummaries.recent(taskId, RECENT_TURN_SUMMARIES),
      assignments,
      attention,
    };
  }

  boardPage(taskId: TaskId, beforeSeq: BoardSeq | undefined, limit: number) {
    requireTask(this.store, taskId);
    return this.store.board.page(taskId, beforeSeq, Math.min(Math.max(limit, 1), 200));
  }

  turnSteps(taskId: TaskId, kernelTurnId: string) {
    requireTask(this.store, taskId);
    return { steps: turnStepsOf(this.store, taskId, kernelTurnId) };
  }

  turnSummaries(p: CommandParams<'turn/summaries'>) {
    requireTask(this.store, p.taskId);
    if (p.kernelTurnIds) return this.store.turnSummaries.byIds(p.taskId, p.kernelTurnIds);
    if (p.fromSeq !== undefined && p.toSeq !== undefined) return this.store.turnSummaries.bySeqRange(p.taskId, p.fromSeq, p.toSeq);
    throw new KernelError('bad_request', 'turn/summaries 需要 kernelTurnIds，或同时提供 fromSeq 与 toSeq');
  }

  getTurnCheckpoint(params: CommandParams<'checkpoint/get'>) { return this.checkpoints.get(params); }

  rollbackTurn(params: CommandParams<'checkpoint/rollback'>) {
    this.assertNotRewinding(params.taskId);
    const seat = this.checkpoints.rollbackSeat(params);
    if (this.checkpoints.isTaskCheckpoint(params)) return this.rollbackTask(params);
    return this.wtFlow.track(seat.taskId, () => this.sessions.withCheckpointRollback(seat, () =>
      this.checkpoints.rollback(params, seat, () => this.sessions.dropSeatSession(seat))));
  }

  private async rollbackTask(params: CommandParams<'checkpoint/rollback'>) {
    const { taskId } = params;
    this.rewinding.add(taskId);
    try {
      const result = await this.checkpoints.rollbackTask(params, async () => {
        const seats = this.store.tasks.listSeats(taskId);
        this.cancelPendingLaunches(taskId, () => 'unknown_outcome');
        await Promise.all([
          ...seats.map((seat) => this.sessions.stopForTaskRollback(seat)),
          this.wtFlow.settled(taskId),
          this.checks.cancel(taskId),
        ]);
        await Promise.all([
          ...this.store.tasks.listSeats(taskId).map((seat) => this.sessions.stopForTaskRollback(seat)),
          this.checks.cancel(taskId),
        ]);
      }, (seat) => this.rosterService.dismissSeat(taskId, seat.id, true, {
        cascadeWorkspaceRoster: false,
        preserveWorkspaceRoster: this.store.board.wasSeatPromoted(taskId, seat.id),
      }), async () => {
        const origin = forkOrigin(this.store, taskId);
        if (!origin || origin.isolatedWorktree === false || this.store.runtime.worktree(taskId, null)) return;
        const worktree = await this.worktrees.ensureIntegration(taskId);
        if (!worktree) throw new KernelError('conflict', '分叉任务的独立工作树已不可用');
        this.ctx.emit('worktree/updated', { worktree });
      }, (seatIds) => this.seatPlans.clearTask(taskId, seatIds));
      for (const seat of this.store.tasks.listSeats(taskId)) this.gates.resolveQuotaGatesOfSeat(taskId, seat.id, 'superseded');
      return result;
    } finally {
      this.rewinding.delete(taskId);
      this.ctx.drainQueue();
    }
  }

  async forkTurn(params: CommandParams<'checkpoint/fork'>, eventSeq?: () => number) {
    const { checkpoint, origin, source, projectDir, repo } = await this.checkpoints.forkSource(params);
    const task = this.store.tasks.getTask(source.taskId)!;
    const lead = this.store.tasks.getSeat(task.id, task.leadSeatId)!;
    return this.createTask({
      title: `${task.title} · 分叉 #${source.seq}`, projectDir, lead: lead.model, permission: lead.permission,
    }, { checkpoint, origin, repo }, eventSeq);
  }

  // ---- Cross-domain tracked mutations & task guards ----
  sendMessage(params: ComposerDraft & { clientMessageId: string }) { this.assertNotRewinding(params.taskId); return this.mailbox.sendMessage(params); }
  updateQueued(params: { taskId: TaskId; queueId: QueuedMessageId; text: string; mentions: DraftMention[]; attachments?: DraftAttachment[] }) { this.assertNotRewinding(params.taskId); return this.mailbox.updateQueued(params); }
  removeQueued(taskId: TaskId, queueId: QueuedMessageId) { this.assertNotRewinding(taskId); return this.mailbox.removeQueued(taskId, queueId); }
  sendQueuedNow(taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt') { return this.trackTaskMutation(taskId, () => this.mailbox.sendQueuedNow(taskId, queueId, strategy)); }
  drainQueue() { this.mailbox.drainQueue(); }

  proposeStaffing(taskId: TaskId, callerSeatId: SeatId, rationale: string | undefined, rows: StaffingRow[]) { this.assertNotRewinding(taskId); return this.rosterService.proposeStaffing(taskId, callerSeatId, rationale, rows); }
  decideStaffing(params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] }) { return this.trackTaskMutation(params.taskId, () => this.rosterService.decideStaffing(params)); }
  decideRosterChange(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' }) { return this.trackTaskMutation(params.taskId, () => this.rosterService.decideRosterChange(params)); }
  dismissSeat(taskId: TaskId, seatId: SeatId, discardUnmergedWork: boolean, options?: { cascadeWorkspaceRoster?: boolean }) {
    return this.trackTaskMutation(taskId, () => this.rosterService.dismissSeat(taskId, seatId, discardUnmergedWork, {
      ...options, preserveWorkspaceRoster: options?.cascadeWorkspaceRoster === false,
    }));
  }
  renameSeat(taskId: TaskId, seatId: SeatId, handle: string) { return this.trackTaskMutation(taskId, () => this.rosterService.renameSeat(taskId, seatId, handle)); }
  retrySeat(taskId: TaskId, seatId: SeatId) { return this.trackTaskMutation(taskId, () => this.rosterService.retrySeat(taskId, seatId)); }
  setSeatModel(taskId: TaskId, seatId: SeatId, model: ModelRef) {
    return this.trackTaskMutation(taskId, async () => this.retryAfterModelChange(await this.sessions.setSeatModel(taskId, seatId, model)));
  }
  private async retryAfterModelChange(seat: Seat): Promise<Seat> {
    return seat.lifecycle === 'failed_provisioning' ? (await this.retrySeat(seat.taskId, seat.id)).seat : seat;
  }
  async setSeatPermission(taskId: TaskId, seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean) {
    const wasLeadFullAccess = isLeadFullAccess(this.store, taskId);
    return this.trackTaskMutation(taskId, async () => {
      const seat = await this.sessions.setSeatPermission(taskId, seatId, permission, confirmFullAccess);
      if (wasLeadFullAccess !== isLeadFullAccess(this.store, taskId)) this.gates.syncDecisionOwnership(taskId, true);
      return seat;
    });
  }
  setPermissionSettings(patch: PermissionSettingsPatch) { return this.sessions.setPermissionSettings(patch); }
  getConcurrencySettings() { return this.mailbox.getConcurrencySettings(); }
  compactSession(taskId: TaskId, seatId: SeatId) { return this.trackTaskMutation(taskId, () => this.sessions.compactSession(taskId, seatId)); }
  resetSeatSession(taskId: TaskId, seatId: SeatId) { return this.trackTaskMutation(taskId, () => this.sessions.resetSeatSession(taskId, seatId)); }
  listTaskAllowlist(taskId: TaskId) { return this.approvals.listTaskAllowlist(taskId); }

  decideQuotaBlocked(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' }) { this.assertNotRewinding(params.taskId); return this.gates.decideQuotaBlocked(params); }
  answerAskUser(params: AnswerAskUserParams) { this.assertNotRewinding(params.taskId); return this.gates.answerAskUser(params); }
  pauseAskUserTimeout(params: { taskId: TaskId; gateSeq: BoardSeq }) { return this.gates.pauseAskUserTimeout(params); }
  cancelAskUser(params: { taskId: TaskId; gateSeq: BoardSeq }) { this.assertNotRewinding(params.taskId); return this.trackTaskMutation(params.taskId, () => this.gates.cancelAskUser(params)); }
  decideReviewEscalation(params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision }) { return this.trackTaskMutation(params.taskId, () => this.assignments.decideEscalation(params)); }
  mergePreview(taskId: TaskId) { return this.assignments.mergePreview(taskId); }
  mergeCheck(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) { this.assertNotRewinding(taskId); return this.integrationChecks.start(taskId, expectedTargetHead, expectedCandidateSha); }
  mergeApply(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) { return this.trackTaskMutation(taskId, () => this.assignments.mergeApply(taskId, expectedTargetHead, expectedCandidateSha)); }
  resolveMergeReconcile(taskId: TaskId, intentId: string, note?: string) {
    this.assertNotRewinding(taskId);
    const intent = resolveMergeReconcileIntent(this.store, taskId, intentId, this.ctx.now(), note);
    this.ctx.emit('merge/checkUpdated', { taskId });
    return intent;
  }

  openTerminal(p: { taskId: TaskId; seatId?: SeatId | null; cols?: number; rows?: number }) {
    const task = requireTask(this.store, p.taskId, `任务不存在：${p.taskId}`);
    if (task.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能打开终端');
    const seatId = p.seatId ?? null;
    if (seatId && !this.store.tasks.getSeat(p.taskId, seatId)) throw new KernelError('not_found', `成员不存在：${seatId}`);
    const cwd = (seatId ? this.store.runtime.worktree(p.taskId, seatId)?.path : null) ?? this.store.runtime.worktree(p.taskId, null)?.path ?? task.projectDir;
    if (!cwd) throw new KernelError('bad_request', '该任务没有绑定项目目录，无法打开终端');
    return this.terminals.open({ taskId: p.taskId, seatId, cwd, cols: p.cols, rows: p.rows });
  }

  // ---- Convenience facades used by direct in-process callers/tests ----
  listExperiences(p: ExperienceListParams) { return this.experience.list(p); }
  getExperience(id: ExperienceId) { return this.experience.get(id); }
  createExperience(p: ExperienceCreateParams) { return this.experience.create(p); }
  updateExperience(id: ExperienceId, patch: ExperienceUpdatePatch) { return this.experience.update(id, patch); }
  setExperienceStatus(id: ExperienceId, status: ExperienceStatus) { return this.experience.setStatus(id, status); }
  deleteExperience(id: ExperienceId) { return this.experience.delete(id); }
  promoteExperience(id: ExperienceId) { return this.experience.promote(id); }
  undoExperience(taskId: TaskId, seq: BoardSeq) { return this.experience.undoBoardEvent(taskId, seq); }
  cleanupExperiences(p: ExperienceCleanupParams) { return this.experience.cleanup(p); }
  exportExperiences(p: ExperienceExportParams) { return this.experience.exportToWorkspace(p); }

  private mcpServices(): McpDispatchServices {
    return {
      store: this.store,
      ctx: this.ctx,
      mailbox: this.mailbox,
      assignments: this.assignments,
      reviewChecks: this.reviewChecks,
      integrationChecks: this.integrationChecks,
      gates: this.gates,
      rosterService: this.rosterService,
      sessions: this.sessions,
      checkpoints: this.checkpoints,
      experience: this.experience,
      rollbackTurn: (params) => this.rollbackTurn(params),
      forkTurn: (params) => this.forkTurn(params),
      switchModel: async (taskId, args) => this.retryAfterModelChange(await this.sessions.switchModel(taskId, args)),
    };
  }

  /** Runs a swarm tool inside the caller's turn so the events it writes for that seat carry the turn id. */
  handleMcpTool(ctx: McpCallerContext, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const dispatch = () => dispatchRegisteredMcpTool(this.mcpServices(), ctx, toolName, args);
    const invoke = () => {
      const turn = this.turns.get(ctx.seatId);
      if (!turn || turn.taskId !== ctx.taskId) return dispatch();
      return toolTurnScope.run(
        { taskId: ctx.taskId, seatId: ctx.seatId, currentTurnId: () => (this.turns.isCurrent(ctx.seatId, turn) ? turn.turnId : null), currentKernelTurnId: () => (this.turns.isCurrent(ctx.seatId, turn) ? turn.kernelTurnId : null), segmentId: turn.segmentId, model: turn.model },
        dispatch,
      );
    };
    return this.trackTaskMutation(ctx.taskId, invoke);
  }
}
