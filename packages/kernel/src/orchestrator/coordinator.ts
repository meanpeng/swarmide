import os from 'node:os';
import path from 'node:path';
import type {
  AbsPath, ApprovalDecision, ApprovalId, AssignmentId, BackendKind, BoardSeq, CommandParams, ComposerDraft,
  DraftAttachment, DraftMention, EventName, ExperienceCleanupParams, ExperienceCreateParams,
  ExperienceExportParams, ExperienceId, ExperienceListParams, ExperienceStatus, ExperienceUpdatePatch,
  AnswerAskUserParams, ConcurrencySettings, DecisionOwner, ExpectedFieldRecordDraft, FieldRecordBatchDecision, FieldRecordBatchItemDecision, FieldRecordConfounder, FieldRecordId, FieldRecordListParams, HiringModelSettings, RoleCategory, SubscriptionTierSettings, ModelRef, PermissionProfile, PermissionSettingsPatch, QueuedMessageId,
  ReviewEscalationDecision, RpcEvents, Seat, SeatId, StaffingRow, TaskId, TaskSnapshot,
} from '@swarmide/shared';
import type { KernelAdapter } from '../adapters/types';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { ExperienceService } from '../experience/service';
import type { McpCallerContext, SwarmMcpServer } from '../mcp/server';
import type { RosterSync } from '../roster/roster';
import { TalentService } from '../talent/service';
import { Emitter } from '../util/emitter';
import type { WorktreeManager } from '../worktree/manager';
import { TerminalManager } from '../terminal/manager';
import { ghChecks, ghPrCreate, gitPush } from '../worktree/remote';
import { commitWorkspace, getGitWorkspaceStatus, listWorkspaceFiles, revertWorkspaceFile } from '../worktree/workspace';
import { ApprovalDesk } from './approvals';
import { AssignmentFlow } from './assignment-flow';
import { AutoApprovalLedger } from './auto-approval-ledger';
import { BlindBrainstorm } from './brainstorm';
import { forkOrigin, TurnCheckpoints } from './checkpoints';
import { assertLead, isLeadFullAccess, type OrchestratorContext, resolveActiveSeat } from './context';
import type { AiCommandReviewer } from './decision-reviewer';
import { DeliveryReader } from './deliveries';
import { DecisionGates } from './gates';
import { isHiringModelDisabled } from './hiring-models';
import { IntegrationChecks } from './integration-checks';
import { MailboxScheduler } from './mailbox-scheduler';
import { withSessionHints } from './policy';
import { ReviewChecks } from './review-checks';
import { RosterService } from './roster-service';
import { SessionPool } from './session-pool';
import { TurnStream } from './turn-stream';
import { WorktreeFlow } from './worktree-flow';
import { toolTurnScope } from '../util/turn-scope';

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
}

export class Coordinator {
  private readonly eventBus = new Emitter<{ event: EventName; payload: RpcEvents[EventName] }>();
  private closed = false;
  private readonly ctx: OrchestratorContext;
  private readonly turns: TurnStream;
  private readonly checkpoints: TurnCheckpoints;
  private readonly gates: DecisionGates;
  private readonly approvals: ApprovalDesk;
  private readonly deliveries: DeliveryReader;
  private readonly wtFlow: WorktreeFlow;
  private readonly brainstorm: BlindBrainstorm;
  private readonly sessions: SessionPool;
  private readonly rosterService: RosterService;
  private readonly assignments: AssignmentFlow;
  private readonly reviewChecks: ReviewChecks;
  private readonly integrationChecks: IntegrationChecks;
  private readonly mailbox: MailboxScheduler;
  private readonly rewinding = new Set<TaskId>();
  readonly experience: ExperienceService;
  readonly talent: TalentService;
  readonly terminals: TerminalManager = new TerminalManager((event, payload) => this.eventBus.emit({ event, payload }));

