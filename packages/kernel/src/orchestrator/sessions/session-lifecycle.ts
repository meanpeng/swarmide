import type { SteerRequests } from '../mailbox/steer-requests';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineSession, EngineSessionId, ModelRef, NormEvent, Seat, SeatId, SessionHandle, Task, TaskId } from '@swarmide/shared';
import { seatGrants } from '../assignments/assignment-needs';
import { sessionPermissionFingerprint, turnMetricsFor, type SessionPermissions } from '../../adapters/types';
import { KernelError } from '../../errors';
import type { ExperienceService } from '../../experience/service';
import type { SwarmMcpServer } from '../../mcp/server';
import { resolveSeatToolProfile, toolsForSeat } from '../../mcp/tools';
import { contextUsage } from '../../metrics/context';
import { TokenRateMeter } from '../../metrics/rate';
import { newId } from '../../util/ids';
import { leadUsesIntegrationWorktree } from '../../util/lead-worktree';
import type { ApprovalDesk } from '../approvals';
import type { AutoApprovalLedger } from '../auto-approval-ledger';
import { checkpointRelay } from '../turns/checkpoint-history';
import {
  effectiveSeatPermission,
  emitSeat,
  emitSession,
  filterSessionsAfterResets,
  isUnattendedLead,
  requireSeat,
  type ActiveTurnState,
  type OrchestratorContext,
} from '../context';
import { Compactions } from './compactions';
import type { EngineCatalog } from './engine-catalog';
import { classifyFailure } from '../turns/failures';
import { summaryRelay } from './summary-relay';
import { buildSystemPrompt, rememberInitialContract } from '../prompts';
import type { TurnStream } from '../turns/turn-stream';

interface SessionLifecycleDeps {
  readonly turns: TurnStream;
  readonly approvals: ApprovalDesk;
  readonly ledger: AutoApprovalLedger;
  readonly experience: ExperienceService;
  readonly steer: SteerRequests;
  /** Background counts and compactions live only in memory, so the projection is told directly. */
  liveActivityChanged(taskId: TaskId): void;
}

interface ClosingTurnHooks {
  finishing(seatId: SeatId): Promise<void> | undefined;
  markHostShutdown(turn: ActiveTurnState): void;
  finishClosedTurn(turn: ActiveTurnState, seat: Seat, stopReason: 'interrupted'): Promise<void>;
}

