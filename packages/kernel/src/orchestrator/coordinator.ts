import os from 'node:os';
import path from 'node:path';
import {
  type AbsPath,
  type AnswerAskUserParams,
  type BackendKind,
  type BoardSeq,
  type CommandParams,
  type DraftAttachment,
  type DraftMention,
  type EventName,
  type ModelRef,
  type PermissionProfile,
  type PermissionSettingsPatch,
  type QueuedMessageId,
  type ReviewEscalationDecision,
  type Seat,
  type SeatId,
  type StaffingRow,
  type TaskId,
  type TaskSnapshot,
  type ComposerDraft,
} from '@swarmide/shared';
import type { KernelEvents } from '../util/kernel-events';
import type { KernelAdapter } from '../adapters/types';
import { Store } from '../db/store';
import { KernelError } from '../errors';
import { turnStepsOf } from './turns/turn-summaries';
import { ExperienceService } from '../experience/service';
import { dispatchRegisteredMcpTool, type McpDispatchServices } from '../mcp/registry';
import type { McpCallerContext, SwarmMcpServer } from '../mcp/server';
import { resolveSeatToolProfile, type SeatToolProfile } from '../mcp/tools';
import { TerminalManager } from '../terminal/manager';
import { Emitter } from '../util/emitter';
import { resolveTaskTerminalCwd } from '../util/lead-worktree';
import { listFiles } from '../util/list-files';
import type { WorktreeManager } from '../worktree/manager';
import type { GitInitOptions } from '../worktree/git-init';
import { ApprovalDesk } from './approvals';
import { kernelProtectedPaths, sandboxDenyRead } from '../util/deny-read';
import { CommandRequestDesk } from './command-requests';
import { AssignmentFlow } from './assignments/assignment-flow';
import { BackgroundChecks } from './checks/background-checks';
import { CheckpointCommands } from './checkpoint-commands';
import { AutoApprovalLedger } from './auto-approval-ledger';
import { TurnCheckpoints } from './turns/checkpoints';
import { emitSeat, requireTask, type OrchestratorContext, resolveActiveSeat } from './context';
import { DeliveryReader } from './assignments/deliveries';
import { DecisionGates } from './gates';
import { IntegrationChecks } from './checks/integration-checks';
import { MailboxScheduler } from './mailbox/mailbox-scheduler';
import { reconcileMergeIntentsOnStartup, resolveMergeReconcileIntent } from './merge-intent';
import { ProjectionPublisher } from './projections/publisher';
import { ReviewChecks } from './checks/review-checks';
import { RosterService } from './roster/roster-service';
import type { RetrySeatOptions } from './roster/seat-ops';
import { RosterState } from './roster/roster-shared';
import { SteerRequests } from './mailbox/steer-requests';
import { SeatPlans } from './seat-plans';
import { autoResumeInterruptedSeats, collectAutoResumeCandidates } from './sessions/host-resume';
import { syncHostInterruptBarriersOnStartup } from './sessions/host-interrupt-barriers';
import { CodexAccounts } from './sessions/codex-accounts';
import { CodexFailover } from './sessions/codex-failover';
import { SessionPool } from './sessions/session-pool';
import { TurnStream } from './turns/turn-stream';
import type { OrchestratorOptions } from './options';
import { WorktreeEnvironments } from './worktree-environments';
import { WorktreeFlow } from './worktree-flow';

export class Coordinator {
  private readonly eventBus = new Emitter<{ event: EventName; payload: KernelEvents[EventName] }>();
  private closed = false;
  private readonly shutdownSignal: Promise<void>;
  private resolveShutdownSignal!: () => void;
  private autoResumeInFlight: Promise<void> | null = null;
  private readonly pendingAutoResumeSeats = new Map<SeatId, number>();
  private readonly ctx: OrchestratorContext;
  private readonly steer = new SteerRequests();
  private readonly checks = new BackgroundChecks();
  private readonly turns: TurnStream;
  private readonly wtFlow: WorktreeFlow;
  readonly projections: ProjectionPublisher;
  private readonly checkpointCommands: CheckpointCommands;
  private readonly rewinding = new Set<TaskId>();
  /** Paths no agent may read, whatever its sandbox: credential stores plus the kernel's own data. */
  private readonly denyRead: readonly string[];
  readonly checkpoints: TurnCheckpoints;
  readonly gates: DecisionGates;
  readonly codexAccounts: CodexAccounts;
  private readonly codexFailover: CodexFailover;
  readonly approvals: ApprovalDesk;
  readonly commandRequests: CommandRequestDesk;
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
  readonly environments: WorktreeEnvironments;