  constructor(
    readonly store: Store,
    readonly adapters: Record<BackendKind, KernelAdapter>,
    readonly worktrees: WorktreeManager,
    readonly roster: RosterSync,
    mcpServer: SwarmMcpServer | null = null,
    opts: OrchestratorOptions = {},
  ) {
    const now = opts.now ?? Date.now;
    const ledger = new AutoApprovalLedger();
    this.ctx = {
      store, adapters, worktrees, maxReviewRounds: opts.maxReviewRounds ?? 2,
      now: () => now(), emit: (event, payload) => this.eventBus.emit({ event, payload }),
      drainQueue: () => this.mailbox.drainQueue(), isClosed: () => this.closed,
      isSeatInOpenBrainstorm: (tid, sid) => this.brainstorm.isDrafting(tid, sid),
      resolveTargetSeat: (tid, h) => resolveActiveSeat(store, tid, h),
    };

    this.turns = new TurnStream(this.ctx);
    this.checkpoints = new TurnCheckpoints(this.ctx);
    this.experience = new ExperienceService({
      store, dataDir: opts.dataDir ?? path.join(os.homedir(), 'Library/Application Support/SwarmIDE'),
      mirrorEnabled: opts.experienceMirrorEnabled ?? Boolean(opts.dataDir || store.kernelDb.file !== ':memory:'),
      now: () => now(), emit: (event, payload) => this.eventBus.emit({ event, payload }),
      getActiveTurnKey: (sid) => this.turns.get(sid)?.kernelTurnId ?? null,
    });
    this.gates = new DecisionGates(this.ctx, this.turns, (tid, sid) => this.retrySeat(tid, sid), async (tid) => {
      // 先收口尚在启动（还没有 sessionId）的回合，避免用户已暂停任务后台仍启动模型；投递回到 pending，恢复后重投。
      for (const seat of this.store.listSeats(tid)) this.mailbox.cancelSteer(seat.id);
      for (const turn of this.turns.cancelPendingStartupTurns(tid)) {
        this.mailbox.clearSteerLock(turn.seatId);
        this.sessions.holdCancelledLaunch(turn);
        // 尚未发给模型的投递回到 pending，恢复后重投；已发出的模型可能已收到，标记结果未知以免重复执行。
        this.store.setDeliveryState(tid, turn.seatId, turn.deliveredSeqs, turn.launchState === 'sending' ? 'unknown_outcome' : 'pending', this.ctx.now());
        this.store.updateSeat(tid, turn.seatId, { runtime: 'idle' });
        this.ctx.emit('seat/updated', { seat: this.store.getSeat(tid, turn.seatId)! });
      }
      for (const sessionId of this.turns.activeSessionIdsOfTask(tid)) await this.sessions.interruptHandle(sessionId).catch(() => false);
    });
    this.talent = new TalentService({
      store, roster, now: () => now(), emit: (event, payload) => this.eventBus.emit({ event, payload }),
      flushSegment: (tid, sid) => this.turns.flushSegment(tid, sid), drainQueue: () => this.mailbox.drainQueue(),
      getActiveTurnModel: (sid) => this.turns.activeTurnIdentity(sid),
    });
    this.deliveries = new DeliveryReader(store);
    this.wtFlow = new WorktreeFlow(this.ctx, (tid) => this.turns.activeSessionIdsOfTask(tid));
    this.approvals = new ApprovalDesk(
      this.ctx,
      { isForceReadOnly: (tid, sid) => this.brainstorm.isDrafting(tid, sid), getHandle: (id) => this.sessions.getHandle(id), hasActiveTurn: (sid) => this.turns.has(sid) },
      ledger, undefined, opts.aiReviewer,
    );
    this.brainstorm = new BlindBrainstorm(this.ctx, this.turns, {
      resolveSeat: (tid, h) => this.ctx.resolveTargetSeat(tid, h),
      hasLiveSession: (id) => this.sessions.hasHandle(id),
      dropSession: (s) => this.sessions.dropSeatSession(s),
      onRevealed: (tid) => this.talent.appendNoMergeClosingHint(tid, 'brainstorm'),
    });
    this.sessions = new SessionPool(this.ctx, {
      turns: this.turns, checkpoints: this.checkpoints, approvals: this.approvals, gates: this.gates, wtFlow: this.wtFlow, ledger, roster,
      experience: this.experience, maxCrashRestarts: opts.maxCrashRestarts ?? 3,
      clearSteerLock: (sid) => this.mailbox.clearSteerLock(sid),
      pendingSteer: (sid) => this.mailbox.pendingSteer(sid),
      checkStall: (tid) => this.mailbox.checkStall(tid),
      retrySeat: (tid, sid) => this.retrySeat(tid, sid),
    }, mcpServer);
    this.reviewChecks = new ReviewChecks(this.ctx);
    this.integrationChecks = new IntegrationChecks(this.ctx);
    this.assignments = new AssignmentFlow(this.ctx, {
      turns: this.turns, deliveries: this.deliveries, gates: this.gates, wtFlow: this.wtFlow, brainstorm: this.brainstorm,
      integrationChecks: this.integrationChecks, experience: this.experience, talent: this.talent,
      isReviewCheckRunning: (aid, cid, r) => this.reviewChecks.isRunningFor(aid, cid, r),
      dropSeatSession: (s) => this.sessions.dropSeatSession(s),
    });
    this.rosterService = new RosterService(this.ctx, {
      turns: this.turns, gates: this.gates, wtFlow: this.wtFlow, roster, sessions: this.sessions,
      isAssigning: (sid) => this.assignments.isAssigning(sid),
      cancelReviewChecks: async (tid, cid) => { await Promise.all([this.reviewChecks.cancel(tid, cid), cid === undefined ? this.integrationChecks.cancel(tid) : undefined]); },
      clearSteerLock: (sid) => this.mailbox.clearSteerLock(sid),
      reconcileEscalations: (tid) => this.assignments.reconcileEscalations(tid),
      getTaskSnapshot: (tid) => this.getTaskSnapshot(tid),
      closeTerminals: (tid, sid) => (sid ? this.terminals.closeSeat(tid, sid) : this.terminals.closeTask(tid)),
      afterExperienceMigration: (dir, h, tid) => this.experience.afterSeatHandleMigration(dir, h, tid),
    });
    this.mailbox = new MailboxScheduler(this.ctx, {
      turns: this.turns, sessions: this.sessions,
      isRetiring: (sid) => this.rosterService.isRetiring(sid),
      isRewinding: (tid) => this.rewinding.has(tid),
      hasReviewChecks: (tid) => this.reviewChecks.hasRunning(tid),
    }, { maxGlobalConcurrent: opts.maxGlobalConcurrent, maxPerBackendConcurrent: opts.maxPerBackendConcurrent, pingpongLimit: opts.pingpongLimit });
  }

