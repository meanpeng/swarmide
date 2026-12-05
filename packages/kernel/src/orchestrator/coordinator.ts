import os from 'node:os';
import path from 'node:path';
import type {
  AbsPath, ApprovalDecision, ApprovalId, AssignmentId, BackendKind, BoardSeq, CommandParams, ComposerDraft,
  DraftAttachment, DraftMention, EventName, ExperienceCleanupParams, ExperienceCreateParams,
  ExperienceExportParams, ExperienceId, ExperienceListParams, ExperienceStatus, ExperienceUpdatePatch,
  DecisionOwner, FieldRecordId, ModelRef, PermissionProfile, PermissionSettingsPatch, QueuedMessageId,
  ReviewEscalationDecision, RpcEvents, Seat, SeatId, StaffingRow, TaskId, TaskSnapshot,
} from '@swarmide/shared';
import type { KernelAdapter } from '../adapters/types';
import type { Store } from '../db/store';
import { KernelError } from '../errors';
import { ExperienceService } from '../experience/service';
import type { McpCallerContext, SwarmMcpServer } from '../mcp/server';
import type { RosterSync } from '../roster/roster';
import { Emitter } from '../util/emitter';
import type { WorktreeManager } from '../worktree/manager';
import { TerminalManager } from '../terminal/manager';
import { ghChecks, ghPrCreate, gitPush } from '../worktree/remote';
import { commitWorkspace, getGitWorkspaceStatus, listWorkspaceFiles, revertWorkspaceFile } from '../worktree/workspace';
import { ApprovalDesk } from './approvals';
import { AssignmentFlow } from './assignment-flow';
import { AutoApprovalLedger } from './auto-approval-ledger';
import { BlindBrainstorm } from './brainstorm';
import { TurnCheckpoints } from './checkpoints';
import { assertLead, isLeadFullAccess, type OrchestratorContext, resolveActiveSeat } from './context';
import type { AiCommandReviewer } from './decision-reviewer';
import { DeliveryReader } from './deliveries';
import { DecisionGates } from './gates';
import { IntegrationChecks } from './integration-checks';
import { MailboxScheduler } from './mailbox-scheduler';
import { withSessionHints } from './policy';
import { ReviewChecks } from './review-checks';
import { RosterService } from './roster-service';
import { SessionPool } from './session-pool';
import { TurnStream } from './turn-stream';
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
  readonly experience: ExperienceService;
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
    this.gates = new DecisionGates(this.ctx, this.turns, (tid, sid) => this.rosterService.retrySeat(tid, sid));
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
    });
    this.sessions = new SessionPool(this.ctx, {
      turns: this.turns, checkpoints: this.checkpoints, approvals: this.approvals, gates: this.gates, wtFlow: this.wtFlow, ledger, roster,
      experience: this.experience, maxCrashRestarts: opts.maxCrashRestarts ?? 3,
      clearSteerLock: (sid) => this.mailbox.clearSteerLock(sid),
      checkStall: (tid) => this.mailbox.checkStall(tid),
      retrySeat: (tid, sid) => this.rosterService.retrySeat(tid, sid),
    }, mcpServer);
    this.reviewChecks = new ReviewChecks(this.ctx);
    this.integrationChecks = new IntegrationChecks(this.ctx);
    this.assignments = new AssignmentFlow(this.ctx, {
      turns: this.turns, deliveries: this.deliveries, gates: this.gates, wtFlow: this.wtFlow, brainstorm: this.brainstorm,
      integrationChecks: this.integrationChecks, experience: this.experience,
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
    for (const task of this.store.listTasks(false)) {
      if ((task.status === 'active' || task.status === 'paused') && isLeadFullAccess(this.store, task.id)) this.gates.syncDecisionOwnership(task.id);
    }
  }
  ensureSessionHandle(seat: Seat) { return this.sessions.ensureHandle(seat); }

  probeBackends() { return this.sessions.probeBackends(); }
  listTasks(opts: { query?: string; includeArchived?: boolean } = {}) { return this.rosterService.listTasks(opts); }
  createTask(params: { title?: string; projectDir: AbsPath | null; lead: ModelRef; permission: PermissionProfile }) { return this.rosterService.createTask(params); }
  renameTask(taskId: TaskId, title: string) { return this.rosterService.renameTask(taskId, title); }
  archiveTask(taskId: TaskId) { return this.rosterService.archiveTask(taskId); }

  getTurnCheckpoint(params: CommandParams<'checkpoint/get'>) { return this.checkpoints.get(params); }

  rollbackTurn(params: CommandParams<'checkpoint/rollback'>) {
    const seat = this.checkpoints.rollbackSeat(params);
    return this.wtFlow.track(seat.taskId, () => this.sessions.withCheckpointRollback(seat, () =>
      this.checkpoints.rollback(params, seat, () => this.sessions.dropSeatSession(seat))));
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
      pendingDecisionGates: this.gates.pending(taskId, 'user'), seatAssignments: this.deliveries.seatAssignments(taskId),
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
  sendMessage(params: ComposerDraft & { clientMessageId: string }) { return this.mailbox.sendMessage(params); }
  listQueue(taskId: TaskId) { return this.mailbox.listQueue(taskId); }
  updateQueued(params: { taskId: TaskId; queueId: QueuedMessageId; text: string; mentions: DraftMention[]; attachments?: DraftAttachment[] }) { return this.mailbox.updateQueued(params); }
  removeQueued(taskId: TaskId, queueId: QueuedMessageId) { return this.mailbox.removeQueued(taskId, queueId); }
  sendQueuedNow(taskId: TaskId, queueId: QueuedMessageId, strategy?: 'steer' | 'interrupt') { return this.mailbox.sendQueuedNow(taskId, queueId, strategy); }
  checkStall(taskId: TaskId) { this.mailbox.checkStall(taskId); }
  drainQueue() { this.mailbox.drainQueue(); }

  proposeStaffing(taskId: TaskId, callerSeatId: SeatId, rationale: string | undefined, rows: StaffingRow[]) { return this.rosterService.proposeStaffing(taskId, callerSeatId, rationale, rows); }
  decideStaffing(params: { taskId: TaskId; proposalSeq: BoardSeq; decision: 'approve' | 'reject'; rows?: StaffingRow[] }) { return this.rosterService.decideStaffing(params); }
  dismissSeat(taskId: TaskId, seatId: SeatId, discardUnmergedWork: boolean) { return this.rosterService.dismissSeat(taskId, seatId, discardUnmergedWork); }
  renameSeat(taskId: TaskId, seatId: SeatId, handle: string) { return this.rosterService.renameSeat(taskId, seatId, handle); }
  retrySeat(taskId: TaskId, seatId: SeatId) { return this.rosterService.retrySeat(taskId, seatId); }
  setSeatModel(taskId: TaskId, seatId: SeatId, model: ModelRef) { return this.sessions.setSeatModel(taskId, seatId, model); }
  async setSeatPermission(taskId: TaskId, seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean) {
    const wasLeadFullAccess = isLeadFullAccess(this.store, taskId);
    const seat = await this.sessions.setSeatPermission(taskId, seatId, permission, confirmFullAccess);
    if (wasLeadFullAccess !== isLeadFullAccess(this.store, taskId)) this.gates.syncDecisionOwnership(taskId, true);
    return seat;
  }
  getPermissionSettings() { return this.sessions.getPermissionSettings(); }
  setPermissionSettings(patch: PermissionSettingsPatch) { return this.sessions.setPermissionSettings(patch); }
  testAiAutoApproval(candidateKey?: string) { return this.sessions.testAiAutoApproval(candidateKey); }
  interruptSession(taskId: TaskId, seatId: SeatId) { return this.sessions.interruptSession(taskId, seatId); }
  compactSession(taskId: TaskId, seatId: SeatId) { return this.sessions.compactSession(taskId, seatId); }
  resetSeatSession(taskId: TaskId, seatId: SeatId) { return this.sessions.resetSeatSession(taskId, seatId); }
  respondApproval(approvalId: ApprovalId, decision: ApprovalDecision) { return this.approvals.respond(approvalId, decision); }
  async respondApprovalBatch(approvalIds: ApprovalId[], decision: ApprovalDecision) { return { results: await this.approvals.respondBatch(approvalIds, decision) }; }
  listTaskAllowlist(taskId: TaskId) { return this.approvals.listTaskAllowlist(taskId); }
  revokeTaskAllow(taskId: TaskId, seatId: SeatId, pattern: string) { return this.approvals.revokeTaskAllow(taskId, seatId, pattern); }

  decideQuotaBlocked(params: { taskId: TaskId; gateSeq: BoardSeq; decision: 'wait' }) { return this.gates.decideQuotaBlocked(params); }
  answerAskUser(params: { taskId: TaskId; gateSeq: BoardSeq; answer: string; selectedOption?: string | null }) { return this.gates.answerAskUser(params); }
  decideReviewEscalation(params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision }) { return this.assignments.decideEscalation(params); }
  mergePreview(taskId: TaskId) { return this.assignments.mergePreview(taskId); }
  mergeCheck(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) { return this.integrationChecks.start(taskId, expectedTargetHead, expectedCandidateSha); }
  mergeApply(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string) { return this.assignments.mergeApply(taskId, expectedTargetHead, expectedCandidateSha); }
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
  listFieldRecords() { return this.rosterService.listFieldRecords(); }
  confirmFieldRecord(id: FieldRecordId, edits?: Partial<{ summary: string }>) { return this.rosterService.confirmFieldRecord(id, edits); }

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

  async handleMcpTool(ctx: McpCallerContext, toolName: string, args: Record<string, unknown>): Promise<unknown> {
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
      case 'set_task_contract': assertLead(role); return this.assignments.setTaskContract(taskId, args);
      case 'propose_staffing': {
        assertLead(seat.role);
        const proposal = this.rosterService.proposeStaffing(taskId, seatId, typeof args.rationale === 'string' ? args.rationale : undefined, (args.rows ?? []) as StaffingRow[]);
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
      case 'switch_model': assertLead(role); return this.sessions.switchModel(taskId, args);
      case 'check_resources': assertLead(role); return this.sessions.mcpCheckResources(taskId, args);
      case 'draft_field_record': assertLead(role); return this.rosterService.draftFieldRecord(taskId, seat, args);
      case 'sync_worktree': assertLead(role); return this.assignments.syncWorktree(taskId, args);
      default: throw new KernelError('bad_request', `unknown MCP tool: ${toolName}`);
    }
  }
}