  constructor(
    readonly store: Store,
    readonly adapters: Record<BackendKind, KernelAdapter>,
    readonly worktrees: WorktreeManager,
    mcpServer: SwarmMcpServer | null = null,
    opts: OrchestratorOptions = {},
  ) {
    const now = opts.now ?? Date.now;
    this.shutdownSignal = new Promise<void>((resolve) => {
      this.resolveShutdownSignal = resolve;
    });
    const ledger = new AutoApprovalLedger();
    const rosterState = new RosterState();
    this.ctx = {
      store,
      adapters,
      worktrees,
      maxReviewRounds: opts.maxReviewRounds ?? 3,
      now: () => now(),
      emit: (event, payload) => this.emitDomainEvent(event, payload),
      drainQueue: () => this.mailbox.drainQueue(),
      isClosed: () => this.closed,
      resolveTargetSeat: (tid, h) => resolveActiveSeat(store, tid, h),
    };

    this.terminals = new TerminalManager((event, payload) => this.emitDomainEvent(event, payload), opts.terminalSpawner);
    this.turns = new TurnStream(this.ctx);
    this.seatPlans = new SeatPlans(this.ctx);
    this.checkpoints = new TurnCheckpoints(this.ctx);
    this.experience = new ExperienceService({
      store,
      dataDir: opts.dataDir ?? path.join(os.homedir(), 'Library/Application Support/SwarmIDE'),
      mirrorEnabled: opts.experienceMirrorEnabled ?? Boolean(opts.dataDir || !Store.isInMemory(store)),
      now: () => now(),
      emit: (event, payload) => this.emitDomainEvent(event, payload),
      getActiveTurnKey: (sid) => this.turns.get(sid)?.kernelTurnId ?? null,
    });
    this.gates = new DecisionGates(
      this.ctx,
      this.turns,
      {
        retrySeat: (tid, sid) => this.retrySeat(tid, sid, { mode: 'auto' }),
        prepare: (tid, sid, backend) => this.codexFailover.prepareRetry(tid, sid, backend),
      },
      async (tid) => {
        // 先收口尚在启动（还没有 sessionId）的回合，避免用户已暂停任务后台仍启动模型；投递回到 pending，恢复后重投。
        this.cancelPendingLaunches(tid, (t) => (t.launchState === 'sending' ? 'unknown_outcome' : 'pending'), true);
        for (const sessionId of this.turns.activeSessionIdsOfTask(tid)) await this.sessions.interruptHandle(sessionId).catch(() => false);
      },
    );
    this.codexAccounts = new CodexAccounts(this.ctx);
    this.codexFailover = new CodexFailover(this.ctx, {
      accounts: this.codexAccounts,
      gates: this.gates,
      retrySeat: (tid, sid, retry) => this.retrySeat(tid, sid, retry),
    });
    this.deliveries = new DeliveryReader(store);
    const commandDenyRead = sandboxDenyRead(opts.dataDir ? kernelProtectedPaths(opts.dataDir) : []);
    this.environments = new WorktreeEnvironments(this.ctx, {
      denyRead: commandDenyRead,
      hasTurn: (sid) => this.turns.has(sid),
      confine: opts.environmentConfine,
      timeoutMs: opts.environmentTimeoutMs,
      pids: opts.pids,
    });
    this.wtFlow = new WorktreeFlow(this.ctx, (tid) => this.turns.activeSessionIdsOfTask(tid), this.environments);
    this.approvals = new ApprovalDesk(
      this.ctx,
      { getHandle: (id) => this.sessions.getHandle(id), hasActiveTurn: (sid) => this.turns.has(sid) },
      ledger,
      undefined,
      opts.aiReviewer,
    );
    this.denyRead = commandDenyRead;
    this.commandRequests = new CommandRequestDesk(this.ctx, {
      aiReviewer: opts.aiReviewer,
      runner: opts.commandRunner,
      seatExclusive: (taskId, seatId, fn) => this.assignments.runSeatExclusive(taskId, seatId, fn),
      trackOperation: (taskId, fn) => this.wtFlow.trackOperation(taskId, fn),
      isRewinding: (taskId) => this.rewinding.has(taskId),
      isRetiring: (seatId) => rosterState.retiring.has(seatId),
      denyRead: () => commandDenyRead,
    });
    this.sessions = new SessionPool(
      this.ctx,
      {
        turns: this.turns,
        checkpoints: this.checkpoints,
        approvals: this.approvals,
        gates: this.gates,
        codexAccounts: this.codexAccounts,
        codexFailover: this.codexFailover,
        wtFlow: this.wtFlow,
        ledger,
        experience: this.experience,
        seatPlans: this.seatPlans,
        maxCrashRestarts: opts.maxCrashRestarts ?? 3,
        steer: this.steer,
        checkStall: (tid) => this.mailbox.checkStall(tid),
        liveActivityChanged: (tid) => this.projections.liveActivityChanged(tid),
      },
      mcpServer,
    );
    this.reviewChecks = new ReviewChecks(this.ctx);
    this.integrationChecks = new IntegrationChecks(this.ctx, this.checks);
    this.assignments = new AssignmentFlow(this.ctx, {
      turns: this.turns,
      deliveries: this.deliveries,
      gates: this.gates,
      wtFlow: this.wtFlow,
      integrationChecks: this.integrationChecks,
      experience: this.experience,
      checks: this.checks,
      sessions: this.sessions,
      reviveSeat: async (taskId, seatId) => {
        await this.rosterService.retrySeat(taskId, seatId);
      },
    });
    this.rosterService = new RosterService(
      this.ctx,
      {
        turns: this.turns,
        gates: this.gates,
        wtFlow: this.wtFlow,
        sessions: this.sessions,
        assignments: this.assignments,
        checks: this.checks,
        steer: this.steer,
        terminals: this.terminals,
        experience: this.experience,
        rewinding: this.rewinding,
      },
      rosterState,
    );
    this.checkpointCommands = new CheckpointCommands(this.ctx, {
      checkpoints: this.checkpoints,
      sessions: this.sessions,
      wtFlow: this.wtFlow,
      checks: this.checks,
      rosterService: this.rosterService,
      seatPlans: this.seatPlans,
      gates: this.gates,
      rewinding: this.rewinding,
      assertNotRewinding: (tid) => this.assertNotRewinding(tid),
      cancelPendingLaunches: (tid, stateFor) => this.cancelPendingLaunches(tid, stateFor),
      createTask: (params, fork, eventSeq) => this.createTask(params, fork, eventSeq),
    });
    this.mailbox = new MailboxScheduler(
      this.ctx,
      {
        turns: this.turns,
        sessions: this.sessions,
        retiring: rosterState.retiring,
        rewinding: this.rewinding,
        steer: this.steer,
        checks: this.checks,
        pendingAutoResumeSeq: (seatId) => this.pendingAutoResumeSeats.get(seatId),
      },
      { maxGlobalConcurrent: opts.maxGlobalConcurrent, maxPerBackendConcurrent: opts.maxPerBackendConcurrent },
    );
    this.projections = new ProjectionPublisher({
      store,
      turns: this.turns,
      seatPlans: this.seatPlans,
      rosterService: this.rosterService,
      sessions: this.sessions,
      isClosed: () => this.closed,
      emitProjection: (event, payload) => {
        if (!this.closed) this.eventBus.emit({ event, payload });
      },
    });
  }
  private emitDomainEvent<E extends EventName>(event: E, payload: KernelEvents[E]): void {
    if (this.store.inTransaction) return this.store.afterCommit(() => this.emitDomainEvent(event, payload)); // push only committed state
    this.eventBus.emit({ event, payload });
    this.projections.onDomainEvent(event, payload);
    this.seatPlans.onDomainEvent(event, payload);
    if (event === 'task/updated') this.codexFailover.onTaskUpdated((payload as KernelEvents['task/updated']).task);
  }