  attachMcpServer(server: SwarmMcpServer): void { this.sessions.attachMcpServer(server); }
  onEvent(listener: <E extends EventName>(event: E, payload: RpcEvents[E]) => void): () => void {
    return this.eventBus.on(({ event, payload }) => listener(event, payload as never));
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    await this.terminals.shutdown();
    this.gates.shutdown();
    await Promise.all([this.sessions.shutdown(), this.reviewChecks.cancel(), this.integrationChecks.cancel()]);
  }
  async reconcileOnStartup(): Promise<void> {
    await this.rosterService.reconcileOnStartup();
    this.experience.reconcilePendingMirrors();
    this.roster.flushMirrorIfNeeded();
    for (const task of this.store.listTasks(false)) {
      if (task.status !== 'active' && task.status !== 'paused') continue;
      if (isLeadFullAccess(this.store, task.id)) this.gates.syncDecisionOwnership(task.id);
      this.gates.restoreAskTimeouts(task.id);
    }
  }
  ensureSessionHandle(seat: Seat) { return this.sessions.ensureHandle(seat); }

  probeBackends() { return this.sessions.probeBackends(); }
  listTasks(opts: { query?: string; includeArchived?: boolean } = {}) { return this.rosterService.listTasks(opts); }
  createTask(params: { title?: string; projectDir: AbsPath | null; lead: ModelRef; permission: PermissionProfile }) { return this.rosterService.createTask(params); }
  renameTask(taskId: TaskId, title: string) { return this.rosterService.renameTask(taskId, title); }
  archiveTask(taskId: TaskId) { this.assertNotRewinding(taskId); return this.rosterService.archiveTask(taskId); }

  getTurnCheckpoint(params: CommandParams<'checkpoint/get'>) { return this.checkpoints.get(params); }

  rollbackTurn(params: CommandParams<'checkpoint/rollback'>) {
    this.assertNotRewinding(params.taskId);
    const seat = this.checkpoints.rollbackSeat(params);
    if (this.checkpoints.isTaskCheckpoint(params)) return this.rollbackTask(params);
    return this.wtFlow.track(seat.taskId, () => this.sessions.withCheckpointRollback(seat, () =>
      this.checkpoints.rollback(params, seat, () => this.sessions.dropSeatSession(seat))));
  }

  private assertNotRewinding(taskId: TaskId): void {
    if (this.rewinding.has(taskId)) throw new KernelError('conflict', '任务正在回退，请稍后重试');
  }

  private async trackTaskMutation<T>(taskId: TaskId, apply: () => Promise<T>): Promise<T> {
    this.assertNotRewinding(taskId);
    return this.wtFlow.trackOperation(taskId, apply);
  }

