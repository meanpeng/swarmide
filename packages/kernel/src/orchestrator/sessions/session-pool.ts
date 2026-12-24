import type { SteerRequests } from '../mailbox/steer-requests';
import type {
  AbsPath,
  BackendKind,
  BackendModelList,
  BoardSeq,
  EngineCapabilities,
  EngineSessionId,
  HiringModelSettings,
  MemberId,
  ModelRef,
  PermissionProfile,
  PermissionSettings,
  PermissionSettingsPatch,
  QuotaSnapshot,
  RecoverySettings,
  Seat,
  SeatId,
  SessionHandle,
  SlashCommandItem,
  SubscriptionTierSettings,
  TaskId,
} from '@swarmide/shared';
import type { KernelAdapter } from '../../adapters/types';
import { KernelError } from '../../errors';
import type { ExperienceService } from '../../experience/service';
import type { McpArgs } from '../../mcp/schemas';
import type { SwarmMcpServer } from '../../mcp/server';
import { DisposableStore } from '../../util/disposable';
import type { ApprovalDesk } from '../approvals';
import type { AutoApprovalLedger } from '../auto-approval-ledger';
import type { TurnCheckpoints } from '../turns/checkpoints';
import {
  ALL_BACKENDS,
  effectiveSeatPermission,
  emitSession,
  RECOVERABLE_RUNTIMES,
  requireSeat,
  requeueStuckMail,
  summarizeSeatWorktree,
  type ActiveTurnState,
  type OrchestratorContext,
} from '../context';
import type { CodexAccounts } from './codex-accounts';
import type { CodexFailover } from './codex-failover';
import { EngineCatalog } from './engine-catalog';
import type { DecisionGates } from '../gates';
import { filterHiringModels, formatHiringModelDisabledError, isHiringModelDisabled } from './hiring-models';
import { clearHostInterruptBarrier, recordHostInterruptBarrier } from './host-interrupt-barriers';
import { compactCheckResourcesBackend, compactCheckResourcesSeat, compactCheckResourcesWorkspaceMember } from '../mcp-compact';
import { NormIngest } from './norm-ingest';
import type { SeatPlans } from '../seat-plans';
import { SessionLifecycle } from './session-lifecycle';
import { SessionSettings } from './session-settings';
import { TurnRunner } from '../turns/turn-runner';
import type { TurnStream } from '../turns/turn-stream';
import type { WorktreeFlow } from '../worktree-flow';

export interface SessionPoolDeps {
  readonly turns: TurnStream;
  readonly checkpoints: TurnCheckpoints;
  readonly approvals: ApprovalDesk;
  readonly gates: DecisionGates;
  readonly codexAccounts: CodexAccounts;
  readonly codexFailover: CodexFailover;
  readonly wtFlow: WorktreeFlow;
  readonly ledger: AutoApprovalLedger;
  readonly experience: ExperienceService;
  readonly seatPlans?: SeatPlans;
  readonly maxCrashRestarts: number;
  readonly steer: SteerRequests;
  checkStall(taskId: TaskId): void;
  liveActivityChanged(taskId: TaskId): void;
}