  attachMcpServer(server: SwarmMcpServer): void {
    this.sessions.attachMcpServer(server);
  }
  seatToolProfile(ctx: McpCallerContext): SeatToolProfile {
    const seat = this.store.tasks.getSeat(ctx.taskId, ctx.seatId);
    return seat ? resolveSeatToolProfile(seat, this.store.workflow.assignmentsOf(ctx.taskId)) : { role: ctx.role };
  }
  onEvent(listener: <E extends EventName>(event: E, payload: KernelEvents[E]) => void): () => void {
    return this.eventBus.on(({ event, payload }) => listener(event, payload as never));
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    this.resolveShutdownSignal();
    this.seatPlans.close();
    this.projections.close();
    if (this.autoResumeInFlight) await this.autoResumeInFlight;
    await this.terminals.shutdown();
    this.gates.shutdown();
    this.commandRequests.shutdown();
    await Promise.all([this.sessions.shutdown(), this.checks.cancel(), this.environments.shutdown()]);
  }
  setStartupHold(hold: boolean): void {
    this.mailbox.setStartupHold(hold);
  }
  async reconcileOnStartup(): Promise<void> {
    this.codexAccounts.restore();
    this.sessions.reconcileDeadSessions(this.ctx.now());
    syncHostInterruptBarriersOnStartup(this.store);
    this.commandRequests.reconcileOnStartup();
    await this.environments.reconcileOnStartup();
    await reconcileMergeIntentsOnStartup(this.ctx, (tid) => this.wtFlow.cleanupTask(tid, (seat) => this.sessions.dropSeatSession(seat)));
    await this.rosterService.reconcileOnStartup();
    await this.experience.reconcilePendingMirrors();
    for (const task of this.store.tasks.listTasks(false)) {
      if (task.status !== 'active' && task.status !== 'paused') continue;
      this.assignments.recoverVerification(task.id);
      this.assignments.reconcileEscalations(task.id);
      this.gates.restoreQuotaRetries(task.id);
      this.gates.restoreAskTimeouts(task.id);
    }
  }
  startAutoResumeOnStartup(): void {
    this.codexFailover.kick();
    if (this.closed || this.autoResumeInFlight) return;
    const candidates = collectAutoResumeCandidates(this.store);
    if (candidates.length === 0) return;
    for (const { task, seats } of candidates) {
      const head = this.store.board.headSeq(task.id) ?? 0;
      for (const { seat } of seats) this.pendingAutoResumeSeats.set(seat.id, head);
    }
    const run = autoResumeInterruptedSeats(
      this.ctx,
      {
        probeBackends: () => this.sessions.probeBackends(),
        onShutdown: this.shutdownSignal,
        wasAwaitingApproval: (seatId) => this.sessions.wasAwaitingApprovalInterrupted(seatId),
        retrySeat: (taskId, seatId, opts) => this.retrySeat(taskId, seatId, opts),
      },
      candidates,
    )
      .catch((err) => {
        if (!this.closed) console.error('启动自动续跑异常', err);
      })
      .finally(() => {
        this.pendingAutoResumeSeats.clear();
        if (this.autoResumeInFlight === run) this.autoResumeInFlight = null;
        if (!this.closed) this.mailbox.drainQueue();
      });
    this.autoResumeInFlight = run;
  }
  ensureSessionHandle(seat: Seat) {
    return this.sessions.ensureHandle(seat);
  }