  private async rollbackTask(params: CommandParams<'checkpoint/rollback'>) {
    const { taskId } = params;
    this.rewinding.add(taskId);
    try {
      const result = await this.checkpoints.rollbackTask(params, async () => {
        const seats = this.store.listSeats(taskId);
        for (const seat of seats) this.mailbox.cancelSteer(seat.id);
        for (const turn of this.turns.cancelPendingStartupTurns(taskId)) {
          this.mailbox.clearSteerLock(turn.seatId);
          this.store.setDeliveryState(taskId, turn.seatId, turn.deliveredSeqs, 'unknown_outcome', this.ctx.now());
          this.store.updateSeat(taskId, turn.seatId, { runtime: 'idle' });
          this.ctx.emit('seat/updated', { seat: this.store.getSeat(taskId, turn.seatId)! });
        }
        await Promise.all([
          ...seats.map((seat) => this.sessions.stopForTaskRollback(seat)),
          this.wtFlow.settled(taskId),
        ]);
        await Promise.all([
          ...this.store.listSeats(taskId).map((seat) => this.sessions.stopForTaskRollback(seat)),
          this.reviewChecks.cancel(taskId),
          this.integrationChecks.cancel(taskId),
        ]);
      }, (seat) => this.rosterService.dismissSeat(taskId, seat.id, true, { cascadeWorkspaceRoster: false }), async () => {
        const origin = forkOrigin(this.store, taskId);
        if (!origin || origin.isolatedWorktree === false || this.store.worktree(taskId, null)) return;
        const worktree = await this.worktrees.ensureIntegration(taskId);
        if (!worktree) throw new KernelError('conflict', '分叉任务的独立工作树已不可用');
        this.ctx.emit('worktree/updated', { worktree });
      });
      for (const seat of this.store.listSeats(taskId)) this.gates.resolveQuotaGatesOfSeat(taskId, seat.id, 'superseded');
      return result;
    } finally {
      this.rewinding.delete(taskId);
      this.ctx.drainQueue();
    }
  }

  async forkTurn(params: CommandParams<'checkpoint/fork'>) {
    const { checkpoint, origin, source, projectDir, repo } = await this.checkpoints.forkSource(params);
    const task = this.store.getTask(source.taskId)!;
    const lead = this.store.getSeat(task.id, task.leadSeatId)!;
    return this.rosterService.createTask({
      title: `${task.title} · 分叉 #${source.seq}`, projectDir, lead: lead.model, permission: lead.permission,
    }, { checkpoint, origin, repo });
  }

  getTaskSnapshot(taskId: TaskId): TaskSnapshot {
    const task = this.store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    return {
      task, seats: this.store.listSeats(taskId), sessions: this.store.sessionsOfTask(taskId),
      pendingApprovals: this.store.pendingApprovals(taskId).map(withSessionHints), worktrees: this.store.worktrees(taskId),
      headSeq: this.store.headSeq(taskId), activeTurns: this.turns.snapshots(taskId), queue: this.store.listQueued(taskId),
      pendingDecisionGates: this.gates.pending(taskId, 'user'),
      pendingTalentGates: this.store.pendingGates(taskId, ['field_record_batch', 'profile_update_proposal']),
      seatAssignments: this.deliveries.seatAssignments(taskId),
      idleRosterSeatIds: this.rosterService.idleRosterSeatIds(task),
    };
  }