export class SessionPool {
  private readonly contextActions = new Set<SeatId>();
  private readonly awaitingApprovalInterrupted = new Set<SeatId>();
  private readonly subscriptions = new DisposableStore();
  private readonly catalog: EngineCatalog;
  private readonly sessions: SessionLifecycle;
  private readonly settings: SessionSettings;
  private readonly runner: TurnRunner;

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionPoolDeps,
    mcpServer: SwarmMcpServer | null = null,
  ) {
    this.catalog = new EngineCatalog(ctx, deps.codexAccounts);
    this.sessions = new SessionLifecycle(
      ctx,
      deps,
      this.catalog,
      {
        finishing: (id) => this.runner.finishing(id),
        markHostShutdown: (turn) => this.runner.markHostShutdown(turn),
        finishClosedTurn: (turn, seat, reason) => this.runner.finishClosedTurn(turn, seat, reason),
      },
      mcpServer,
    );
    this.settings = new SessionSettings(ctx, this.sessions, deps.turns);
    this.runner = new TurnRunner(ctx, deps, this.sessions);
    const ingest = new NormIngest(ctx, deps, this.sessions, this.runner);
    for (const adapter of Object.values(ctx.adapters)) {
      this.subscriptions.add(adapter.onEvent((ev) => ingest.onNormEvent(ev)));
      this.subscriptions.add(adapter.onControl((control) => ingest.onAdapterControl(control)));
    }
  }

  async shutdown(): Promise<void> {
    try {
      this.subscriptions.dispose();
    } finally {
      await this.runner.settleFinishes();
      await this.sessions.closeAll();
      await this.runner.settleFinishes();
      this.sessions.clearHandles();
      for (const turn of this.deps.turns.allActive()) this.runner.markHostShutdown(turn);
      this.deps.turns.clear();
      await Promise.all(Object.values(this.ctx.adapters).map((a) => a.shutdown().catch(() => undefined)));
    }
  }

  attachMcpServer(server: SwarmMcpServer): void {
    this.sessions.attachMcpServer(server);
  }
  revokeTaskMcp(taskId: TaskId): void {
    this.sessions.revokeTaskMcp(taskId);
  }
  revokeSeatMcp(seatId: SeatId): void {
    this.sessions.revokeSeatMcp(seatId);
  }
  getHandle(id: EngineSessionId): SessionHandle | undefined {
    return this.sessions.getHandle(id);
  }
  hasHandle(id: EngineSessionId): boolean {
    return this.sessions.hasHandle(id);
  }
  hasActiveContextAction(seatId: SeatId): boolean {
    return this.contextActions.has(seatId);
  }
  hasOpeningSession(seatId: SeatId): boolean {
    return this.sessions.hasOpeningSession(seatId);
  }
  hasBackgroundTasks(id: EngineSessionId): boolean {
    return this.sessions.backgroundTasks(id) > 0;
  }
  observedBackgroundTasks(id: EngineSessionId): number | null {
    return this.sessions.observedBackgroundTasks(id);
  }
  compactingSince(id: EngineSessionId): number | null {
    return this.sessions.compactions.since(id);
  }
  isTurnActive(id: EngineSessionId): boolean {
    return this.sessions.isTurnActive(id);
  }

  probeBackends(): Promise<EngineCapabilities[]> {
    return this.catalog.probeBackends();
  }
  refreshQuota(backend?: BackendKind): Promise<QuotaSnapshot[]> {
    return this.catalog.refreshQuota(backend);
  }
  listModels(backend?: BackendKind): Promise<BackendModelList[]> {
    return this.catalog.listModels(backend);
  }
  listSlashCommands(projectDir?: AbsPath | null, backend?: BackendKind): SlashCommandItem[] {
    return this.catalog.listSlashCommands(projectDir, backend);
  }

  getPermissionSettings(): PermissionSettings {
    return this.settings.getPermissionSettings();
  }
  setPermissionSettings(patch: PermissionSettingsPatch): Promise<PermissionSettings> {
    return this.settings.setPermissionSettings(patch);
  }
  testAiAutoApproval(candidateKey?: string) {
    return this.settings.testAiAutoApproval(candidateKey);
  }
  getHiringModelSettings(): HiringModelSettings {
    return this.settings.getHiringModelSettings();
  }
  setHiringModelSettings(settings: HiringModelSettings): HiringModelSettings {
    return this.settings.setHiringModelSettings(settings);
  }
  getSubscriptionTiers(): SubscriptionTierSettings {
    return this.settings.getSubscriptionTiers();
  }
  setSubscriptionTiers(settings: SubscriptionTierSettings): SubscriptionTierSettings {
    return this.settings.setSubscriptionTiers(settings);
  }
  getRecoverySettings(): RecoverySettings {
    return this.settings.getRecoverySettings();
  }
  setRecoverySettings(patch: Partial<RecoverySettings>): RecoverySettings {
    return this.settings.setRecoverySettings(patch);
  }
  wasAwaitingApprovalInterrupted(seatId: SeatId): boolean {
    return this.awaitingApprovalInterrupted.has(seatId);
  }
  setSeatPermission(taskId: TaskId, seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean): Promise<Seat> {
    return this.settings.setSeatPermission(taskId, seatId, permission, confirmFullAccess);
  }

  async interruptSession(taskId: TaskId, seatId: SeatId): Promise<{ ok: boolean }> {
    const res = await this.sessions.interruptSession(taskId, seatId);
    if (res.ok) this.runner.markUserInterrupted(seatId);
    return res;
  }
  interruptHandle(sessionId: EngineSessionId): Promise<boolean> {
    return this.sessions.interruptHandle(sessionId);
  }
  compactSession(taskId: TaskId, seatId: SeatId): Promise<{ mode: 'native' | 'summary_relay' }> {
    return this.sessions.compactSession(taskId, seatId);
  }
  resetSeatSession(taskId: TaskId, seatId: SeatId, requestedBy: 'user' | 'lead' = 'user'): Promise<{ ok: true }> {
    return this.sessions.resetSeatSession(taskId, seatId, requestedBy);
  }
  stopForTaskRollback(seat: Seat): Promise<void> {
    return this.sessions.stopForTaskRollback(seat);
  }
  dropSeatSession(seat: Seat, preparingTurn?: ActiveTurnState): Promise<void> {
    return this.sessions.dropSeatSession(seat, preparingTurn);
  }
  ensureHandle(seat: Seat, preparingTurn?: ActiveTurnState): Promise<{ handle: SessionHandle; relayContext: string | null }> {
    return this.sessions.ensureHandle(seat, preparingTurn);
  }
  closeSession(sessionId: EngineSessionId, preparingTurn?: ActiveTurnState): Promise<void> {
    return this.sessions.closeSession(sessionId, preparingTurn);
  }
  hasCancelledLaunch(seatId: SeatId): boolean {
    return this.runner.hasCancelledLaunch(seatId);
  }
  holdCancelledLaunch(turn: ActiveTurnState): void {
    this.runner.holdCancelledLaunch(turn);
  }
  executeTurn(seat: Seat, turn: ActiveTurnState): Promise<void> {
    return this.runner.executeTurn(seat, turn);
  }

  steerTarget(turn: ActiveTurnState): { adapter: KernelAdapter; handle: SessionHandle } | null {
    const adapter = this.ctx.adapters[turn.backend];
    const handle = turn.sessionId ? this.sessions.getHandle(turn.sessionId) : undefined;
    if (!handle || adapter.capabilities.steer !== 'native' || !adapter.isTurnActive(handle)) return null;
    const seat = this.ctx.store.tasks.getSeat(turn.taskId, turn.seatId);
    return seat &&
      (!this.sessions.sessionToolsCover(seat, handle.sessionId) || !this.sessions.sessionCharterMatches(seat, handle.sessionId))
      ? null
      : { adapter, handle };
  }

  reconcileDeadSessions(now: number): void {
    const { store } = this.ctx;
    store.tx(() => {
      for (const approval of store.workflow.pendingApprovals()) {
        if (!this.sessions.hasHandle(approval.sessionId)) store.workflow.decideApproval(approval.id, 'expired', null, now);
      }
      for (const session of store.runtime.openSessions()) {
        if (!this.sessions.hasHandle(session.id))
          store.runtime.updateSession(session.id, { state: session.state === 'starting' ? 'crashed' : 'closed', closedAt: now });
      }
      for (const seat of store.tasks.seatsWithInFlightState()) {
        if (seat.currentSessionId && this.sessions.hasHandle(seat.currentSessionId)) continue;
        if (seat.runtime === 'awaiting_approval') this.awaitingApprovalInterrupted.add(seat.id);
        const interrupted = seat.runtime === 'running' || seat.runtime === 'queued' || seat.runtime === 'awaiting_approval';
        const provisioning = seat.lifecycle === 'provisioning';
        if (interrupted || provisioning) {
          store.tasks.updateSeat(seat.taskId, seat.id, {
            ...(interrupted ? { runtime: 'idle' } : {}),
            ...(provisioning ? { lifecycle: 'failed_provisioning' } : {}),
            statusReason: 'host_crash',
          });
          if (interrupted && !provisioning) recordHostInterruptBarrier(store, seat.taskId, seat.id);
        }
        store.board.markDeliveredUnknown(seat.taskId, seat.id);
      }
    });
  }

  async setSeatModel(taskId: TaskId, seatId: SeatId, model: ModelRef, resumeReviews = false): Promise<Seat> {
    const { store } = this.ctx;
    const seat = requireSeat(store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    const wasBlocked = RECOVERABLE_RUNTIMES.has(seat.runtime);
    const handle = seat.currentSessionId ? this.sessions.getHandle(seat.currentSessionId) : undefined;
    const adapter = this.ctx.adapters[model.backend];
    let sessionClosed = false;

    if (handle && seat.model.backend === model.backend && adapter.capabilities.liveModelSwitch) {
      await adapter.setModel(handle, model.modelId, model.effort);
      store.runtime.updateSession(handle.sessionId, {
        model,
        ...(seat.model.modelId === model.modelId ? {} : { context: this.sessions.estimatedContext(model) }),
      });
      emitSession(this.ctx, handle.sessionId);
    } else if (seat.currentSessionId) {
      await this.closeSession(seat.currentSessionId);
      store.tasks.updateSeat(taskId, seatId, { currentSessionId: null });
      sessionClosed = true;
    }

    const latest = store.tasks.getSeat(taskId, seatId)!;
    store.tx(() => {
      if (wasBlocked) requeueStuckMail(store, taskId, seatId, this.ctx.now());
      store.tasks.switchModelSegment({ ...latest, model }, this.ctx.now());
      store.tasks.updateSeat(taskId, seatId, {
        model,
        runtime: wasBlocked || sessionClosed ? 'idle' : latest.runtime,
        statusReason: wasBlocked ? null : latest.statusReason,
      });
      if (wasBlocked) clearHostInterruptBarrier(store, seatId);
    });
    const updated = store.tasks.getSeat(taskId, seatId)!;
    this.ctx.emit('seat/updated', { seat: updated });
    if (wasBlocked) this.deps.gates.resolveQuotaGatesOfSeat(taskId, seatId, 'switched', model);
    if (updated.lifecycle === 'failed_provisioning') return updated;
    const resumedReviews = resumeReviews && this.resumePendingReviews(updated);
    const resumedWork = resumeReviews && (wasBlocked || sessionClosed) && (await this.resumePendingWork(updated));
    if (wasBlocked || sessionClosed || resumedReviews || resumedWork) this.ctx.drainQueue();
    return updated;
  }

  async switchModel(taskId: TaskId, args: McpArgs<'switch_model'>): Promise<Seat> {
    const target = this.ctx.resolveTargetSeat(taskId, args.seatHandle);
    const { backend } = args;
    const modelId = args.modelId.trim();
    if (!modelId) throw new KernelError('bad_request', 'valid backend and modelId are required');
    const hiring = this.getHiringModelSettings();
    if (isHiringModelDisabled(hiring, backend, modelId)) {
      const modelLists = await this.listModels();
      throw new KernelError('bad_request', formatHiringModelDisabledError(backend, modelId, modelLists, hiring));
    }
    return this.setSeatModel(taskId, target.id, { backend, modelId, effort: args.effort ?? null }, true);
  }

  private emitSeatHandoffs(seat: Seat, build: () => Array<{ body: string; refs: BoardSeq[]; payload: Record<string, unknown> }>): boolean {
    if (seat.lifecycle !== 'active' || this.ctx.isClosed()) return false;
    const { store } = this.ctx,
      { taskId } = seat;
    const events = store.tx(() =>
      build().map(({ body, refs, payload }) => {
        const event = store.board.appendEvent({
          taskId,
          kind: 'handoff',
          from: { kind: 'kernel' },
          body,
          refs,
          payload,
          createdAt: this.ctx.now(),
        });
        store.board.insertDelivery(taskId, event.seq, seat.id, 'handoff');
        return store.board.getEvent(taskId, event.seq)!;
      }),
    );
    for (const event of events) this.ctx.emit('board/appended', { event });
    return events.length > 0;
  }

  private resumePendingReviews(seat: Seat): boolean {
    const { store } = this.ctx,
      { taskId } = seat;
    return this.emitSeatHandoffs(seat, () =>
      store.workflow.assignmentsOf(taskId).flatMap((assignment) => {
        if (assignment.state !== 'in_review' || !assignment.checkerSeatIds.includes(seat.id)) return [];
        const { id: assignmentId, reviewRound: round, deliverySha } = assignment;
        if (store.workflow.verdicts(taskId, assignmentId, round).some((v) => v.checkerSeatId === seat.id && v.reviewedSha === deliverySha))
          return [];
        const request = store.board.reviewRoundEvents(taskId, assignmentId, round).findLast((event) => event.kind === 'review_request');
        if (!request) return [];
        return [
          {
            body: `模型已切换。请用 board_read 读取提审 #${request.seq} 并继续第 ${round} 轮审查（assignmentId=${assignmentId}）。`,
            refs: [request.seq],
            payload: { type: 'review_resume', assignmentId, round, deliverySha },
          },
        ];
      }),
    );
  }

  private async resumePendingWork(seat: Seat): Promise<boolean> {
    const { store } = this.ctx,
      { taskId } = seat;
    const wt = await summarizeSeatWorktree(store, taskId, seat.id);
    const wtHint = wt ? `当前${wt.summary}。` : '';
    return this.emitSeatHandoffs(seat, () =>
      store.workflow.assignmentsOf(taskId).flatMap((assignment) => {
        if (assignment.seatId !== seat.id || (assignment.state !== 'working' && assignment.state !== 'changes_requested')) return [];
        const { id: assignmentId, reviewRound: round, state } = assignment;
        const refs = store.board.assignmentEventRefs(taskId, assignmentId, round);
        const refNote = refs.length
          ? `请先用 board_read 读取相关记录（${refs.map((s) => `#${s}`).join('、')}）并核对工作树现状`
          : '请先核对工作树现状';
        const stageLabel = state === 'changes_requested' ? `第 ${round} 轮退回修复中` : '开发中';
        return [
          {
            body: `模型已切换接力。派工单（assignmentId=${assignmentId}，${stageLabel}）尚未完成。${wtHint}${refNote}，完成后调用 submit_for_review。`,
            refs,
            payload: {
              type: 'work_resume',
              assignmentId,
              round,
              state,
              ...(wt ? { worktreeDirty: wt.dirty, worktreeFiles: wt.files.slice(0, 10) } : {}),
            },
          },
        ];
      }),
    );
  }

  async mcpSeatContext(taskId: TaskId, args: McpArgs<'seat_context'>) {
    const { store } = this.ctx;
    const action = args.action;
    const target = args.seatHandle !== undefined ? this.ctx.resolveTargetSeat(taskId, args.seatHandle) : null;
    if (target?.role === 'lead') throw new KernelError('bad_request', '请选择子代理成员');
    if (action === 'inspect') {
      const seats = target ? [target] : store.tasks.listSeats(taskId).filter((s) => s.role === 'member' && s.lifecycle === 'active');
      const lastToolErrorOf = (seatId: SeatId) => {
        const msgs = store.execution.seatEventsOfKind(taskId, seatId, 'agent_message');
        for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 10); i--) {
          const ev = msgs[i]!;
          const steps = (ev.payload as { steps?: unknown } | null)?.steps;
          if (!Array.isArray(steps)) continue;
          for (let j = steps.length - 1; j >= 0; j--) {
            const st = steps[j] as { kind?: unknown; name?: unknown; status?: unknown; error?: unknown } | null;
            if (st && st.kind === 'tool' && (st.status === 'failed' || st.status === 'denied')) {
              return {
                seq: ev.seq,
                toolName: typeof st.name === 'string' ? st.name : 'tool',
                status: st.status,
                error: typeof st.error === 'string' ? st.error.slice(0, 300) : null,
              };
            }
          }
        }
        return null;
      };
      return {
        seats: seats.map((s) => {
          const sess = s.currentSessionId ? store.runtime.getSession(s.currentSessionId) : null;
          const c = sess?.context;
          const lastToolError = lastToolErrorOf(s.id);
          return {
            handle: s.handle,
            model: s.model,
            runtime: s.runtime,
            statusReason: s.statusReason,
            backgroundTasks: sess ? this.sessions.observedBackgroundTasks(sess.id) : 0,
            sessionStartedAt: sess?.createdAt ?? null,
            successionReason: sess?.successionReason ?? null,
            usedTokens: c?.usedTokens ?? null,
            windowTokens: c?.windowTokens ?? null,
            usedProvenance: c?.usedProvenance ?? 'unknown',
            windowProvenance: c?.windowProvenance ?? 'unknown',
            ...(lastToolError ? { lastToolError } : {}),
          };
        }),
      };
    }
    if (!target) throw new KernelError('bad_request', '请选择子代理及 compact 或 reset 操作');
    return this.applySeatContext(taskId, target, action);
  }

  /** Compacts or resets an idle member session on the lead's behalf (seat_context). */
  applySeatContext(taskId: TaskId, target: Seat, action: 'compact' | 'reset') {
    return this.withSeatContext(taskId, target, action, () => undefined).then((r) => {
      if (r.failure) throw r.failure;
      return r.result;
    });
  }

  /**
   * Compacts or resets an idle member session, then runs `then` before releasing the seat, so nothing queued for the
   * seat can start a turn in between (assign(context=…) inserts its handoff here). Adapter failures of the session
   * action are reported as `failed` and `then` still runs; kernel conflicts propagate.
   */
  async withSeatContext<T>(taskId: TaskId, target: Seat, action: 'compact' | 'reset', then: () => Promise<T> | T) {
    const h = target.currentSessionId ? this.sessions.getHandle(target.currentSessionId) : null;
    if (
      target.runtime !== 'idle' ||
      this.deps.turns.has(target.id) ||
      this.contextActions.has(target.id) ||
      this.sessions.hasOpeningSession(target.id) ||
      (h && (this.ctx.adapters[h.backend].isTurnActive(h) || this.sessions.backgroundTasks(h.sessionId) > 0))
    ) {
      throw new KernelError('conflict', `成员 @${target.handle} 当前未空闲`);
    }
    this.contextActions.add(target.id);
    try {
      let result: { ok: true } | { mode: 'native' | 'summary_relay' } | null = null;
      let failure: unknown = null;
      try {
        result = action === 'reset' ? await this.resetSeatSession(taskId, target.id, 'lead') : await this.compactSession(taskId, target.id);
      } catch (err) {
        if (err instanceof KernelError) throw err;
        failure = err;
      }
      return { result, failure, value: await then() };
    } finally {
      this.contextActions.delete(target.id);
      this.ctx.drainQueue();
    }
  }

  async mcpCheckResources(taskId: TaskId, args: McpArgs<'check_resources'>, governanceBusyReason: (seatId: SeatId) => string | null) {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    const refresh = args.refresh !== false;
    const includeRoster = args.includeRoster === true;
    const quotas = refresh ? await this.refreshQuota() : this.deps.codexAccounts.decorate(store.runtime.latestQuotas());
    const modelLists = await this.listModels();
    const hiringSettings = this.getHiringModelSettings();
    const tierSettings = this.getSubscriptionTiers();
    const activeSeats = store.tasks.listSeats(taskId).filter((s) => s.lifecycle === 'active');
    const participants = store.tasks.taskParticipantIds(taskId);
    const blockedBackends = new Set(activeSeats.filter((s) => s.runtime === 'quota_blocked').map((s) => s.model.backend));
    const handleById = includeRoster ? new Map(activeSeats.map((s) => [s.id, s.handle])) : null;
    const expCounts = includeRoster && task?.projectDir ? await this.deps.experience.countActiveByScope(task.projectDir) : null;

    const backends = ALL_BACKENDS.filter((b) => !args.backend || b === args.backend).map((backend) =>
      compactCheckResourcesBackend({
        backend,
        quotas: quotas.filter((q) => q.backend === backend),
        tiers: tierSettings.tiers,
        recentlyQuotaBlocked: blockedBackends.has(backend),
        models: filterHiringModels(hiringSettings, backend, modelLists.find((l) => l.backend === backend)?.models ?? []).filter(
          (m) => !args.modelId || m.modelId === args.modelId,
        ),
      }),
    );
    const unjoinedWorkspaceMembers =
      includeRoster && task?.projectDir
        ? (() => {
            const activeMemberIds = new Set(activeSeats.map((s) => s.memberId).filter((id): id is MemberId => Boolean(id)));
            return store.tasks
              .workspaceMembers(task.projectDir)
              .filter((m) => !activeMemberIds.has(m.id))
              .map((member) =>
                compactCheckResourcesWorkspaceMember({
                  member,
                  visibleExperiences: expCounts ? expCounts.shared + (expCounts.bySeat.get(member.handle) ?? 0) : 0,
                }),
              );
          })()
        : [];
    return {
      checkedAt: new Date(this.ctx.now()).toISOString(),
      backends: args.modelId && !args.backend ? backends.filter((b) => b.models.length) : backends,
      activeSeats: activeSeats.map((s) =>
        compactCheckResourcesSeat({
          seat: s,
          context: s.currentSessionId ? (store.runtime.getSession(s.currentSessionId)?.context ?? null) : null,
          participatedInTask: s.role === 'lead' || participants.has(s.id),
          includeRoster,
          effectivePermission: includeRoster ? effectiveSeatPermission(s) : undefined,
          checks: includeRoster ? s.checks.map((id) => handleById!.get(id)).filter((h): h is string => Boolean(h)) : undefined,
          busyReason: includeRoster ? governanceBusyReason(s.id) : undefined,
          visibleExperiences: expCounts ? expCounts.shared + (s.ephemeral ? 0 : (expCounts.bySeat.get(s.handle) ?? 0)) : undefined,
        }),
      ),
      ...(unjoinedWorkspaceMembers.length > 0 ? { unjoinedWorkspaceMembers } : {}),
    };
  }

  async withCheckpointRollback<T>(seat: Seat, apply: () => Promise<T>): Promise<T> {
    const { id, taskId, currentSessionId } = seat;
    const { store } = this.ctx;
    if (
      this.deps.turns.has(id) ||
      this.contextActions.has(id) ||
      this.sessions.hasOpeningSession(id) ||
      (currentSessionId &&
        (this.isTurnActive(currentSessionId) ||
          this.hasBackgroundTasks(currentSessionId) ||
          this.sessions.hasClosingSession(currentSessionId))) ||
      store.board.deliveriesFor(taskId, id, ['pending', 'delivered']).length > 0 ||
      store.board.listQueued(taskId).some((item) => item.seatId === id)
    ) {
      throw new KernelError('conflict', '请等待此成员结束回合、后台操作和待发消息，再执行回退');
    }
    this.contextActions.add(id);
    try {
      return await apply();
    } finally {
      this.contextActions.delete(id);
      this.ctx.drainQueue();
    }
  }
}