  private assertNotRewinding(taskId: TaskId): void {
    if (this.rewinding.has(taskId)) throw new KernelError('conflict', '任务正在回退，请稍后重试');
  }

  async trackTaskMutation<T>(taskId: TaskId, apply: () => Promise<T>): Promise<T> {
    this.assertNotRewinding(taskId);
    return this.wtFlow.trackOperation(taskId, apply);
  }

  private cancelPendingLaunches(
    taskId: TaskId,
    stateFor: (turn: { launchState: 'preparing' | 'sending' | 'sent' }) => 'pending' | 'unknown_outcome',
    holdCancelled = false,
  ): void {
    for (const seat of this.store.tasks.listSeats(taskId)) this.steer.cancel(seat.id);
    for (const turn of this.turns.cancelPendingStartupTurns(taskId)) {
      this.steer.clear(turn.seatId);
      if (holdCancelled) this.sessions.holdCancelledLaunch(turn);
      this.store.board.setDeliveryState(taskId, turn.seatId, turn.deliveredSeqs, stateFor(turn), this.ctx.now());
      this.store.tasks.updateSeat(taskId, turn.seatId, { runtime: 'idle' });
      emitSeat(this.ctx, taskId, turn.seatId);
    }
  }

  listTasks(opts: { query?: string; includeArchived?: boolean } = {}) {
    return this.projections.listTasks(opts);
  }
  async createTask(params: CommandParams<'task/create'>, fork?: Parameters<RosterService['createTask']>[1], eventSeq?: () => number) {
    const { taskId, inheritedSeatIds } = await this.rosterService.trackTaskCreate(params.projectDir, () =>
      this.rosterService.createTask(params, fork),
    );
    return { ...this.getTaskSnapshot(taskId), inheritedSeatIds, asOfEventSeq: eventSeq?.() ?? 0 };
  }
  renameTask(taskId: TaskId, title: string) {
    return this.rosterService.renameTask(taskId, title);
  }
  unarchiveTask(taskId: TaskId) {
    const task = this.store.tasks.getTask(taskId);
    if (task?.projectDir && this.rosterService.isGitInitBusy(task.projectDir)) {
      throw new KernelError('conflict', '该目录正在启用 Git，请稍后再恢复归档任务');
    }
    return this.rosterService.unarchiveTask(taskId);
  }
  archiveTask(taskId: TaskId) {
    this.assertNotRewinding(taskId);
    return this.rosterService.archiveTask(taskId);
  }