  boardPage(taskId: TaskId, beforeSeq: BoardSeq | undefined, limit: number) {
    if (!this.store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    return this.store.page(taskId, beforeSeq, Math.min(Math.max(limit, 1), 200));
  }
  search(query: string, limit = 50) { return this.store.search(query, Math.min(Math.max(limit, 1), 200)); }

  mentionCandidates(taskId: TaskId) { return this.rosterService.mentionCandidates(taskId); }
  workspaceMentionCandidates(projectDir: AbsPath) { return this.rosterService.workspaceMentionCandidates(projectDir); }
  previewRoute(draft: ComposerDraft) { return this.mailbox.previewRoute(draft); }
  sendMessage(params: ComposerDraft & { clientMessageId: string }) { this.assertNotRewinding(params.taskId); return this.mailbox.sendMessage(params); }
  listQueue(taskId: TaskId) { return this.mailbox.listQueue(taskId); }
  updateQueued(params: { taskId: TaskId; queueId: QueuedMessageId; text: string; mentions: DraftMention[]; attachments?: DraftAttachment[] }) { this.assertNotRewinding(params.taskId); return this.mailbox.updateQueued(params); }
  removeQueued(taskId: TaskId, queueId: QueuedMessageId) { this.assertNotRewinding(taskId); return this.mailbox.removeQueued(taskId, queueId); }
  sendQueuedNow(taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt') { return this.trackTaskMutation(taskId, () => this.mailbox.sendQueuedNow(taskId, queueId, strategy)); }
  checkStall(taskId: TaskId) { this.mailbox.checkStall(taskId); }
  drainQueue() { this.mailbox.drainQueue(); }

  proposeStaffing(taskId: TaskId, callerSeatId: SeatId, rationale: string | undefined, rows: StaffingRow[]) { this.assertNotRewinding(taskId); return this.rosterService.proposeStaffing(taskId, callerSeatId, rationale, rows); }
  decideStaffing(params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] }) { return this.trackTaskMutation(params.taskId, () => this.rosterService.decideStaffing(params)); }
  dismissSeat(taskId: TaskId, seatId: SeatId, discardUnmergedWork: boolean, options?: { cascadeWorkspaceRoster?: boolean }) {
    return this.trackTaskMutation(taskId, () => this.rosterService.dismissSeat(taskId, seatId, discardUnmergedWork, {
      ...options, preserveWorkspaceRoster: options?.cascadeWorkspaceRoster === false,
    }));
  }
  clearIdleRoster(taskId: TaskId, seatIds: SeatId[]) {
    return this.trackTaskMutation(taskId, () => this.rosterService.clearIdleRoster(taskId, seatIds));
  }
  renameSeat(taskId: TaskId, seatId: SeatId, handle: string) { return this.trackTaskMutation(taskId, () => this.rosterService.renameSeat(taskId, seatId, handle)); }
  retrySeat(taskId: TaskId, seatId: SeatId) { return this.trackTaskMutation(taskId, () => this.rosterService.retrySeat(taskId, seatId)); }
  setSeatModel(taskId: TaskId, seatId: SeatId, model: ModelRef) { return this.trackTaskMutation(taskId, () => this.sessions.setSeatModel(taskId, seatId, model)); }
  async setSeatPermission(taskId: TaskId, seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean) {
    const wasLeadFullAccess = isLeadFullAccess(this.store, taskId);
    return this.trackTaskMutation(taskId, async () => {
      const seat = await this.sessions.setSeatPermission(taskId, seatId, permission, confirmFullAccess);
      if (wasLeadFullAccess !== isLeadFullAccess(this.store, taskId)) this.gates.syncDecisionOwnership(taskId, true);
      return seat;
    });
  }
  getPermissionSettings() { return this.sessions.getPermissionSettings(); }
  setPermissionSettings(patch: PermissionSettingsPatch) { return this.sessions.setPermissionSettings(patch); }
  testAiAutoApproval(candidateKey?: string) { return this.sessions.testAiAutoApproval(candidateKey); }
  getHiringModelSettings() { return this.sessions.getHiringModelSettings(); }
  setHiringModelSettings(settings: HiringModelSettings) { return this.sessions.setHiringModelSettings(settings); }
  getSubscriptionTiers() { return this.sessions.getSubscriptionTiers(); }
  setSubscriptionTiers(settings: SubscriptionTierSettings) { return this.sessions.setSubscriptionTiers(settings); }
  getConcurrencySettings() { return this.mailbox.getConcurrencySettings(); }
  setConcurrencySettings(patch: Partial<ConcurrencySettings>) { return this.mailbox.setConcurrencySettings(patch); }
  interruptSession(taskId: TaskId, seatId: SeatId) { return this.sessions.interruptSession(taskId, seatId); }
  compactSession(taskId: TaskId, seatId: SeatId) { return this.trackTaskMutation(taskId, () => this.sessions.compactSession(taskId, seatId)); }
  resetSeatSession(taskId: TaskId, seatId: SeatId) { return this.trackTaskMutation(taskId, () => this.sessions.resetSeatSession(taskId, seatId)); }
  respondApproval(approvalId: ApprovalId, decision: ApprovalDecision) { return this.approvals.respond(approvalId, decision); }
  async respondApprovalBatch(approvalIds: ApprovalId[], decision: ApprovalDecision) { return { results: await this.approvals.respondBatch(approvalIds, decision) }; }
  listTaskAllowlist(taskId: TaskId) { return this.approvals.listTaskAllowlist(taskId); }
  revokeTaskAllow(taskId: TaskId, seatId: SeatId, pattern: string) { return this.approvals.revokeTaskAllow(taskId, seatId, pattern); }