export class SessionLifecycle {
  readonly compactions: Compactions;
  private readonly handles = new Map<EngineSessionId, SessionHandle>();
  private readonly sessionPermissions = new Map<EngineSessionId, string>();
  private readonly sessionCharters = new Map<EngineSessionId, string>();
  private readonly sessionTools = new Map<EngineSessionId, ReadonlySet<string>>();
  private readonly sessionToSeat = new Map<EngineSessionId, { taskId: TaskId; seatId: SeatId }>();
  private readonly rateMeters = new Map<EngineSessionId, TokenRateMeter>();
  private readonly bgTasks = new Map<EngineSessionId, number>();
  private readonly summaryRelayPending = new Set<SeatId>();
  private readonly freshSessionPending = new Set<SeatId>();
  private readonly openingSessions = new Map<SeatId, Promise<{ handle: SessionHandle; relayContext: string | null }>>();
  private readonly closingSessions = new Map<EngineSessionId, Promise<void>>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: SessionLifecycleDeps,
    private readonly catalog: EngineCatalog,
    private readonly turnsInFlight: ClosingTurnHooks,
    private mcpServer: SwarmMcpServer | null,
  ) {
    this.compactions = new Compactions(ctx, (taskId) => deps.liveActivityChanged(taskId));
  }

  attachMcpServer(server: SwarmMcpServer): void {
    this.mcpServer = server;
  }
  revokeTaskMcp(taskId: TaskId): void {
    this.mcpServer?.revokeTask(taskId);
  }
  revokeSeatMcp(seatId: SeatId): void {
    this.mcpServer?.revokeSeat(seatId);
  }
  getHandle(id: EngineSessionId): SessionHandle | undefined {
    return this.handles.get(id);
  }
  hasHandle(id: EngineSessionId): boolean {
    return this.handles.has(id);
  }
  seatRef(id: EngineSessionId) {
    return this.sessionToSeat.get(id);
  }
  liveSessionSeats() {
    return [...this.sessionToSeat];
  }
  hasOpeningSession(seatId: SeatId): boolean {
    return this.openingSessions.has(seatId);
  }
  hasClosingSession(id: EngineSessionId): boolean {
    return this.closingSessions.has(id);
  }
  backgroundTasks(id: EngineSessionId): number {
    return this.bgTasks.get(id) ?? 0;
  }
  /** Null when the session is live on a backend that does not report background commands. */
  observedBackgroundTasks(id: EngineSessionId): number | null {
    const h = this.handles.get(id);
    if (!h) return 0;
    return this.ctx.adapters[h.backend].capabilities.backgroundTasks === 'reported' ? this.backgroundTasks(id) : null;
  }
  setBackgroundTasks(id: EngineSessionId, running: number): void {
    // A late report must not revive the count of a session that is closed or closing.
    if (running === this.backgroundTasks(id) || (running > 0 && (!this.handles.has(id) || this.closingSessions.has(id)))) return;
    if (running > 0) this.bgTasks.set(id, running);
    else this.bgTasks.delete(id);
    const ref = this.sessionToSeat.get(id);
    if (ref) this.deps.liveActivityChanged(ref.taskId);
  }
  isTurnActive(id: EngineSessionId): boolean {
    const h = this.handles.get(id);
    return Boolean(h && this.ctx.adapters[h.backend].isTurnActive(h));
  }
  updateRate(ev: NormEvent): EngineSession['rate'] {
    return this.rateMeters.get(ev.sessionId)?.onEvent(ev) ?? null;
  }

  private forgetHandle(id: EngineSessionId): void {
    this.setBackgroundTasks(id, 0);
    this.compactions.drop(id);
    this.handles.delete(id);
    this.sessionPermissions.delete(id);
    this.sessionCharters.delete(id);
    this.sessionTools.delete(id);
  }

  markExited(ev: Extract<NormEvent, { type: 'session_closed' }>): void {
    this.deps.turns.forgetSession(ev.sessionId);
    this.forgetHandle(ev.sessionId);
    this.deps.experience.clearSessionRecall(ev.sessionId);
    this.deps.ledger.markSandboxSession(ev.sessionId, false);
    this.deps.approvals.expireSession(ev.sessionId);
    this.ctx.store.runtime.updateSession(ev.sessionId, {
      state: ev.exitCode !== 0 && ev.exitCode !== null ? 'crashed' : 'closed',
      closedAt: ev.at,
    });
    emitSession(this.ctx, ev.sessionId);
  }

  async closeAll(): Promise<void> {
    await Promise.allSettled(this.openingSessions.values());
    const sessionIds = new Set([...this.handles.keys(), ...this.closingSessions.keys()]);
    for (const turn of this.deps.turns.allActive()) if (turn.sessionId) sessionIds.add(turn.sessionId);
    await Promise.allSettled([...sessionIds].map((id) => this.closeSession(id)));
  }

  clearHandles(): void {
    this.handles.clear();
    this.bgTasks.clear();
    this.compactions.clear();
    this.sessionPermissions.clear();
    this.sessionCharters.clear();
    this.sessionTools.clear();
  }

  private charterFingerprint(seat: Seat): string {
    return JSON.stringify([seat.charter.responsibility, seat.charter.deliverables, seat.charter.ownedPaths, seat.charter.forbidden]);
  }

  private readAddDirsFor(seat: Seat): string[] {
    if (seat.access !== 'read') return [];
    const integration = this.ctx.store.runtime.worktree(seat.taskId, null);
    return integration ? [path.dirname(integration.path)] : [];
  }

  private configFingerprint(seat: Seat, permissions: SessionPermissions): string {
    const adapter = this.ctx.adapters[seat.model.backend];
    return JSON.stringify([
      sessionPermissionFingerprint(permissions),
      adapter.sessionConfigFingerprint?.(permissions),
      this.readAddDirsFor(seat),
    ]);
  }

  async interruptSession(taskId: TaskId, seatId: SeatId): Promise<{ ok: boolean }> {
    const seat = requireSeat(this.ctx.store, taskId, seatId);
    return { ok: seat.currentSessionId ? await this.interruptHandle(seat.currentSessionId) : false };
  }

  async interruptHandle(sessionId: EngineSessionId): Promise<boolean> {
    const h = this.handles.get(sessionId);
    if (!h) return false;
    await this.ctx.adapters[h.backend].interrupt(h);
    this.deps.approvals.expireSession(h.sessionId);
    return true;
  }

  /**
   * Compacts a member session for both the UI (session/compact) and the lead (seat_context, assign). A session without
   * a live handle (e.g. after a restart) is resumed first, so the engine compacts its real context. Only when that is
   * impossible does a summary relay replace it: it records which resumable session it replaces and clears the pointer
   * in one transaction, so a restart before the next turn cannot resume the uncompacted context.
   */
  async compactSession(taskId: TaskId, seatId: SeatId): Promise<{ mode: 'native' | 'summary_relay' }> {
    const { store } = this.ctx;
    const seat = requireSeat(store, taskId, seatId);
    if (!seat.currentSessionId) {
      const mode = this.ctx.adapters[seat.model.backend].capabilities.compact;
      this.ctx.emit('board/appended', { event: this.compactions.requested(seat, mode, null) });
      return { mode };
    }
    let h = this.handles.get(seat.currentSessionId);
    if (h || this.resumeSource(seat, this.cwdOf(seat))) {
      this.compactions.start(seat.currentSessionId, { taskId, seatId }, 'manual');
      try {
        h ??= (await this.ensureHandle(seat)).handle;
        // A failed resume already opened an empty session, which has nothing to compact.
        const lost = h.sessionId !== seat.currentSessionId && store.runtime.getSession(h.sessionId)?.successionReason === 'summary_relay';
        if (!lost && this.ctx.adapters[h.backend].compactMode(h) === 'native') {
          await this.ctx.adapters[h.backend].compact(h);
          this.ctx.emit('board/appended', { event: this.compactions.requested(seat, 'native', h.sessionId) });
          return { mode: 'native' };
        }
      } catch (err) {
        this.compactions.drop(h?.sessionId ?? seat.currentSessionId);
        throw err;
      }
      this.compactions.drop(h.sessionId);
      await this.closeSession(h.sessionId);
    }
    const candidate = this.sessionHistory(seat).latestNative;
    const event = store.tx(() => {
      const e = this.compactions.requested(seat, 'summary_relay', candidate?.id ?? seat.currentSessionId);
      store.tasks.updateSeat(taskId, seatId, { currentSessionId: null });
      return e;
    });
    // Only after the commit: in-memory relay flag and pushes.
    this.summaryRelayPending.add(seatId);
    this.ctx.emit('board/appended', { event });
    emitSeat(this.ctx, taskId, seatId);
    this.ctx.drainQueue();
    return { mode: 'summary_relay' };
  }

  async resetSeatSession(taskId: TaskId, seatId: SeatId, requestedBy: 'user' | 'lead' = 'user'): Promise<{ ok: true }> {
    const { store } = this.ctx;
    const seat = requireSeat(store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    if (seat.currentSessionId) {
      await this.closeSession(seat.currentSessionId);
      store.tasks.updateSeat(taskId, seatId, { currentSessionId: null, runtime: 'idle', statusReason: null });
    }
    this.summaryRelayPending.delete(seatId);
    this.freshSessionPending.add(seatId);
    emitSeat(this.ctx, taskId, seatId);
    this.ctx.emit('board/appended', {
      event: store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: `${requestedBy === 'lead' ? '主控' : '用户'}已清空 @${seat.handle} 的模型会话上下文，下一条消息将从全新会话开始。`,
        payload: { type: 'context_reset', seatId, requestedBy, previousSessionId: seat.currentSessionId },
        createdAt: this.ctx.now(),
      }),
    });
    return { ok: true };
  }

  async stopForTaskRollback(seat: Seat): Promise<void> {
    const { store } = this.ctx;
    await this.openingSessions.get(seat.id)?.catch(() => undefined);
    this.revokeSeatMcp(seat.id);
    const current = store.tasks.getSeat(seat.taskId, seat.id);
    if (current?.currentSessionId) await this.dropSeatSession(current);
    this.freshSessionPending.delete(seat.id);
    this.summaryRelayPending.delete(seat.id);
  }

  async dropSeatSession(seat: Seat, preparingTurn?: ActiveTurnState): Promise<void> {
    if (seat.currentSessionId) {
      const closing = this.closeSession(seat.currentSessionId, preparingTurn);
      if (this.ctx.store.tasks.getSeat(seat.taskId, seat.id)?.currentSessionId === seat.currentSessionId) {
        this.ctx.store.tasks.updateSeat(seat.taskId, seat.id, { currentSessionId: null });
      }
      await closing;
    }
    this.ctx.emit('seat/updated', { seat: this.ctx.store.tasks.getSeat(seat.taskId, seat.id)! });
  }

  private permissionsFor(seat: Seat): SessionPermissions {
    const permission = effectiveSeatPermission(seat);
    const grants = seat.role === 'member' && permission === 'auto_edit' ? seatGrants(this.ctx.store, seat.taskId, seat.id) : undefined;
    return { permission, unattended: isUnattendedLead(seat), ...(grants ? { grants } : {}) };
  }

  private expectedToolNames(seat: Seat): string[] {
    return toolsForSeat(resolveSeatToolProfile(seat, this.ctx.store.workflow.assignmentsOf(seat.taskId))).map((t) => t.name);
  }
  sessionToolsCover(seat: Seat, sessionId: EngineSessionId): boolean {
    const exposed = this.sessionTools.get(sessionId);
    return !exposed || this.expectedToolNames(seat).every((name) => exposed.has(name));
  }
  sessionCharterMatches(seat: Seat, sessionId: EngineSessionId): boolean {
    const actual = this.sessionCharters.get(sessionId);
    return actual === undefined || actual === this.charterFingerprint(seat);
  }
  sessionPermissionsMatch(seat: Seat, sessionId: EngineSessionId): boolean {
    const actual = this.sessionPermissions.get(sessionId);
    return (
      actual === this.configFingerprint(seat, this.permissionsFor(seat)) &&
      this.sessionCharterMatches(seat, sessionId) &&
      this.sessionToolsCover(seat, sessionId)
    );
  }

  async ensureHandle(seat: Seat, preparingTurn?: ActiveTurnState): Promise<{ handle: SessionHandle; relayContext: string | null }> {
    if (this.ctx.isClosed()) throw new KernelError('conflict', '内核正在关闭');
    const current = this.ctx.store.tasks.getSeat(seat.taskId, seat.id) ?? seat;
    if (current.role === 'lead' && leadUsesIntegrationWorktree(this.ctx.store, current.taskId)) {
      const wt = this.ctx.store.runtime.worktree(current.taskId, null);
      if (!wt || !fs.existsSync(wt.path)) {
        if (current.currentSessionId) await this.dropSeatSession(current, preparingTurn);
        throw new KernelError('conflict', '任务的独立工作树已不可用');
      }
    }
    const existing = current.currentSessionId ? this.handles.get(current.currentSessionId) : undefined;
    if (existing) {
      if (this.sessionPermissionsMatch(current, existing.sessionId)) return { handle: existing, relayContext: null };
      await this.dropSeatSession(current, preparingTurn);
      return this.ensureHandle(current, preparingTurn);
    }
    const pending = this.openingSessions.get(seat.id);
    if (pending) return { handle: (await pending).handle, relayContext: null };
    const opening = this.openSeatSession(current, preparingTurn?.deliveredSeqs ?? []);
    this.openingSessions.set(seat.id, opening);
    try {
      return await opening;
    } finally {
      if (this.openingSessions.get(seat.id) === opening) this.openingSessions.delete(seat.id);
    }
  }

  closeSession(sessionId: EngineSessionId, preparingTurn?: ActiveTurnState): Promise<void> {
    const pending = this.closingSessions.get(sessionId);
    if (pending) return pending;
    const close = Promise.resolve()
      .then(() => this.finishSessionClose(sessionId, preparingTurn))
      .finally(() => this.closingSessions.delete(sessionId));
    this.closingSessions.set(sessionId, close);
    return close;
  }

  private async finishSessionClose(sessionId: EngineSessionId, preparingTurn?: ActiveTurnState): Promise<void> {
    const seatId = this.sessionToSeat.get(sessionId)?.seatId;
    const finishing = seatId ? this.turnsInFlight.finishing(seatId) : undefined;
    if (finishing) await finishing.catch(() => undefined);
    const handle = this.handles.get(sessionId),
      ref = this.sessionToSeat.get(sessionId);
    this.forgetHandle(sessionId);
    this.deps.approvals.expireSession(sessionId);
    let closedTurn: ActiveTurnState | null = null;
    if (ref) {
      const active =
        preparingTurn && this.deps.turns.isCurrent(ref.seatId, preparingTurn)
          ? null
          : this.deps.turns.releaseForSession(ref.seatId, sessionId);
      if (active) {
        closedTurn = active;
        this.deps.steer.clear(ref.seatId);
        if (this.ctx.isClosed()) this.turnsInFlight.markHostShutdown(active);
        else if (active.deliveredSeqs.length)
          this.ctx.store.board.setDeliveryState(ref.taskId, ref.seatId, active.deliveredSeqs, 'unknown_outcome', this.ctx.now());
        const cur = this.ctx.store.tasks.getSeat(ref.taskId, ref.seatId);
        if (cur && (cur.runtime === 'running' || cur.runtime === 'awaiting_approval')) {
          this.ctx.store.tasks.updateSeat(ref.taskId, ref.seatId, { runtime: 'idle' });
          this.ctx.emit('seat/updated', { seat: this.ctx.store.tasks.getSeat(ref.taskId, ref.seatId)! });
        }
      }
    }
    if (handle) await this.ctx.adapters[handle.backend].close(handle).catch(() => undefined);
    if (closedTurn) {
      const seat = this.ctx.store.tasks.getSeat(closedTurn.taskId, closedTurn.seatId);
      if (seat) await this.turnsInFlight.finishClosedTurn(closedTurn, seat, 'interrupted');
    }
    this.sessionToSeat.delete(sessionId);
    this.deps.turns.forgetSession(sessionId);
    this.rateMeters.delete(sessionId);
    this.deps.experience.clearSessionRecall(sessionId);
    this.ctx.store.runtime.updateSession(sessionId, { state: 'closed', closedAt: this.ctx.now() });
    emitSession(this.ctx, sessionId);
  }

  estimatedContext(model: ModelRef): EngineSession['context'] {
    const w = this.ctx.store.runtime.modelContextWindow(model.backend, model.modelId);
    return w === null ? null : contextUsage(null, w, 'unknown', 'estimated', this.ctx.now());
  }

  private cwdOf(seat: Seat): string {
    const { store } = this.ctx;
    const integration =
      seat.role === 'member' || leadUsesIntegrationWorktree(store, seat.taskId) ? store.runtime.worktree(seat.taskId, null) : null;
    return seat.worktree?.path ?? integration?.path ?? store.tasks.getTask(seat.taskId)!.projectDir ?? os.tmpdir();
  }

  private sessionHistory(seat: Seat) {
    const prevs = this.ctx.store.runtime.sessionsOfSeat(seat.taskId, seat.id);
    const resets = this.ctx.store.board.contextResetEvents(seat.taskId).filter((r) => r.seatId === seat.id);
    const latestNative = [...filterSessionsAfterResets(prevs, resets)].reverse().find((s) => s.nativeId) ?? null;
    return { prev: prevs.at(-1) ?? null, latestNative, wasReset: resets.length > 0 };
  }

  private resumeSource(seat: Seat, cwd: string, { latestNative: s } = this.sessionHistory(seat)): EngineSession | null {
    return s && s.backend === seat.model.backend && s.cwd === cwd ? s : null;
  }

  private async openSeatSession(seat: Seat, delivered: readonly number[]): Promise<{ handle: SessionHandle; relayContext: string | null }> {
    const { store } = this.ctx;
    const task = store.tasks.getTask(seat.taskId)!;
    const isolated = leadUsesIntegrationWorktree(store, seat.taskId);
    const integration = isolated ? store.runtime.worktree(seat.taskId, null) : null;
    if (isolated && (!integration || !fs.existsSync(integration.path))) throw new KernelError('conflict', '任务的独立工作树已不可用');
    const cwd = this.cwdOf(seat);
    const history = this.sessionHistory(seat);
    const { prev, latestNative } = history;
    const isRelay =
      this.summaryRelayPending.delete(seat.id) ||
      (latestNative !== null && store.board.relayedSessionIds(seat.taskId, seat.id).has(latestNative.id));
    const isReset = this.freshSessionPending.delete(seat.id) || (history.wasReset && latestNative === null);
    const resumeFrom = isRelay || isReset ? null : this.resumeSource(seat, cwd, history);
    const ref = latestNative ?? prev;
    const reason = (resumed: boolean): EngineSession['successionReason'] =>
      !prev
        ? null
        : isRelay
          ? 'summary_relay'
          : prev.state === 'crashed'
            ? 'crash_restart'
            : ref && ref.backend !== seat.model.backend
              ? 'manual_reassign'
              : ref && (ref.model.modelId !== seat.model.modelId || ref.model.effort !== seat.model.effort)
                ? 'model_switch'
                : resumed || isReset
                  ? null
                  : 'summary_relay';

    if (resumeFrom) {
      const sameModel = resumeFrom.model.modelId === seat.model.modelId && resumeFrom.model.effort === seat.model.effort;
      try {
        return {
          handle: await this.openSessionRow(
            seat,
            task,
            cwd,
            prev,
            resumeFrom.nativeId,
            reason(true),
            sameModel ? resumeFrom.context : this.estimatedContext(seat.model),
            resumeFrom.inputCache,
          ),
          relayContext: null,
        };
      } catch (err) {
        if (this.ctx.isClosed() || classifyFailure(err instanceof Error ? err.message : String(err)) === 'content_policy') throw err;
        this.ctx.emit('kernel/notice', {
          level: 'warn',
          message: `@${seat.handle} 的上下文无法恢复（${(err instanceof Error ? err.message : String(err)).slice(0, 120)}），已开新会话并附近期进展摘要接力；更早的对话细节可能需要重新说明。`,
          taskId: seat.taskId,
        });
        const latest = store.runtime.sessionsOfSeat(seat.taskId, seat.id).at(-1) ?? prev;
        return {
          handle: await this.openSessionRow(seat, task, cwd, latest, null, 'summary_relay', this.estimatedContext(seat.model)),
          relayContext: checkpointRelay(store, seat) ?? summaryRelay(store, seat, delivered, 'restore_failed'),
        };
      }
    }
    const handle = await this.openSessionRow(seat, task, cwd, prev, null, reason(false), this.estimatedContext(seat.model));
    const relayContext = isReset
      ? null
      : (checkpointRelay(store, seat) ?? (prev ? summaryRelay(store, seat, delivered, isRelay ? 'compacted' : 'fresh') : null));
    return { handle, relayContext };
  }

  private async openSessionRow(
    seat: Seat,
    task: Task,
    cwd: string,
    previous: EngineSession | null,
    resumeNativeId: string | null,
    successionReason: EngineSession['successionReason'],
    context: EngineSession['context'],
    inputCache?: EngineSession['inputCache'],
  ): Promise<SessionHandle> {
    const { store } = this.ctx;
    const adapter = this.ctx.adapters[seat.model.backend];
    const sessionId = newId('es') as EngineSessionId;
    store.runtime.insertSession({
      id: sessionId,
      taskId: seat.taskId,
      seatId: seat.id,
      backend: seat.model.backend,
      nativeId: null,
      model: seat.model,
      cwd,
      state: 'starting',
      successionReason,
      previousSessionId: previous?.id ?? null,
      context,
      inputCache,
      rate: null,
      pid: null,
      createdAt: this.ctx.now(),
      closedAt: null,
    });
    this.sessionToSeat.set(sessionId, { taskId: seat.taskId, seatId: seat.id });
    this.rateMeters.set(sessionId, new TokenRateMeter(turnMetricsFor(adapter)));

    const fail = () => {
      this.sessionToSeat.delete(sessionId);
      this.rateMeters.delete(sessionId);
      this.mcpServer?.revokeSeat(seat.id);
      store.runtime.updateSession(sessionId, { state: this.ctx.isClosed() ? 'closed' : 'crashed', closedAt: this.ctx.now() });
      emitSession(this.ctx, sessionId);
    };
    const exposedTools = new Set(this.expectedToolNames(seat));
    const mcpServers = this.mcpServer
      ? [
          this.mcpServer.buildServerSpec(seat.taskId, seat.id, seat.role, {
            SWARM_PORT_OFFSET: String(this.ctx.worktrees.portOffsetForSeat(seat.id)),
          }),
        ]
      : [];
    let handle: SessionHandle,
      sandbox = false,
      fingerprint: string;
    const permissions = this.permissionsFor(seat);
    try {
      sandbox = await this.catalog.wantSandbox(seat, permissions.permission);
      const expPromptSection = this.deps.experience.buildPromptSection(task, seat);
      fingerprint = this.configFingerprint(seat, permissions);
      const readAddDirs = this.readAddDirsFor(seat);
      const isolatedLeadPath = seat.role === 'lead' && leadUsesIntegrationWorktree(store, seat.taskId) ? cwd : null;
      handle = await adapter.open({
        sessionId,
        cwd,
        modelId: seat.model.modelId,
        effort: seat.model.effort,
        sandbox,
        ...permissions,
        systemAppend: buildSystemPrompt(task, seat, expPromptSection, isolatedLeadPath),
        mcpServers,
        trimUserExtensions: seat.role === 'member',
        resumeNativeId,
        addDirs: readAddDirs,
      });
    } catch (err) {
      fail();
      throw err;
    }

    try {
      const holder = handle.nativeId ? store.runtime.sessionByNative(seat.model.backend, handle.nativeId) : null;
      if (holder && holder.id !== sessionId && (holder.state === 'starting' || holder.state === 'ready') && !this.handles.has(holder.id)) {
        store.runtime.updateSession(holder.id, { state: 'closed', closedAt: this.ctx.now() });
      }
      store.runtime.transferNativeId(seat.model.backend, handle.nativeId, sessionId);
      store.runtime.updateSession(sessionId, { pid: handle.pid, state: 'ready' });
      store.tasks.updateSeat(seat.taskId, seat.id, { currentSessionId: sessionId });
      if (seat.currentSessionId) this.compactions.move(seat.currentSessionId, sessionId);
    } catch (err) {
      await adapter.close(handle).catch(() => undefined);
      fail();
      throw err;
    }

    if (!resumeNativeId) rememberInitialContract(handle, task);
    this.handles.set(sessionId, handle);
    this.sessionPermissions.set(sessionId, fingerprint);
    this.sessionCharters.set(sessionId, this.charterFingerprint(seat));
    this.sessionTools.set(sessionId, exposedTools);
    this.deps.ledger.markSandboxSession(sessionId, sandbox);
    emitSession(this.ctx, sessionId);
    emitSeat(this.ctx, seat.taskId, seat.id);
    return handle;
  }
}