  getTaskSnapshot(taskId: TaskId): TaskSnapshot {
    return this.projections.snapshot(taskId);
  }

  boardPage(taskId: TaskId, beforeSeq: BoardSeq | undefined, limit: number) {
    requireTask(this.store, taskId);
    return this.store.board.feedPage(taskId, beforeSeq, Math.min(Math.max(limit, 1), 200));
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

  getTurnCheckpoint(params: CommandParams<'checkpoint/get'>) {
    return this.checkpoints.get(params);
  }

  rollbackTurn(params: CommandParams<'checkpoint/rollback'>) {
    return this.checkpointCommands.rollbackTurn(params);
  }

  forkTurn(params: CommandParams<'checkpoint/fork'>, eventSeq?: () => number) {
    return this.checkpointCommands.forkTurn(params, eventSeq);
  }

  // ---- Cross-domain tracked mutations & task guards ----
  sendMessage(params: ComposerDraft & { clientMessageId: string }) {
    this.assertNotRewinding(params.taskId);
    return this.mailbox.sendMessage(params);
  }
  updateQueued(params: {
    taskId: TaskId;
    queueId: QueuedMessageId;
    text: string;
    mentions: DraftMention[];
    attachments?: DraftAttachment[];
  }) {
    this.assertNotRewinding(params.taskId);
    return this.mailbox.updateQueued(params);
  }
  removeQueued(taskId: TaskId, queueId: QueuedMessageId) {
    this.assertNotRewinding(taskId);
    return this.mailbox.removeQueued(taskId, queueId);
  }
  sendQueuedNow(taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt') {
    return this.trackTaskMutation(taskId, () => this.mailbox.sendQueuedNow(taskId, queueId, strategy));
  }
  drainQueue() {
    this.mailbox.drainQueue();
  }

  proposeStaffing(taskId: TaskId, callerSeatId: SeatId, rationale: string | undefined, rows: StaffingRow[]) {
    this.assertNotRewinding(taskId);
    return this.rosterService.proposeStaffing(taskId, callerSeatId, rationale, rows);
  }
  decideStaffing(params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] }) {
    return this.trackTaskMutation(params.taskId, () => this.rosterService.decideStaffing(params));
  }
  dismissSeat(taskId: TaskId, seatId: SeatId, discardUnmergedWork: boolean, options?: { cascadeWorkspaceRoster?: boolean }) {
    return this.trackTaskMutation(taskId, () =>
      this.rosterService.dismissSeat(taskId, seatId, discardUnmergedWork, {
        ...options,
        preserveWorkspaceRoster: options?.cascadeWorkspaceRoster === false,
      }),
    );
  }
  renameSeat(taskId: TaskId, seatId: SeatId, handle: string) {
    return this.trackTaskMutation(taskId, () => this.rosterService.renameSeat(taskId, seatId, handle));
  }
  retrySeat(taskId: TaskId, seatId: SeatId, opts?: RetrySeatOptions) {
    return this.trackTaskMutation(taskId, () => this.rosterService.retrySeat(taskId, seatId, opts));
  }
  setSeatModel(taskId: TaskId, seatId: SeatId, model: ModelRef) {
    return this.trackTaskMutation(taskId, async () => this.retryAfterModelChange(await this.sessions.setSeatModel(taskId, seatId, model)));
  }
  private async retryAfterModelChange(seat: Seat): Promise<Seat> {
    return seat.lifecycle === 'failed_provisioning' ? (await this.retrySeat(seat.taskId, seat.id)).seat : seat;
  }
  async setSeatPermission(taskId: TaskId, seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean) {
    return this.trackTaskMutation(taskId, () => this.sessions.setSeatPermission(taskId, seatId, permission, confirmFullAccess));
  }
  setPermissionSettings(patch: PermissionSettingsPatch) {
    return this.sessions.setPermissionSettings(patch);
  }
  getConcurrencySettings() {
    return this.mailbox.getConcurrencySettings();
  }
  compactSession(taskId: TaskId, seatId: SeatId) {
    return this.trackTaskMutation(taskId, () => this.sessions.compactSession(taskId, seatId));
  }
  resetSeatSession(taskId: TaskId, seatId: SeatId) {
    return this.trackTaskMutation(taskId, () => this.sessions.resetSeatSession(taskId, seatId));
  }
  listTaskAllowlist(taskId: TaskId) {
    return this.approvals.listTaskAllowlist(taskId);
  }

  decideQuotaBlocked(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' }) {
    this.assertNotRewinding(params.taskId);
    return this.gates.decideQuotaBlocked(params);
  }
  answerAskUser(params: AnswerAskUserParams) {
    this.assertNotRewinding(params.taskId);
    return this.gates.answerAskUser(params);
  }
  pauseAskUserTimeout(params: { taskId: TaskId; gateSeq: BoardSeq }) {
    return this.gates.pauseAskUserTimeout(params);
  }
  cancelAskUser(params: { taskId: TaskId; gateSeq: BoardSeq }) {
    this.assertNotRewinding(params.taskId);
    return this.trackTaskMutation(params.taskId, () => this.gates.cancelAskUser(params));
  }
  decideReviewEscalation(params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision }) {
    return this.trackTaskMutation(params.taskId, () => this.assignments.decideEscalation(params));
  }
  mergePreview(taskId: TaskId) {
    this.assertNotRewinding(taskId);
    return this.assignments.mergePreview(taskId);
  }
  mergeCheck(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) {
    this.assertNotRewinding(taskId);
    return this.integrationChecks.start(taskId, expectedTargetHead, expectedCandidateSha);
  }
  mergeApply(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) {
    return this.trackTaskMutation(taskId, () => this.assignments.mergeApply(taskId, expectedTargetHead, expectedCandidateSha));
  }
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
    const cwd = resolveTaskTerminalCwd(this.store, task, seatId);
    return this.terminals.open({ taskId: p.taskId, seatId, cwd, cols: p.cols, rows: p.rows });
  }

  private mcpServices(): McpDispatchServices {
    return {
      store: this.store,
      ctx: this.ctx,
      mailbox: this.mailbox,
      assignments: this.assignments,
      reviewChecks: this.reviewChecks,
      gates: this.gates,
      rosterService: this.rosterService,
      sessions: this.sessions,
      experience: this.experience,
      commandRequests: this.commandRequests,
      switchModel: async (taskId, args) => this.retryAfterModelChange(await this.sessions.switchModel(taskId, args)),
      listFiles: (seat, args) =>
        listFiles({
          ...args,
          base: (seat.currentSessionId ? this.store.runtime.getSession(seat.currentSessionId)?.cwd : null) ?? null,
          denyRead: this.denyRead,
          home: os.homedir(),
        }),
    };
  }

  /** Runs a swarm tool inside the caller's turn so the events it writes for that seat carry the turn id. */
  handleMcpTool(ctx: McpCallerContext, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const dispatch = () => dispatchRegisteredMcpTool(this.mcpServices(), ctx, toolName, args);
    return this.trackTaskMutation(ctx.taskId, () => this.turns.runInTurnScope(ctx.taskId, ctx.seatId, dispatch));
  }

  previewGitInit(projectDir: AbsPath, opts?: GitInitOptions) {
    return this.rosterService.previewGitInit(projectDir, opts);
  }

  applyGitInit(params: { projectDir: AbsPath; previewToken: string; includeLargeFiles?: string[] }, opts?: GitInitOptions) {
    return this.rosterService.applyGitInit(params, opts);
  }
}