  decideQuotaBlocked(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' }) { this.assertNotRewinding(params.taskId); return this.gates.decideQuotaBlocked(params); }
  answerAskUser(params: AnswerAskUserParams) { this.assertNotRewinding(params.taskId); return this.gates.answerAskUser(params); }
  pauseAskUserTimeout(params: { taskId: TaskId; gateSeq: BoardSeq }) { return this.gates.pauseAskUserTimeout(params); }
  cancelAskUser(params: { taskId: TaskId; gateSeq: BoardSeq }) { this.assertNotRewinding(params.taskId); return this.trackTaskMutation(params.taskId, () => this.gates.cancelAskUser(params)); }
  decideReviewEscalation(params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision }) { return this.trackTaskMutation(params.taskId, () => this.assignments.decideEscalation(params)); }
  mergePreview(taskId: TaskId) { return this.assignments.mergePreview(taskId); }
  mergeCheck(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) { this.assertNotRewinding(taskId); return this.integrationChecks.start(taskId, expectedTargetHead, expectedCandidateSha); }
  mergeApply(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) { return this.trackTaskMutation(taskId, () => this.assignments.mergeApply(taskId, expectedTargetHead, expectedCandidateSha)); }
  listDeliveries(taskId: TaskId) { return this.deliveries.list(taskId); }
  deliveryDiff(taskId: TaskId, assignmentId: AssignmentId) { return this.deliveries.diff(taskId, assignmentId); }
  listWorkspaceFiles(projectDir: AbsPath, limit?: number) { return listWorkspaceFiles(projectDir, limit); }
  getGitStatus(projectDir: AbsPath) { return getGitWorkspaceStatus(projectDir); }
  commitWorkspace(projectDir: AbsPath, message: string, paths?: string[]) { return commitWorkspace(projectDir, message, paths); }
  revertWorkspaceFile(projectDir: AbsPath, relPath: string) { return revertWorkspaceFile(projectDir, relPath); }
  // ---- 终端与源码管理 ----
  openTerminal(p: { taskId: TaskId; seatId?: SeatId | null; cols?: number; rows?: number }) {
    const task = this.store.getTask(p.taskId);
    if (!task) throw new KernelError('not_found', `任务不存在：${p.taskId}`);
    if (task.status === 'archived') throw new KernelError('conflict', '任务已归档（只读），不能打开终端');
    const seatId = p.seatId ?? null;
    if (seatId && !this.store.getSeat(p.taskId, seatId)) throw new KernelError('not_found', `成员不存在：${seatId}`);
    const cwd = (seatId ? this.store.worktree(p.taskId, seatId)?.path : null) ?? this.store.worktree(p.taskId, null)?.path ?? task.projectDir;
    if (!cwd) throw new KernelError('bad_request', '该任务没有绑定项目目录，无法打开终端');
    return this.terminals.open({ taskId: p.taskId, seatId, cwd, cols: p.cols, rows: p.rows });
  }
  gitPush(projectDir: AbsPath, remote?: string) { return gitPush(projectDir, remote); }
  gitPrCreate(projectDir: AbsPath, p: { title: string; body?: string; base?: string; draft?: boolean }) { return ghPrCreate(projectDir, p); }
  gitChecks(projectDir: AbsPath) { return ghChecks(projectDir); }
  listSlashCommands(projectDir?: AbsPath | null, backend?: BackendKind) { return this.sessions.listSlashCommands(projectDir, backend); }
  refreshQuota(backend?: BackendKind) { return this.sessions.refreshQuota(backend); }
  listModels(backend?: BackendKind) { return this.sessions.listModels(backend); }
  listTalent() { return this.rosterService.listTalent(); }
  listFieldRecords(params?: FieldRecordListParams) { return this.talent.listFieldRecords(params ?? {}); }
  confirmFieldRecord(id: FieldRecordId, edits?: Partial<{ summary: string }>) { return this.talent.confirmFieldRecord(id, edits); }
  decideFieldRecordBatch(p: { taskId: TaskId; gateSeq: BoardSeq; decision?: FieldRecordBatchDecision; items?: FieldRecordBatchItemDecision[]; expectedDrafts?: ExpectedFieldRecordDraft[] }) { return this.talent.decideFieldRecordBatch(p); }
  revokeFieldRecords(p: { recordIds?: FieldRecordId[]; taskId?: TaskId; reason?: string }) { return this.talent.revokeFieldRecords(p ?? {}); }
  userCreateFieldRecord(p: { taskId: TaskId; seatId: SeatId; summary: string; roleCategory?: RoleCategory; confounders?: FieldRecordConfounder[]; segmentId?: string }) { return this.talent.userCreateFieldRecord(p); }
  listTalentProfiles() { return this.talent.listProfiles(); }
  getTalentProfile(profileKey: string) { return this.talent.getProfile(profileKey); }
  decideProfileProposal(p: { taskId: TaskId; gateSeq: BoardSeq; decision: 'approve' | 'reject' }) { return this.talent.decideProfileProposal(p); }
  rollbackProfileRevision(p: { profileKey: string; rev: number }) { return this.talent.rollbackProfileRevision(p); }
  resolveRosterMirrorConflict(strategy: 'overwrite' | 'import') { return this.talent.resolveMirrorConflict(strategy); }

  listExperiences(p: ExperienceListParams) { return this.experience.list(p); }
  getExperience(id: ExperienceId) { return this.experience.get(id); }
  createExperience(p: ExperienceCreateParams) { return this.experience.create(p); }
  updateExperience(id: ExperienceId, patch: ExperienceUpdatePatch) { return this.experience.update(id, patch); }
  setExperiencePinned(id: ExperienceId, pinned: boolean) { return this.experience.setPinned(id, pinned); }
  setExperienceStatus(id: ExperienceId, status: ExperienceStatus) { return this.experience.setStatus(id, status); }
  deleteExperience(id: ExperienceId) { return this.experience.delete(id); }
  promoteExperience(id: ExperienceId) { return this.experience.promote(id); }
  undoExperience(taskId: TaskId, seq: BoardSeq) { return this.experience.undoBoardEvent(taskId, seq); }
  cleanupExperiences(p: ExperienceCleanupParams) { return this.experience.cleanup(p); }
  exportExperiences(p: ExperienceExportParams) { return this.experience.exportToWorkspace(p); }

  private requireLeadFullAccess(seat: Seat): void {
    const task = this.store.getTask(seat.taskId);
    if (task?.leadSeatId !== seat.id || seat.permission !== 'full_access' || (task.status !== 'active' && task.status !== 'paused')) {
      throw new KernelError('bad_request', '只有开启完全放行的任务主控可以执行此操作');
    }
  }

  private resolveDecision(seat: Seat, args: Record<string, unknown>) {
    this.requireLeadFullAccess(seat);
    const taskId = seat.taskId;
    const gateSeq = args.gateSeq as BoardSeq;
    if (!Number.isSafeInteger(gateSeq) || gateSeq < 1) throw new KernelError('bad_request', '请提供有效的 gateSeq');
    const gate = this.store.getEvent(taskId, gateSeq);
    const payload = gate?.payload as (DecisionOwner & { type?: string }) | null;
    if (gate?.kind !== 'gate' || payload?.decisionOwner !== 'lead') throw new KernelError('not_found', '该事项未交给主控裁决');
    const decision = args.decision;
    switch (payload.type) {
      case 'staffing_proposal':
        if (decision === 'approve' || decision === 'reject') return this.rosterService.decideStaffing({ taskId, proposalSeq: gateSeq, decision }, 'lead');
        break;
      case 'ask_user':
        if (decision === 'answer') return this.gates.answerAskUser({
          taskId, gateSeq, answer: typeof args.answer === 'string' ? args.answer : '', selectedOption: typeof args.selectedOption === 'string' ? args.selectedOption : null,
          ...(Array.isArray(args.answers) ? { answers: args.answers as AnswerAskUserParams['answers'] } : {}),
        }, 'lead');
        break;
      case 'review_escalation':
        if (decision === 'reopen' || decision === 'waive') {
          const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
          if (!rationale) throw new KernelError('bad_request', '请写明主控裁决理由（rationale）');
          return this.assignments.decideEscalation({ taskId, gateSeq, decision }, rationale);
        }
        break;
      case 'quota_blocked':
        if (decision === 'wait') return this.gates.decideQuotaBlocked({ taskId, gateSeq, decision }, 'lead');
        break;
    }
    throw new KernelError('bad_request', '此决策不适用于当前事项');
  }

  /** Runs a swarm tool inside the caller's turn so the events it writes for that seat carry the turn id. */
  handleMcpTool(ctx: McpCallerContext, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const invoke = () => {
      const turn = this.turns.get(ctx.seatId);
      if (!turn || turn.taskId !== ctx.taskId) return this.dispatchMcpTool(ctx, toolName, args);
      return toolTurnScope.run(
        { taskId: ctx.taskId, seatId: ctx.seatId, currentTurnId: () => (this.turns.isCurrent(ctx.seatId, turn) ? turn.turnId : null), segmentId: turn.segmentId, model: turn.model },
        () => this.dispatchMcpTool(ctx, toolName, args),
      );
    };
    return this.trackTaskMutation(ctx.taskId, invoke);
  }

  private async dispatchMcpTool(ctx: McpCallerContext, toolName: string, args: Record<string, unknown>): Promise<unknown> {
    const { taskId, seatId, role } = ctx;
    const seat = this.store.getSeat(taskId, seatId);
    if (!seat || seat.lifecycle !== 'active') throw new KernelError('conflict', 'seat is no longer active in this task');
    switch (toolName) {
      case 'board_post': return this.mailbox.boardPost(taskId, seat, args);
      case 'board_read': return this.mailbox.boardRead(taskId, seat, args);
      case 'handoff': return this.mailbox.handoff(taskId, seat, args);
      case 'prepare_delivery_check': return this.assignments.prepareDeliveryCheck(taskId, seat, args);
      case 'submit_for_review': return this.assignments.submitForReview(taskId, seat, args);
      case 'run_review_check': return this.reviewChecks.request(taskId, seat, args);
      case 'review_verdict': return this.assignments.reviewVerdict(taskId, seat, args);
      case 'dispute': return this.assignments.dispute(taskId, seat, args);
      case 'ask_user': return this.gates.askUser(taskId, seat, args);
      case 'request_staff': return this.rosterService.requestStaff(taskId, seat, args);
      case 'report_done': return this.assignments.reportDone(taskId, seat, args);
      case 'submit_brainstorm': return this.brainstorm.submit(taskId, seat, args);
      case 'experience_search': return this.experience.mcpSearch(taskId, seat, args);
      case 'experience_get': return this.experience.mcpGet(taskId, seat, args);
      case 'experience_record': return this.experience.mcpRecord(taskId, seat, args);
      case 'experience_promote': assertLead(role); return this.experience.mcpPromote(taskId, seat, args);
      case 'seat_context': assertLead(seat.role); return this.sessions.mcpSeatContext(taskId, args);
      case 'rollback_seat': {
        assertLead(seat.role);
        if (args.mode !== 'keep_changes' && args.mode !== 'restore_files') throw new KernelError('bad_request', '请选择成员回退方式');
        const target = this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? ''));
        return this.rollbackTurn({ ...await this.checkpoints.memberTarget(taskId, target, args.turnSeq, 'before'), mode: args.mode, confirmed: true });
      }
      case 'fork_seat': {
        assertLead(seat.role);
        const phase = args.phase ?? 'after';
        if (phase !== 'before' && phase !== 'after') throw new KernelError('bad_request', '请选择成员回合开始前或结束后的检查点');
        const target = this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? ''));
        return this.forkTurn({ ...await this.checkpoints.memberTarget(taskId, target, args.turnSeq, phase), phase });
      }
      case 'set_task_contract': assertLead(role); return this.assignments.setTaskContract(taskId, args);
      case 'propose_staffing': {
        assertLead(seat.role);
        const rows = (args.rows ?? []) as StaffingRow[];
        const hiring = this.sessions.getHiringModelSettings();
        const hasDisabled = Array.isArray(rows) && rows.some((r) => {
          const m = r?.model;
          return m && typeof m.backend === 'string' && typeof m.modelId === 'string'
            && isHiringModelDisabled(hiring, m.backend as BackendKind, m.modelId.trim());
        });
        const availableModels = hasDisabled ? await this.sessions.listModels() : undefined;
        const proposal = this.rosterService.proposeStaffing(
          taskId,
          seatId,
          typeof args.rationale === 'string' ? args.rationale : undefined,
          rows,
          availableModels,
        );
        return isLeadFullAccess(this.store, taskId)
          ? { ...await this.rosterService.decideStaffing({ taskId, proposalSeq: proposal.proposalSeq, decision: 'approve' }, 'lead'), proposalSeq: proposal.proposalSeq }
          : proposal;
      }
      case 'pending_decisions': this.requireLeadFullAccess(seat); return this.gates.pending(taskId, 'lead');
      case 'resolve_decision': return this.resolveDecision(seat, args);
      case 'resume_collaboration': this.requireLeadFullAccess(seat); return this.mailbox.resumeCollaboration(taskId);
      case 'retry_seat': {
        this.requireLeadFullAccess(seat);
        const handle = String(args.seatHandle ?? '').trim().replace(/^@/, '');
        const target = this.store.getSeat(taskId, handle as SeatId) ?? this.store.seatByHandle(taskId, handle);
        if (!target || target.role !== 'member') throw new KernelError('not_found', '任务中没有该成员');
        return this.rosterService.retrySeat(taskId, target.id);
      }
      case 'assign': assertLead(role); return this.assignments.assign(taskId, seat, args);
      case 'dismiss': assertLead(role); return this.rosterService.mcpDismiss(taskId, args);
      case 'rename_seat': assertLead(role); return this.rosterService.mcpRenameSeat(taskId, args);
      case 'start_brainstorm': assertLead(role); return this.brainstorm.start(taskId, seat, args);
      case 'arbitrate_review': assertLead(role); return this.assignments.arbitrateReview(taskId, seat, args);
      case 'accept_and_merge': assertLead(role); return this.assignments.acceptAndMerge(taskId, seat, args);
      case 'run_integration_checks': assertLead(role); return this.integrationChecks.runInWorktree(taskId, args);
      case 'switch_model': assertLead(role); return this.sessions.switchModel(taskId, args);
      case 'check_resources': assertLead(role); assertLead(seat.role); return this.talent.attachProfiles(await this.sessions.mcpCheckResources(taskId, args), args.includeProfiles !== false);
      case 'draft_field_record': assertLead(role); assertLead(seat.role); return this.talent.draftFieldRecord(taskId, seat, args);
      case 'submit_field_records': assertLead(role); assertLead(seat.role); return this.talent.submitFieldRecords(taskId, seat, args);
      case 'revoke_field_records': assertLead(role); assertLead(seat.role); return this.talent.mcpRevokeFieldRecords(taskId, seat, args);
      case 'propose_profile_update': assertLead(role); assertLead(seat.role); return this.talent.proposeProfileUpdate(taskId, seat, args);
      case 'talent_profile_get': assertLead(role); assertLead(seat.role); return this.talent.mcpProfileGet(args);
      case 'sync_worktree': assertLead(role); return this.assignments.syncWorktree(taskId, args);
      default: throw new KernelError('bad_request', `unknown MCP tool: ${toolName}`);
    }
  }
}
