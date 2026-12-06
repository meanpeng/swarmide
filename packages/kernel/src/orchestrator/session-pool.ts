import os from 'node:os';
import {
  formatLocalDateTime,
  type AbsPath, type BackendKind, type BackendModelList, type BoardSeq, type Effort,
  type EngineCapabilities, type EngineSession, type EngineSessionId, type ExperienceRecalledEventPayload, type HiringModelSettings, type SubscriptionTierSettings, subscriptionTierKey, type ModelRef, type NormEvent,
  type PermissionProfile, type PermissionSettings, type PermissionSettingsPatch, type QuotaSnapshot, type Seat, type SeatId,
  type SessionHandle, type SlashCommandItem, type Task, type TaskId,
} from '@swarmide/shared';
import { AgyAdapter } from '../adapters/agy';
import { CodexAdapter } from '../adapters/codex';
import { fetchMagpieQuotas } from '../adapters/magpie-quota';
import type { AdapterControl, KernelAdapter } from '../adapters/types';
import { KernelError } from '../errors';
import type { ExperienceService, RecallTurnResult } from '../experience/service';
import type { SwarmMcpServer } from '../mcp/server';
import { contextUsage, inputCacheUsage } from '../metrics/context';
import { TokenRateMeter } from '../metrics/rate';
import type { RosterSync } from '../roster/roster';
import { newId } from '../util/ids';
import { listSlashCommands } from '../worktree/workspace';
import type { ApprovalDesk } from './approvals';
import { AutoApprovalLedger } from './auto-approval-ledger';
import { checkpointRelay, forkOrigin, type TurnCheckpoints } from './checkpoints';
import { effectiveSeatPermission, isLeadFullAccess, type ActiveTurnState, type OrchestratorContext, RECOVERABLE_RUNTIMES, requeueStuckMail, summarizeSeatWorktree } from './context';
import { testTypeSafeConnection } from './decision-reviewer';
import { classifyFailure, contentPolicyReason, transientReason } from './failures';
import type { DecisionGates } from './gates';
import { filterHiringModels, formatHiringModelDisabledError, isHiringModelDisabled, readStoredHiringModelSettings, readStoredSubscriptionTiers, writeStoredHiringModelSettings, writeStoredSubscriptionTiers } from './hiring-models';
import { clampAiThreshold, PERMISSION_SETTINGS_KEY, readStoredPermissionSettings, resolveAiAutoApproval, toPublicAiAutoApproval } from './permission-settings';
import { buildSystemPrompt, formatMailboxBatch } from './prompts';
import { deriveTitle } from './mailbox-scheduler';
import { taskParticipantIds } from './roster-service';
import type { TurnStream } from './turn-stream';
import type { WorktreeFlow } from './worktree-flow';

const ALL_BACKENDS: readonly BackendKind[] = ['claude-code', 'codex', 'antigravity'];
type SessionPermissions = { permission: PermissionProfile; unattended: boolean };

export interface SessionPoolDeps {
  readonly turns: TurnStream;
  readonly checkpoints: TurnCheckpoints;
  readonly approvals: ApprovalDesk;
  readonly gates: DecisionGates;
  readonly wtFlow: WorktreeFlow;
  readonly ledger: AutoApprovalLedger;
  readonly roster: RosterSync;
  readonly experience: ExperienceService;
  readonly maxCrashRestarts: number;
  clearSteerLock(seatId: SeatId): void;
  pendingSteer(seatId: SeatId): Promise<void> | undefined;
  checkStall(taskId: TaskId): void;
  retrySeat(taskId: TaskId, seatId: SeatId): Promise<{ seat: Seat; requeued: BoardSeq[] }>;
}

export class SessionPool {
  private readonly handles = new Map<EngineSessionId, SessionHandle>();
  private readonly sessionPermissions = new Map<EngineSessionId, SessionPermissions>();
  private readonly sessionToSeat = new Map<EngineSessionId, { taskId: TaskId; seatId: SeatId }>();
  private readonly rateMeters = new Map<EngineSessionId, TokenRateMeter>();
  private readonly bgTasks = new Map<EngineSessionId, number>();
  private readonly contextActions = new Set<SeatId>();
  private readonly summaryRelayPending = new Set<SeatId>();
  private readonly freshSessionPending = new Set<SeatId>();
  private readonly openingSessions = new Map<SeatId, Promise<{ handle: SessionHandle; relayContext: string | null }>>();
  private readonly closingSessions = new Map<EngineSessionId, Promise<void>>();
  private readonly turnFinishes = new Map<SeatId, Promise<void>>();
  /** 被取消但 adapter.send 尚未确认/中断收口的回合：收口前该岗位不得重用同一会话开新回合。 */
  private readonly cancelledLaunches = new Map<SeatId, { turn: ActiveTurnState; ended: boolean; onEnded?: () => void }>();
  private readonly pendingRecalls = new WeakMap<ActiveTurnState, RecallTurnResult>();
  private readonly unsubs: (() => void)[] = [];
  private readonly sandboxNoticed = new Set<BackendKind>();
  private probedCache: EngineCapabilities[] | null = null;
  private probeInFlight: Promise<EngineCapabilities[]> | null = null;

  constructor(private readonly ctx: OrchestratorContext, private readonly deps: SessionPoolDeps, private mcpServer: SwarmMcpServer | null = null) {
    for (const a of Object.values(this.ctx.adapters)) {
      this.unsubs.push(a.onEvent((ev) => this.onNormEvent(ev)), a.onControl((c) => this.onAdapterControl(c)));
    }
  }

  attachMcpServer(server: SwarmMcpServer): void { this.mcpServer = server; }
  revokeTaskMcp(taskId: TaskId): void { this.mcpServer?.revokeTask(taskId); }
  revokeSeatMcp(seatId: SeatId): void { this.mcpServer?.revokeSeat(seatId); }

  getHandle(id: EngineSessionId): SessionHandle | undefined { return this.handles.get(id); }
  hasHandle(id: EngineSessionId): boolean { return this.handles.has(id); }
  hasActiveContextAction(seatId: SeatId): boolean { return this.contextActions.has(seatId); }
  hasBackgroundTasks(id: EngineSessionId): boolean { return (this.bgTasks.get(id) ?? 0) > 0; }
  isTurnActive(id: EngineSessionId): boolean { const h = this.handles.get(id); return Boolean(h && this.ctx.adapters[h.backend].isTurnActive(h)); }

  steerTarget(turn: ActiveTurnState): { adapter: KernelAdapter; handle: SessionHandle } | null {
    const adapter = this.ctx.adapters[turn.backend];
    const handle = turn.sessionId ? this.handles.get(turn.sessionId) : undefined;
    return handle && adapter.capabilities.steer === 'native' && adapter.isTurnActive(handle) ? { adapter, handle } : null;
  }

  reconcileDeadSessions(now: number): void {
    const { store } = this.ctx;
    for (const a of store.pendingApprovals()) if (!this.handles.has(a.sessionId)) store.decideApproval(a.id, 'expired', null, now);
    for (const s of store.openSessions()) if (!this.handles.has(s.id)) store.updateSession(s.id, { state: s.state === 'starting' ? 'crashed' : 'closed', closedAt: now });
  }

  async shutdown(): Promise<void> {
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    await Promise.allSettled(this.openingSessions.values());
    const sessionIds = new Set([...this.handles.keys(), ...this.closingSessions.keys()]);
    for (const turn of this.deps.turns.allActive()) {
      if (turn.sessionId) sessionIds.add(turn.sessionId);
    }
    await Promise.allSettled([...sessionIds].map((id) => this.closeSession(id)));
    await Promise.allSettled(this.turnFinishes.values());
    this.handles.clear();
    this.sessionPermissions.clear();
    for (const turn of this.deps.turns.allActive()) this.markHostShutdown(turn);
    this.deps.turns.clear();
    await Promise.all(Object.values(this.ctx.adapters).map((a) => a.shutdown().catch(() => undefined)));
  }

  async probeBackends(): Promise<EngineCapabilities[]> {
    if (this.probedCache) return this.probedCache;
    if (this.probeInFlight) return this.probeInFlight;
    const run = Promise.all(ALL_BACKENDS.map(async (b) => {
      try {
        let timer: ReturnType<typeof setTimeout> | null = null;
        const res = await Promise.race([
          this.ctx.adapters[b].probe(),
          new Promise<EngineCapabilities>((resolve) => { timer = setTimeout(() => resolve(this.ctx.adapters[b].capabilities), 2500); }),
        ]);
        if (timer) clearTimeout(timer);
        return res;
      } catch { return this.ctx.adapters[b].capabilities; }
    })).then((caps) => { this.probedCache = caps; this.probeInFlight = null; return caps; });
    return (this.probeInFlight = run);
  }

  async refreshQuota(backend?: BackendKind): Promise<QuotaSnapshot[]> {
    const targets = backend ? [backend] : ALL_BACKENDS;
    const needMagpie = (targets.includes('codex') || targets.includes('claude-code')) && this.ctx.adapters.codex instanceof CodexAdapter;
    const magpie = needMagpie ? await fetchMagpieQuotas({ now: this.ctx.now() }) : null;
    return (await Promise.all(targets.map(async (b) => {
      try {
        let snaps: QuotaSnapshot[] = [];
        if (b === 'codex' && magpie?.byBackend.codex?.length) {
          snaps = magpie.byBackend.codex;
        } else if (b === 'claude-code') {
          const nativeSnaps = await this.ctx.adapters[b].readQuota();
          const magpieSnaps = magpie?.byBackend['claude-code'] ?? [];
          const nativeMax = nativeSnaps.reduce((m, s) => Math.max(m, s.fetchedAt), 0);
          const magpieMax = magpieSnaps.reduce((m, s) => Math.max(m, s.fetchedAt), 0);
          snaps = magpieSnaps.length && magpieMax >= nativeMax ? magpieSnaps : nativeSnaps;
        } else {
          snaps = await this.ctx.adapters[b].readQuota();
        }
        if (!snaps.length) return this.ctx.store.latestQuotas().filter((q) => q.backend === b);
        this.ctx.store.replaceBackendQuotas(b, snaps);
        for (const s of snaps) this.ctx.emit('quota/updated', { snapshot: s });
        return snaps;
      } catch { return this.ctx.store.latestQuotas().filter((q) => q.backend === b); }
    }))).flat();
  }

  async listModels(backend?: BackendKind): Promise<BackendModelList[]> {
    const targets = backend ? [backend] : ALL_BACKENDS;
    const lists = await Promise.all(targets.map(async (b): Promise<BackendModelList> => {
      try { return await this.ctx.adapters[b].listModels(); }
      catch (err) { return { backend: b, models: [], fetchedAt: this.ctx.now(), error: err instanceof Error ? err.message : String(err) }; }
    }));
    for (const l of lists) {
      for (const m of l.models) if (m.windowTokens !== undefined) this.ctx.store.recordModelContextWindow(l.backend, m.modelId, m.windowTokens, 'metadata', l.fetchedAt);
    }
    this.deps.roster.syncFromFile(lists);
    return lists;
  }

  listSlashCommands(projectDir?: AbsPath | null, backend?: BackendKind): SlashCommandItem[] {
    const agy = this.ctx.adapters.antigravity;
    return listSlashCommands(projectDir, backend, agy instanceof AgyAdapter ? agy.getAvailableCommands() : []);
  }

  getPermissionSettings(): PermissionSettings {
    const stored = readStoredPermissionSettings(this.ctx.store);
    const sandboxAvailable: Partial<Record<BackendKind, boolean>> = {};
    for (const b of ALL_BACKENDS) sandboxAvailable[b] = this.ctx.adapters[b].capabilities.sandbox === 'cli';
    return { sandboxFallback: stored.sandboxFallback, projectScripts: stored.projectScripts, sandboxAvailable, aiAutoApproval: toPublicAiAutoApproval(resolveAiAutoApproval(stored.aiAutoApproval)) };
  }

  async setPermissionSettings(patch: PermissionSettingsPatch): Promise<PermissionSettings> {
    const before = readStoredPermissionSettings(this.ctx.store);
    const ai = patch.aiAutoApproval;
    const apiKey = ai && 'apiKey' in ai ? (typeof ai.apiKey === 'string' ? ai.apiKey.trim() || null : null) : before.aiAutoApproval.apiKey;
    const next = {
      sandboxFallback: { ...before.sandboxFallback, ...(patch.sandboxFallback ?? {}) },
      projectScripts: typeof patch.projectScripts === 'boolean' ? patch.projectScripts : before.projectScripts,
      aiAutoApproval: { enabled: typeof ai?.enabled === 'boolean' ? ai.enabled : before.aiAutoApproval.enabled, threshold: clampAiThreshold(ai?.threshold, before.aiAutoApproval.threshold), apiKey },
    };
    this.ctx.store.setMeta(PERMISSION_SETTINGS_KEY, JSON.stringify(next));
    const changed = (Object.keys(next.sandboxFallback) as BackendKind[]).filter((b) => next.sandboxFallback[b] !== before.sandboxFallback[b]);
    if (changed.length) {
      for (const [sid, ref] of [...this.sessionToSeat]) {
        const seat = this.ctx.store.getSeat(ref.taskId, ref.seatId);
        if (!seat || seat.currentSessionId !== sid || !this.handles.has(sid) || seat.permission !== 'auto_edit' || !changed.includes(seat.model.backend) || this.deps.turns.has(seat.id)) continue;
        await this.closeSession(sid);
        this.ctx.store.updateSeat(seat.taskId, seat.id, { currentSessionId: null });
        this.ctx.emit('seat/updated', { seat: this.ctx.store.getSeat(seat.taskId, seat.id)! });
      }
      this.ctx.emit('kernel/notice', { level: 'info', message: '沙箱兜底设置已更新：空闲成员下一回合重开会话后生效，正在工作的成员在会话重开后生效。', taskId: null });
    }
    return this.getPermissionSettings();
  }

  testAiAutoApproval(candidateKey?: string) {
    const { apiKey } = resolveAiAutoApproval(readStoredPermissionSettings(this.ctx.store).aiAutoApproval);
    return testTypeSafeConnection((typeof candidateKey === 'string' ? candidateKey.trim() : '') || apiKey || '');
  }

  getHiringModelSettings(): HiringModelSettings {
    return readStoredHiringModelSettings(this.ctx.store);
  }

  setHiringModelSettings(settings: HiringModelSettings): HiringModelSettings {
    return writeStoredHiringModelSettings(this.ctx.store, settings);
  }

  getSubscriptionTiers(): SubscriptionTierSettings {
    return readStoredSubscriptionTiers(this.ctx.store);
  }

  setSubscriptionTiers(settings: SubscriptionTierSettings): SubscriptionTierSettings {
    return writeStoredSubscriptionTiers(this.ctx.store, settings);
  }

  private async wantSandbox(seat: Seat, permission: PermissionProfile): Promise<boolean> {
    const backend = seat.model.backend;
    if (permission !== 'auto_edit' || !this.getPermissionSettings().sandboxFallback[backend] || backend === 'codex') return false;
    await this.probeBackends().catch(() => null);
    if (this.ctx.adapters[backend].capabilities.sandbox === 'cli') return true;
    if (backend === 'claude-code' && !this.sandboxNoticed.has(backend)) {
      this.sandboxNoticed.add(backend);
      this.ctx.emit('kernel/notice', { level: 'warn', message: 'Claude Code 沙箱在本机不可用：自动编辑岗位回退为内核策略审批，更多命令会弹窗确认。', taskId: seat.taskId });
    }
    return false;
  }

  async setSeatModel(taskId: TaskId, seatId: SeatId, model: ModelRef, resumeReviews = false): Promise<Seat> {
    const { store } = this.ctx;
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found in task ${taskId}`);
    const wasBlocked = RECOVERABLE_RUNTIMES.has(seat.runtime);
    const handle = seat.currentSessionId ? this.handles.get(seat.currentSessionId) : undefined;
    const adapter = this.ctx.adapters[model.backend];
    let sessionClosed = false;

    if (handle && seat.model.backend === model.backend && adapter.capabilities.liveModelSwitch) {
      await adapter.setModel(handle, model.modelId, model.effort);
      store.updateSession(handle.sessionId, { model, ...(seat.model.modelId === model.modelId ? {} : { context: this.estimatedContext(model) }) });
      this.ctx.emit('session/updated', { session: store.getSession(handle.sessionId)! });
    } else if (seat.currentSessionId) {
      await this.closeSession(seat.currentSessionId);
      store.updateSeat(taskId, seatId, { currentSessionId: null });
      sessionClosed = true;
    }

    const latest = store.getSeat(taskId, seatId)!;
    store.tx(() => {
      if (wasBlocked) requeueStuckMail(store, taskId, seatId, this.ctx.now());
      store.switchModelSegment(taskId, seatId, model, this.ctx.now());
      store.updateSeat(taskId, seatId, { model, runtime: wasBlocked || sessionClosed ? 'idle' : latest.runtime, statusReason: wasBlocked ? null : latest.statusReason });
    });
    const updated = store.getSeat(taskId, seatId)!;
    this.ctx.emit('seat/updated', { seat: updated });
    if (wasBlocked) this.deps.gates.resolveQuotaGatesOfSeat(taskId, seatId, 'switched', model);
    if (updated.lifecycle === 'failed_provisioning') return (await this.deps.retrySeat(taskId, seatId)).seat;
    const resumedReviews = resumeReviews && this.resumePendingReviews(updated);
    const resumedWork = resumeReviews && (wasBlocked || sessionClosed) && this.resumePendingWork(updated);
    if (wasBlocked || sessionClosed || resumedReviews || resumedWork) this.ctx.drainQueue();
    return updated;
  }

  async switchModel(taskId: TaskId, args: Record<string, unknown>): Promise<Seat> {
    const target = this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? ''));
    const backend = String(args.backend ?? '') as BackendKind;
    const modelId = String(args.modelId ?? '').trim();
    if (!ALL_BACKENDS.includes(backend) || !modelId) throw new KernelError('bad_request', 'valid backend and modelId are required');
    const hiring = this.getHiringModelSettings();
    if (isHiringModelDisabled(hiring, backend, modelId)) {
      const modelLists = await this.listModels();
      throw new KernelError('bad_request', formatHiringModelDisabledError(backend, modelId, modelLists, hiring));
    }
    return this.setSeatModel(taskId, target.id, { backend, modelId, effort: (args.effort ?? null) as Effort | null }, true);
  }

  private resumePendingReviews(seat: Seat): boolean {
    const { store } = this.ctx;
    const { taskId } = seat;
    if (seat.lifecycle !== 'active' || this.ctx.isClosed()) return false;
    const events = store.tx(() => store.assignmentsOf(taskId).flatMap((assignment) => {
      if (assignment.state !== 'in_review' || !assignment.checkerSeatIds.includes(seat.id)) return [];
      const { id: assignmentId, reviewRound: round, deliverySha } = assignment;
      if (store.verdicts(taskId, assignmentId, round).some((v) => v.checkerSeatId === seat.id && v.reviewedSha === deliverySha)) return [];
      const request = store.reviewRoundEvents(taskId, assignmentId, round).findLast((event) => event.kind === 'review_request');
      if (!request) return [];
      const event = store.appendEvent({
        taskId, kind: 'handoff', from: { kind: 'kernel' },
        body: `模型已切换。请用 board_read 读取提审 #${request.seq} 并继续第 ${round} 轮审查（assignmentId=${assignmentId}）。`,
        refs: [request.seq], payload: { type: 'review_resume', assignmentId, round, deliverySha }, createdAt: this.ctx.now(),
      });
      store.insertDelivery(taskId, event.seq, seat.id, 'handoff');
      return [store.getEvent(taskId, event.seq)!];
    }));
    for (const event of events) this.ctx.emit('board/appended', { event });
    return events.length > 0;
  }

  private resumePendingWork(seat: Seat): boolean {
    const { store } = this.ctx;
    const { taskId } = seat;
    if (seat.lifecycle !== 'active' || this.ctx.isClosed()) return false;
    const wt = summarizeSeatWorktree(store, taskId, seat.id);
    const wtHint = wt ? `当前${wt.summary}。` : '';
    const events = store.tx(() => store.assignmentsOf(taskId).flatMap((assignment) => {
      if (assignment.seatId !== seat.id || (assignment.state !== 'working' && assignment.state !== 'changes_requested')) return [];
      const { id: assignmentId, reviewRound: round, state } = assignment;
      const refs = store.assignmentEventRefs(taskId, assignmentId, round);
      const refNote = refs.length ? `请先用 board_read 读取相关记录（${refs.map((s) => `#${s}`).join('、')}）并核对工作树现状` : '请先核对工作树现状';
      const stageLabel = state === 'changes_requested' ? `第 ${round} 轮退回修复中` : '开发中';
      const event = store.appendEvent({
        taskId, kind: 'handoff', from: { kind: 'kernel' },
        body: `模型已切换接力。派工单（assignmentId=${assignmentId}，${stageLabel}）尚未完成。${wtHint}${refNote}，完成后执行 prepare_delivery_check 并提交审查。`,
        refs, payload: { type: 'work_resume', assignmentId, round, state, ...(wt ? { worktreeDirty: wt.dirty, worktreeFiles: wt.files.slice(0, 10) } : {}) },
        createdAt: this.ctx.now(),
      });
      store.insertDelivery(taskId, event.seq, seat.id, 'handoff');
      return [store.getEvent(taskId, event.seq)!];
    }));
    for (const event of events) this.ctx.emit('board/appended', { event });
    return events.length > 0;
  }

  async setSeatPermission(taskId: TaskId, seatId: SeatId, permission: PermissionProfile, confirmFullAccess?: boolean): Promise<Seat> {
    const { store } = this.ctx;
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found in task ${taskId}`);
    if (permission === 'full_access' && !confirmFullAccess) throw new KernelError('bad_request', '切换到跳过确认（full_access）档位需要用户二次确认（confirmFullAccess: true）');
    const changed = seat.permission !== permission;
    const wasLeadFullAccess = isLeadFullAccess(store, taskId);
    store.updateSeat(taskId, seatId, { permission });
    const leadFullAccess = isLeadFullAccess(store, taskId);
    if (changed && wasLeadFullAccess && !leadFullAccess) {
      await Promise.all(store.listSeats(taskId).filter((s) => s.currentSessionId &&
        !this.sessionPermissionsMatch(s, s.currentSessionId)).map((s) => this.dropSeatSession(s)));
    } else if (changed && leadFullAccess && !wasLeadFullAccess) {
      await this.deps.approvals.resolvePendingForLead(taskId);
    } else if (changed && seat.currentSessionId && !this.sessionPermissionsMatch({ ...seat, permission }, seat.currentSessionId)) {
      await this.dropSeatSession(seat);
    }
    const updated = store.getSeat(taskId, seatId)!;
    this.ctx.emit('seat/updated', { seat: updated });
    if (changed) this.ctx.drainQueue();
    return updated;
  }

  async interruptSession(taskId: TaskId, seatId: SeatId): Promise<{ ok: boolean }> {
    const seat = this.ctx.store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found`);
    return { ok: seat.currentSessionId ? await this.interruptHandle(seat.currentSessionId) : false };
  }

  async interruptHandle(sessionId: EngineSessionId): Promise<boolean> {
    const h = this.handles.get(sessionId);
    if (!h) return false;
    await this.ctx.adapters[h.backend].interrupt(h);
    this.deps.approvals.expireSession(h.sessionId);
    return true;
  }

  async compactSession(taskId: TaskId, seatId: SeatId): Promise<{ mode: 'native' | 'summary_relay' }> {
    const { store } = this.ctx;
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found`);
    const h = seat.currentSessionId ? this.handles.get(seat.currentSessionId) : undefined;
    if (!h) return { mode: this.ctx.adapters[seat.model.backend].capabilities.compact };
    const adapter = this.ctx.adapters[h.backend];
    if (adapter.compactMode(h) === 'native') { await adapter.compact(h); return { mode: 'native' }; }
    this.summaryRelayPending.add(seatId);
    await this.closeSession(h.sessionId);
    store.updateSeat(taskId, seatId, { currentSessionId: null });
    this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
    this.ctx.drainQueue();
    return { mode: 'summary_relay' };
  }

  async resetSeatSession(taskId: TaskId, seatId: SeatId, requestedBy: 'user' | 'lead' = 'user'): Promise<{ ok: true }> {
    const { store } = this.ctx;
    const seat = store.getSeat(taskId, seatId);
    if (!seat) throw new KernelError('not_found', `seat ${seatId} not found in task ${taskId}`);
    if (seat.currentSessionId) { await this.closeSession(seat.currentSessionId); store.updateSeat(taskId, seatId, { currentSessionId: null, runtime: 'idle', statusReason: null }); }
    this.summaryRelayPending.delete(seatId);
    this.freshSessionPending.add(seatId);
    this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
    this.ctx.emit('board/appended', {
      event: store.appendEvent({
        taskId, kind: 'system', from: { kind: 'kernel' },
        body: `${requestedBy === 'lead' ? '主控' : '用户'}已清空 @${seat.handle} 的模型会话上下文，下一条消息将从全新会话开始。`,
        payload: { type: 'context_reset', seatId, requestedBy, previousSessionId: seat.currentSessionId }, createdAt: this.ctx.now(),
      }),
    });
    return { ok: true };
  }

  async mcpSeatContext(taskId: TaskId, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const action = args.action;
    const target = typeof args.seatHandle === 'string' ? this.ctx.resolveTargetSeat(taskId, args.seatHandle) : null;
    if (target?.role === 'lead') throw new KernelError('bad_request', '请选择子代理岗位');
    if (action === 'inspect') {
      const seats = target ? [target] : store.listSeats(taskId).filter((s) => s.role === 'member' && s.lifecycle === 'active');
      return {
        seats: seats.map((s) => {
          const sess = s.currentSessionId ? store.getSession(s.currentSessionId) : null;
          const c = sess?.context;
          return {
            handle: s.handle, model: s.model, runtime: s.runtime, statusReason: s.statusReason,
            backgroundTasks: sess ? this.bgTasks.get(sess.id) ?? 0 : 0, sessionStartedAt: sess?.createdAt ?? null,
            successionReason: sess?.successionReason ?? null, usedTokens: c?.usedTokens ?? null, windowTokens: c?.windowTokens ?? null,
            usedProvenance: c?.usedProvenance ?? 'unknown', windowProvenance: c?.windowProvenance ?? 'unknown',
          };
        }),
      };
    }
    if (!target || (action !== 'compact' && action !== 'reset')) throw new KernelError('bad_request', '请选择子代理及 compact 或 reset 操作');
    const h = target.currentSessionId ? this.handles.get(target.currentSessionId) : null;
    if (target.runtime !== 'idle' || this.deps.turns.has(target.id) || this.contextActions.has(target.id) || (h && (this.ctx.adapters[h.backend].isTurnActive(h) || (this.bgTasks.get(h.sessionId) ?? 0) > 0))) {
      throw new KernelError('conflict', `岗位 @${target.handle} 当前未空闲`);
    }
    this.contextActions.add(target.id);
    try {
      if (action === 'reset') return await this.resetSeatSession(taskId, target.id, 'lead');
      const result = await this.compactSession(taskId, target.id);
      this.ctx.emit('board/appended', { event: store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: h ? `已请求压缩 @${target.handle} 的会话上下文（${result.mode}）。` : `@${target.handle} 当前没有可压缩的会话。`, createdAt: this.ctx.now() }) });
      return result;
    } finally { this.contextActions.delete(target.id); this.ctx.drainQueue(); }
  }

  async mcpCheckResources(taskId: TaskId, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const refresh = args.refresh !== false;
    const quotas = refresh ? await this.refreshQuota() : store.latestQuotas();
    const modelLists = await this.listModels();
    const hiringSettings = this.getHiringModelSettings();
    const tierSettings = this.getSubscriptionTiers();
    const activeSeats = store.listSeats(taskId).filter((s) => s.lifecycle === 'active');
    const participants = taskParticipantIds(store, taskId);
    const blockedBackends = new Set(activeSeats.filter((s) => s.runtime === 'quota_blocked').map((s) => s.model.backend));

    const backends = ALL_BACKENDS.map((backend) => {
      const pools = quotas.filter((q) => q.backend === backend);
      const isPoolAvailable = (q: QuotaSnapshot) => q.windows.length === 0 || q.windows.every((w) => w.status !== 'exhausted');
      const availablePoolCount = pools.filter(isPoolAvailable).length;
      const available = pools.length === 0 ? null : backend === 'codex' && pools.length > 1 ? availablePoolCount > 0 : availablePoolCount === pools.length;
      const list = modelLists.find((l) => l.backend === backend);
      return {
        backend,
        available,
        poolCount: pools.length,
        availablePoolCount,
        recentlyQuotaBlocked: blockedBackends.has(backend),
        pools: pools.map((q) => ({
          group: q.group,
          plan: q.plan,
          tier: tierSettings.tiers[subscriptionTierKey(backend, q.group)] ?? null,
          provenance: q.provenance,
          fetchedAt: new Date(q.fetchedAt).toISOString(),
          exhausted: !isPoolAvailable(q),
          windows: q.windows.map((w) => ({
            name: w.name,
            windowMinutes: w.windowMinutes,
            remainingPct: w.usedFraction === null ? null : Math.max(0, Math.min(100, Math.round((1 - w.usedFraction) * 100))),
            resetsAt: w.resetsAt ? new Date(w.resetsAt).toISOString() : null,
            status: w.status,
          })),
        })),
        models: filterHiringModels(hiringSettings, backend, list?.models ?? []).map((m) => ({
          modelId: m.modelId,
          label: m.label,
          efforts: m.efforts,
          isDefault: m.isDefault,
        })),
      };
    });

    return {
      checkedAt: new Date(this.ctx.now()).toISOString(),
      backends,
      activeSeats: activeSeats.map((s) => {
        const sess = s.currentSessionId ? store.getSession(s.currentSessionId) : null;
        const c = sess?.context;
        const contextUsedPct = c && c.usedTokens !== null && c.windowTokens && c.windowTokens > 0
          ? Math.round((c.usedTokens / c.windowTokens) * 100) : null;
        return {
          handle: s.handle,
          role: s.role,
          access: s.access,
          runtime: s.runtime,
          model: s.model,
          contextUsedPct,
          participatedInTask: s.role === 'lead' || participants.has(s.id),
        };
      }),
    };
  }

  async withCheckpointRollback<T>(seat: Seat, apply: () => Promise<T>): Promise<T> {
    const { id, taskId, currentSessionId } = seat;
    const { store } = this.ctx;
    if (this.deps.turns.has(id) || this.contextActions.has(id) || this.openingSessions.has(id)
      || (currentSessionId && (this.isTurnActive(currentSessionId) || this.hasBackgroundTasks(currentSessionId) || this.closingSessions.has(currentSessionId)))
      || store.deliveriesFor(taskId, id, ['pending', 'delivered']).length > 0
      || store.listQueued(taskId).some((item) => item.seatId === id)) {
      throw new KernelError('conflict', '请等待此岗位结束回合、后台操作和待发消息，再执行回退');
    }
    this.contextActions.add(id);
    try { return await apply(); }
    finally { this.contextActions.delete(id); this.ctx.drainQueue(); }
  }

  async stopForTaskRollback(seat: Seat): Promise<void> {
    const { store } = this.ctx;
    await this.openingSessions.get(seat.id)?.catch(() => undefined);
    this.revokeSeatMcp(seat.id);
    const current = store.getSeat(seat.taskId, seat.id);
    if (current?.currentSessionId) await this.dropSeatSession(current);
    this.freshSessionPending.delete(seat.id);
    this.summaryRelayPending.delete(seat.id);
  }

  async dropSeatSession(seat: Seat, preparingTurn?: ActiveTurnState): Promise<void> {
    if (seat.currentSessionId) {
      const closing = this.closeSession(seat.currentSessionId, preparingTurn);
      if (this.ctx.store.getSeat(seat.taskId, seat.id)?.currentSessionId === seat.currentSessionId) {
        this.ctx.store.updateSeat(seat.taskId, seat.id, { currentSessionId: null });
      }
      await closing;
    }
    this.ctx.emit('seat/updated', { seat: this.ctx.store.getSeat(seat.taskId, seat.id)! });
  }

  private permissionsFor(seat: Seat, leadFullAccess = isLeadFullAccess(this.ctx.store, seat.taskId)): SessionPermissions {
    const permission = effectiveSeatPermission(seat, leadFullAccess, this.ctx.isSeatInOpenBrainstorm(seat.taskId, seat.id));
    return { permission, unattended: leadFullAccess && permission === 'full_access' };
  }

  private notifyLeadOfMemberFailure(seat: Seat, reason: string): boolean {
    const { store } = this.ctx;
    const task = store.getTask(seat.taskId);
    if (!task || seat.id === task.leadSeatId || !isLeadFullAccess(store, task.id)) return false;
    const event = store.tx(() => {
      const ev = store.appendEvent({
        taskId: task.id, kind: 'system', from: { kind: 'kernel' },
        body: `@${seat.handle} 执行失败：${reason}。请主控检查原因，选择 retry_seat、switch_model 或改派。`,
        payload: { type: 'member_failure', seatId: seat.id }, createdAt: this.ctx.now(),
      });
      store.insertDelivery(task.id, ev.seq, task.leadSeatId, 'lead');
      return store.getEvent(task.id, ev.seq)!;
    });
    this.ctx.emit('board/appended', { event });
    return true;
  }

  private sessionPermissionsMatch(seat: Seat, sessionId: EngineSessionId): boolean {
    const actual = this.sessionPermissions.get(sessionId);
    const expected = this.permissionsFor(seat);
    return actual?.permission === expected.permission && actual.unattended === expected.unattended;
  }

  async ensureHandle(seat: Seat, preparingTurn?: ActiveTurnState): Promise<{ handle: SessionHandle; relayContext: string | null }> {
    if (this.ctx.isClosed()) throw new KernelError('conflict', '内核正在关闭');
    const current = this.ctx.store.getSeat(seat.taskId, seat.id) ?? seat;
    const existing = current.currentSessionId ? this.handles.get(current.currentSessionId) : undefined;
    if (existing) {
      if (this.sessionPermissionsMatch(current, existing.sessionId)) return { handle: existing, relayContext: null };
      await this.dropSeatSession(current, preparingTurn);
      return this.ensureHandle(current, preparingTurn);
    }
    const pending = this.openingSessions.get(seat.id);
    if (pending) return { handle: (await pending).handle, relayContext: null };
    const opening = this.openSeatSession(current);
    this.openingSessions.set(seat.id, opening);
    try { return await opening; }
    finally { if (this.openingSessions.get(seat.id) === opening) this.openingSessions.delete(seat.id); }
  }

  closeSession(sessionId: EngineSessionId, preparingTurn?: ActiveTurnState): Promise<void> {
    const pending = this.closingSessions.get(sessionId);
    if (pending) return pending;
    const close = Promise.resolve().then(() => this.finishSessionClose(sessionId, preparingTurn))
      .finally(() => this.closingSessions.delete(sessionId));
    this.closingSessions.set(sessionId, close);
    return close;
  }

  private async finishSessionClose(sessionId: EngineSessionId, preparingTurn?: ActiveTurnState): Promise<void> {
    const seatId = this.sessionToSeat.get(sessionId)?.seatId;
    const finishing = seatId ? this.turnFinishes.get(seatId) : undefined;
    if (finishing) await finishing.catch(() => undefined);
    const handle = this.handles.get(sessionId), ref = this.sessionToSeat.get(sessionId);
    this.handles.delete(sessionId);
    this.sessionPermissions.delete(sessionId);
    this.deps.approvals.expireSession(sessionId);
    let closedTurn: ActiveTurnState | null = null;
    if (ref) {
      const active = preparingTurn && this.deps.turns.isCurrent(ref.seatId, preparingTurn)
        ? null : this.deps.turns.releaseForSession(ref.seatId, sessionId);
      if (active) {
        closedTurn = active;
        this.deps.clearSteerLock(ref.seatId);
        if (this.ctx.isClosed()) this.markHostShutdown(active);
        else if (active.deliveredSeqs.length) this.ctx.store.setDeliveryState(ref.taskId, ref.seatId, active.deliveredSeqs, 'unknown_outcome', this.ctx.now());
        const cur = this.ctx.store.getSeat(ref.taskId, ref.seatId);
        if (cur && (cur.runtime === 'running' || cur.runtime === 'awaiting_approval')) {
          this.ctx.store.updateSeat(ref.taskId, ref.seatId, { runtime: 'idle' });
          this.ctx.emit('seat/updated', { seat: this.ctx.store.getSeat(ref.taskId, ref.seatId)! });
        }
      }
    }
    if (handle) await this.ctx.adapters[handle.backend].close(handle).catch(() => undefined);
    if (closedTurn?.checkpoint) {
      const seat = this.ctx.store.getSeat(closedTurn.taskId, closedTurn.seatId);
      if (seat) await this.finishClosedCheckpoint(closedTurn, seat, 'interrupted');
    }
    this.sessionToSeat.delete(sessionId);
    this.rateMeters.delete(sessionId);
    this.bgTasks.delete(sessionId);
    this.deps.experience.clearSessionRecall(sessionId);
    this.ctx.store.updateSession(sessionId, { state: 'closed', closedAt: this.ctx.now() });
    const updated = this.ctx.store.getSession(sessionId);
    if (updated) this.ctx.emit('session/updated', { session: updated });
  }

  private markHostShutdown(turn: ActiveTurnState): void {
    const { store } = this.ctx;
    const { taskId, seatId, deliveredSeqs } = turn;
    this.pendingRecalls.delete(turn);
    store.tx(() => {
      store.setDeliveryState(taskId, seatId, deliveredSeqs, 'unknown_outcome', this.ctx.now());
      store.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: 'host_shutdown' });
    });
    const seat = store.getSeat(taskId, seatId);
    if (seat) this.ctx.emit('seat/updated', { seat });
  }

  private estimatedContext(model: ModelRef): EngineSession['context'] {
    const w = this.ctx.store.modelContextWindow(model.backend, model.modelId);
    return w === null ? null : contextUsage(null, w, 'unknown', 'estimated', this.ctx.now());
  }

  private async openSeatSession(seat: Seat): Promise<{ handle: SessionHandle; relayContext: string | null }> {
    const { store } = this.ctx;
    const task = store.getTask(seat.taskId)!;
    const origin = forkOrigin(store, seat.taskId);
    const isolated = origin !== null && origin.isolatedWorktree !== false;
    const integration = seat.role === 'member' || isolated ? store.worktree(seat.taskId, null) : null;
    if (isolated && !integration) throw new KernelError('conflict', '分叉任务的独立工作树已不可用');
    const cwd = seat.worktree?.path ?? integration?.path ?? task.projectDir ?? os.tmpdir();
    const prevs = store.sessionsOfSeat(seat.taskId, seat.id);
    const prev = prevs.at(-1) ?? null;
    const latestNative = [...prevs].reverse().find((s) => s.nativeId) ?? null;
    const isRelay = this.summaryRelayPending.delete(seat.id);
    const isReset = this.freshSessionPending.delete(seat.id);
    const resumeFrom = !isRelay && !isReset && latestNative && latestNative.backend === seat.model.backend && latestNative.cwd === cwd ? latestNative : null;
    const ref = latestNative ?? prev;
    const reason = (resumed: boolean): EngineSession['successionReason'] => !prev ? null : isRelay ? 'summary_relay' : prev.state === 'crashed' ? 'crash_restart' : ref && ref.backend !== seat.model.backend ? 'manual_reassign' : ref && (ref.model.modelId !== seat.model.modelId || ref.model.effort !== seat.model.effort) ? 'model_switch' : resumed || isReset ? null : 'summary_relay';

    if (resumeFrom) {
      const sameModel = resumeFrom.model.modelId === seat.model.modelId && resumeFrom.model.effort === seat.model.effort;
      try {
        return { handle: await this.openSessionRow(seat, task, cwd, prev, resumeFrom.nativeId, reason(true), sameModel ? resumeFrom.context : this.estimatedContext(seat.model), resumeFrom.inputCache), relayContext: null };
      } catch (err) {
        if (this.ctx.isClosed() || classifyFailure(err instanceof Error ? err.message : String(err)) === 'content_policy') throw err;
        this.ctx.emit('kernel/notice', { level: 'warn', message: `@${seat.handle} 的上下文无法恢复（${(err instanceof Error ? err.message : String(err)).slice(0, 120)}），已开新会话并附近期进展摘要接力；更早的对话细节可能需要重新说明。`, taskId: seat.taskId });
        const latest = store.sessionsOfSeat(seat.taskId, seat.id).at(-1) ?? prev;
        return { handle: await this.openSessionRow(seat, task, cwd, latest, null, 'summary_relay', this.estimatedContext(seat.model)), relayContext: checkpointRelay(store, seat) ?? this.summaryRelayText(seat.taskId, 'restore_failed') };
      }
    }
    const handle = await this.openSessionRow(seat, task, cwd, prev, null, reason(false), this.estimatedContext(seat.model));
    const relayContext = isReset ? null : checkpointRelay(store, seat) ?? (prev ? this.summaryRelayText(seat.taskId, isRelay ? 'compacted' : 'fresh') : null);
    return { handle, relayContext };
  }

  private summaryRelayText(taskId: TaskId, why: 'compacted' | 'restore_failed' | 'fresh'): string | null {
    const recent = this.ctx.store.page(taskId, undefined, 12).filter(
      (e) => !(e.kind === 'system' && (e.payload as { type?: string } | null)?.type === 'experience_recalled'),
    );
    if (!recent.length) return null;
    const head = why === 'compacted' ? '上一会话已压缩重开' : why === 'restore_failed' ? '上一会话的原生上下文无法恢复，已换新会话' : '这是你在本任务中的新会话（此前的会话已结束）';
    return `[摘要接力包：${head}，以下是近期看板关键进展]\n${recent.map((e) => `- [#${e.seq}] ${e.body.replace(/\s+/g, ' ').slice(0, 140)}`).join('\n')}`;
  }

  private async openSessionRow(seat: Seat, task: Task, cwd: string, previous: EngineSession | null, resumeNativeId: string | null, successionReason: EngineSession['successionReason'], context: EngineSession['context'], inputCache?: EngineSession['inputCache']): Promise<SessionHandle> {
    const { store } = this.ctx;
    const sessionId = newId('es') as EngineSessionId;
    store.insertSession({ id: sessionId, taskId: seat.taskId, seatId: seat.id, backend: seat.model.backend, nativeId: null, model: seat.model, cwd, state: 'starting', successionReason, previousSessionId: previous?.id ?? null, context, inputCache, rate: null, pid: null, createdAt: this.ctx.now(), closedAt: null });
    this.sessionToSeat.set(sessionId, { taskId: seat.taskId, seatId: seat.id });
    this.rateMeters.set(sessionId, new TokenRateMeter({ durationReported: seat.model.backend === 'claude-code' }));

    const fail = () => {
      this.sessionToSeat.delete(sessionId); this.rateMeters.delete(sessionId); this.mcpServer?.revokeSeat(seat.id);
      store.updateSession(sessionId, { state: this.ctx.isClosed() ? 'closed' : 'crashed', closedAt: this.ctx.now() });
      const session = store.getSession(sessionId); if (session) this.ctx.emit('session/updated', { session });
    };
    const mcpServers = this.mcpServer ? [this.mcpServer.buildServerSpec(seat.taskId, seat.id, seat.role, { SWARM_PORT_OFFSET: String(this.ctx.worktrees.portOffsetForSeat(seat.id)) })] : [];
    const adapter = this.ctx.adapters[seat.model.backend];
    let handle: SessionHandle, sandbox = false;
    const leadFullAccess = isLeadFullAccess(store, seat.taskId);
    const permissions = this.permissionsFor(seat, leadFullAccess);
    try {
      sandbox = await this.wantSandbox(seat, permissions.permission);
      handle = await adapter.open({
        sessionId, cwd, modelId: seat.model.modelId, effort: seat.model.effort, sandbox, ...permissions,
        systemAppend: buildSystemPrompt(task, seat, this.deps.experience.buildPromptSection(task, seat), leadFullAccess),
        mcpServers, trimUserExtensions: seat.role === 'member', resumeNativeId, addDirs: [],
      });
    } catch (err) { fail(); throw err; }

    try {
      const holder = handle.nativeId ? store.sessionByNative(seat.model.backend, handle.nativeId) : null;
      if (holder && holder.id !== sessionId && (holder.state === 'starting' || holder.state === 'ready') && !this.handles.has(holder.id)) {
        store.updateSession(holder.id, { state: 'closed', closedAt: this.ctx.now() });
      }
      store.transferNativeId(seat.model.backend, handle.nativeId, sessionId);
      store.updateSession(sessionId, { pid: handle.pid, state: 'ready' });
      store.updateSeat(seat.taskId, seat.id, { currentSessionId: sessionId });
    } catch (err) { await adapter.close(handle).catch(() => undefined); fail(); throw err; }

    this.handles.set(sessionId, handle);
    this.sessionPermissions.set(sessionId, permissions);
    this.deps.ledger.markSandboxSession(sessionId, sandbox);
    this.ctx.emit('session/updated', { session: store.getSession(sessionId)! });
    this.ctx.emit('seat/updated', { seat: store.getSeat(seat.taskId, seat.id)! });
    return handle;
  }

  private buildTurnExperienceRecall(seat: Seat, sessionId: EngineSessionId, deliveredSeqs: readonly number[]): RecallTurnResult | null {
    const task = this.ctx.store.getTask(seat.taskId);
    if (!task?.projectDir) return null;
    const events = this.ctx.store.eventsBySeqs(seat.taskId, [...deliveredSeqs]);
    const triggerEvents = events.filter((e) =>
      e.kind === 'user_message'
      || e.kind === 'review_request'
      || (e.kind === 'handoff' && (e.payload as { type?: string } | null)?.type === 'assign'));
    if (triggerEvents.length === 0) return null;

    const textParts: string[] = [];
    const extraPaths: string[] = [];
    for (const ev of triggerEvents) {
      if (ev.body) textParts.push(ev.body);
      const payload = ev.payload as {
        diffStat?: unknown;
        attachments?: Array<{ relativePath?: unknown }>;
      } | null;
      if (typeof payload?.diffStat === 'string' && payload.diffStat.trim()) {
        textParts.push(payload.diffStat);
      }
      if (Array.isArray(payload?.attachments)) {
        for (const att of payload.attachments) {
          if (typeof att?.relativePath === 'string' && att.relativePath.trim()) {
            extraPaths.push(att.relativePath.trim());
          }
        }
      }
    }
    const latestSeat = this.ctx.store.getSeat(seat.taskId, seat.id) ?? seat;
    return this.deps.experience.recallForTurn({
      task,
      seat: latestSeat,
      sessionId,
      text: textParts.join('\n'),
      paths: extraPaths,
      autoCommit: false,
    });
  }

  hasCancelledLaunch(seatId: SeatId): boolean { return this.cancelledLaunches.has(seatId); }

  /** 取消了 launchState 为 sending 的回合后调用：阻止同一岗位在旧 send 收口前重用该会话。 */
  holdCancelledLaunch(turn: ActiveTurnState): void {
    if (turn.launchState === 'sending') this.cancelledLaunches.set(turn.seatId, { turn, ended: false });
  }

  private releaseCancelledLaunch(turn: ActiveTurnState): void {
    if (this.cancelledLaunches.get(turn.seatId)?.turn !== turn) return;
    this.cancelledLaunches.delete(turn.seatId);
    if (!this.ctx.isClosed()) this.ctx.drainQueue();
  }

  async executeTurn(seat: Seat, turnState: ActiveTurnState): Promise<void> {
    const { store } = this.ctx;
    try {
      const ready = this.deps.wtFlow.needsWorktree(seat) ? await this.deps.wtFlow.ensureSeatWorktree(seat.taskId, seat.id) : seat;
      if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState)) return;
      let { handle, relayContext } = await this.ensureHandle(ready, turnState);
      while (this.deps.turns.isCurrent(seat.id, turnState)) {
        const current = store.getSeat(seat.taskId, seat.id);
        if (!current || this.sessionPermissionsMatch(current, handle.sessionId)) break;
        ({ handle, relayContext } = await this.ensureHandle(current, turnState));
      }
      if (this.ctx.isClosed()) return;
      if (!this.deps.turns.isCurrent(seat.id, turnState)) {
        if (store.getTask(seat.taskId)?.status === 'archived') await this.dropSeatSession(store.getSeat(seat.taskId, seat.id)!);
        return;
      }
      turnState.sessionId = handle.sessionId;
      const capture = this.deps.checkpoints.captureBefore(turnState, ready);
      if (capture) {
        await capture;
        if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState)) return;
      }
      const batch = formatMailboxBatch(store, seat.taskId, turnState.deliveredSeqs, seat.role === 'lead');
      const recall = this.buildTurnExperienceRecall(ready, handle.sessionId, turnState.deliveredSeqs);
      const turnText = [relayContext, batch.text, recall?.text].filter(Boolean).join('\n\n');
      if (recall) this.pendingRecalls.set(turnState, recall);
      turnState.launchState = 'sending';
      const turnId = await this.ctx.adapters[seat.model.backend].send(handle, {
        text: turnText,
        images: batch.images.length ? batch.images : undefined,
      });
      turnState.launchState = 'sent';
      turnState.turnId = turnId;
      // 发送期间回合被取消（用户关闭提问暂停任务）：确认启动后补发中断，避免模型在暂停状态继续执行。
      if (turnState.cancelled) {
        await this.interruptHandle(handle.sessionId).catch(() => false);
        // 等旧回合的 turn_end 收口（带超时兜底），再放开该岗位，避免旧结束事件误伤新回合。
        const held = this.cancelledLaunches.get(seat.id);
        if (held?.turn === turnState && !held.ended) {
          await new Promise<void>((resolve) => { held.onEnded = resolve; setTimeout(resolve, 5_000).unref(); });
        }
      }
    } catch (err) {
      this.pendingRecalls.delete(turnState);
      if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState) || this.turnFinishes.has(seat.id)) return;
      if (turnState.checkpoint) await this.finishClosedCheckpoint(turnState, seat, 'error');
      if (this.ctx.isClosed() || !this.deps.turns.cancelIfCurrent(seat.id, turnState)) return;
      const msg = classifyFailure(turnState.lastError) === 'content_policy' ? turnState.lastError! : err instanceof Error ? err.message : String(err);
      const cls = classifyFailure(msg);
      const statusReason = cls === 'content_policy' ? contentPolicyReason(msg) : cls === 'transient' ? transientReason(seat.model.backend, seat.model.modelId, msg) : msg;
      store.setDeliveryState(seat.taskId, seat.id, turnState.deliveredSeqs, 'failed', this.ctx.now());
      if (store.getSeat(seat.taskId, seat.id)?.lifecycle === 'failed_provisioning') {
        this.notifyLeadOfMemberFailure(seat, statusReason);
        this.ctx.drainQueue();
        return;
      }
      store.updateSeat(seat.taskId, seat.id, { runtime: cls === 'quota' ? 'quota_blocked' : 'failed', statusReason });
      this.ctx.emit('seat/updated', { seat: store.getSeat(seat.taskId, seat.id)! });
      if (cls === 'quota') this.deps.gates.raiseQuotaBlocked(seat.taskId, seat, this.deps.gates.quotaResetsAt(seat.model.backend), this.ctx.now());
      const delegated = cls === 'quota' ? seat.role === 'member' && isLeadFullAccess(store, seat.taskId) : this.notifyLeadOfMemberFailure(seat, statusReason);
      if (!delegated) this.ctx.emit('kernel/notice', {
        level: cls === 'other' ? 'error' : 'warn', taskId: seat.taskId,
        message: cls === 'quota' ? `@${seat.handle}（${seat.model.backend}）额度耗尽：${msg}（不做跨后端回退，请等待重置或手动换人）` : `@${seat.handle} 回合启动失败：${statusReason}`,
      });
      this.ctx.drainQueue();
    } finally {
      this.releaseCancelledLaunch(turnState);
    }
  }

  private onAdapterControl(ctrl: AdapterControl): void {
    const ref = this.sessionToSeat.get(ctrl.sessionId);
    if (!ref) return;
    if (ctrl.type === 'write_lock') {
      this.ctx.store.updateSeatExt(ref.taskId, ref.seatId, { frozenReason: ctrl.frozen ? ctrl.reason : null });
      if (ctrl.frozen) this.ctx.emit('kernel/notice', { level: 'warn', message: `@${this.ctx.store.getSeat(ref.taskId, ref.seatId)?.handle ?? ref.seatId} 工作树写锁已冻结（${ctrl.reason}）。`, taskId: ref.taskId });
      else this.ctx.drainQueue();
    } else if (ctrl.type === 'background') {
      this.bgTasks.set(ctrl.sessionId, ctrl.running);
      if (ctrl.running === 0) this.deps.checkStall(ref.taskId);
    }
  }

  private commitPendingRecall(turn: ActiveTurnState, sessionId: EngineSessionId): void {
    const pendingRecall = this.pendingRecalls.get(turn);
    if (!pendingRecall) return;
    this.pendingRecalls.delete(turn);
    let committed = false;
    try {
      committed = pendingRecall.commit({ trackSession: this.handles.has(sessionId) });
    } catch {
      this.ctx.emit('kernel/notice', { level: 'warn', message: '经验主动召回命中计数写入失败，已跳过统计以不影响当前回合。', taskId: turn.taskId });
    }
    if (!committed || pendingRecall.items.length === 0) return;
    try {
      const seat = this.ctx.store.getSeat(turn.taskId, turn.seatId);
      if (!seat) return;
      const titles = pendingRecall.items.map((x) => `「${x.entry.title}」`).join('、');
      const payload: ExperienceRecalledEventPayload = {
        type: 'experience_recalled',
        projectDir: pendingRecall.projectDir,
        seatId: seat.id,
        seatHandle: seat.handle,
        turnId: turn.turnId,
        entries: pendingRecall.items.map(({ entry, matchedBy }) => ({
          id: entry.id,
          scope: entry.scope,
          seatHandle: entry.seatHandle,
          category: entry.category,
          title: entry.title,
          matchedBy,
        })),
      };
      const ev = this.ctx.store.appendEvent({
        taskId: turn.taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: `已为 @${seat.handle} 主动召回 ${pendingRecall.items.length} 条工作区经验：${titles}`,
        payload,
        turnId: turn.turnId,
        createdAt: this.ctx.now(),
      });
      this.ctx.emit('board/appended', { event: ev });
    } catch {
      // Best-effort UI visibility event; never disrupt turn execution
    }
  }

  private onNormEvent(ev: NormEvent): void {
    if (this.ctx.isClosed() || this.closingSessions.has(ev.sessionId)) return;
    const ref = this.sessionToSeat.get(ev.sessionId);
    if (!ref) return;
    const { store } = this.ctx;
    this.ctx.emit('engine/event', { taskId: ref.taskId, seatId: ref.seatId, event: ev });
    const rate = this.rateMeters.get(ev.sessionId)?.onEvent(ev);
    if (rate) { store.updateSession(ev.sessionId, { rate }); const s = store.getSession(ev.sessionId); if (s) this.ctx.emit('session/updated', { session: s }); }
    const turn = this.deps.turns.get(ref.seatId);
    const contentBlocked = turn?.sessionId === ev.sessionId && classifyFailure(turn.lastError) === 'content_policy';
    // Some adapters follow a policy error with a generic "turn failed" event.
    if (ev.type !== 'error' || !contentBlocked) this.deps.turns.applyEvent(ref.seatId, ev);
    if (ev.type === 'text_delta' || ev.type === 'thought_delta' || ev.type === 'message' || ev.type === 'tool_call' || ev.type === 'approval_request') {
      const activeTurn = this.deps.turns.get(ref.seatId);
      if (activeTurn && activeTurn.sessionId === ev.sessionId) this.commitPendingRecall(activeTurn, ev.sessionId);
    }

    switch (ev.type) {
      case 'session_ready': {
        store.transferNativeId(ev.backend, ev.nativeId, ev.sessionId);
        store.updateSession(ev.sessionId, { state: 'ready' });
        const s = store.getSession(ev.sessionId); if (s) this.ctx.emit('session/updated', { session: s });
        break;
      }
      case 'usage': {
        const sess = store.getSession(ev.sessionId);
        if (!sess) break;
        const modelId = ev.modelId ?? sess.model.modelId, inc = ev.context;
        if (inc.windowTokens !== null && inc.windowProvenance === 'reported') store.recordModelContextWindow(sess.backend, modelId, inc.windowTokens, 'usage', ev.at);
        const inputCache = ev.sessionTotals ? inputCacheUsage(ev.backend, ev.sessionTotals) : null;
        if (modelId !== sess.model.modelId) {
          if (inputCache) {
            store.updateSession(ev.sessionId, { inputCache });
            this.ctx.emit('session/updated', { session: { ...sess, inputCache } });
          }
          break;
        }
        const prev = sess.context;
        const cached = inc.windowTokens === null && !prev?.windowTokens ? store.modelContextWindow(sess.backend, modelId) : null;
        const context = contextUsage(inc.usedTokens, inc.windowTokens ?? prev?.windowTokens ?? cached, inc.usedProvenance, inc.windowTokens !== null ? inc.windowProvenance : prev?.windowTokens ? prev.windowProvenance : 'estimated', inc.updatedAt);
        const patch = { context, ...(inputCache ? { inputCache } : {}) };
        store.updateSession(ev.sessionId, patch);
        this.ctx.emit('session/updated', { session: { ...sess, ...patch } });
        break;
      }
      case 'quota': store.insertQuota(ev.snapshot); this.ctx.emit('quota/updated', { snapshot: ev.snapshot }); break;
      case 'title': {
        const task = store.getTask(ref.taskId);
        const seat = store.getSeat(ref.taskId, ref.seatId);
        const nextTitle = ev.title.replace(/\s+/g, ' ').trim().slice(0, 60);
        if (!task || !seat || seat.role !== 'lead' || !nextTitle) break;
        const firstUser = store.getEvent(ref.taskId, 1 as BoardSeq);
        const fallbackTitle = firstUser?.kind === 'user_message' ? deriveTitle(firstUser.body) : null;
        if (task.title === '新任务' || (fallbackTitle !== null && task.title === fallbackTitle)) {
          store.updateTask(ref.taskId, { title: nextTitle }, ev.at);
          const updated = store.getTask(ref.taskId);
          if (updated) this.ctx.emit('task/updated', { task: updated });
        }
        break;
      }
      case 'tool_call': if (ev.kind === 'execute') { const cmd = (ev.input as { command?: unknown } | null)?.command; this.deps.ledger.onShellCall(ref.seatId, ev.sessionId, ev.toolCallId, typeof cmd === 'string' ? cmd : null); } break;
      case 'tool_update': if (ev.status === 'denied' || ev.status === 'failed') this.deps.ledger.onToolFinished(ref.seatId, ev.toolCallId, ev.status, ev.error); break;
      case 'approval_request': this.deps.ledger.onApprovalRequest(ref.seatId, ev.toolCallId); this.deps.approvals.handleRequest(ref.taskId, ref.seatId, ev); break;
      case 'turn_end': this.handleTurnEnd(ref.taskId, ref.seatId, contentBlocked ? { ...ev, stopReason: 'error' } : ev); break;
      case 'session_closed': {
        this.handles.delete(ev.sessionId);
        this.sessionPermissions.delete(ev.sessionId);
        this.deps.experience.clearSessionRecall(ev.sessionId);
        this.deps.ledger.markSandboxSession(ev.sessionId, false);
        this.deps.approvals.expireSession(ev.sessionId);
        store.updateSession(ev.sessionId, { state: ev.exitCode !== 0 && ev.exitCode !== null ? 'crashed' : 'closed', closedAt: ev.at });
        const s = store.getSession(ev.sessionId); if (s) this.ctx.emit('session/updated', { session: s });
        break;
      }
    }
  }

  private handleTurnEnd(taskId: TaskId, seatId: SeatId, ev: Extract<NormEvent, { type: 'turn_end' }>): void {
    const held = this.cancelledLaunches.get(seatId);
    if (held && held.turn.sessionId === ev.sessionId) { held.ended = true; held.onEnded?.(); }
    const turn = this.deps.turns.get(seatId);
    if (this.turnFinishes.has(seatId) || (turn && turn.sessionId !== ev.sessionId)) return;
    const seat = this.ctx.store.getSeat(taskId, seatId);
    const steer = turn ? this.deps.pendingSteer(seatId) : undefined;
    const capture = () => turn && seat ? this.deps.checkpoints.captureAfter(turn, seat) : undefined;
    const pending = steer ? steer.then(capture) : capture();
    if (!pending) {
      this.finalizeTurnEnd(taskId, seatId, ev);
      return;
    }
    const finish = pending.then(() => {
      this.turnFinishes.delete(seatId);
      if (this.deps.turns.isCurrent(seatId, turn!)) this.finalizeTurnEnd(taskId, seatId, ev);
    });
    this.turnFinishes.set(seatId, finish);
    void finish.catch(() => this.ctx.emit('kernel/notice', { taskId, level: 'error', message: '无法保存回合结束记录。' }));
  }

  private finishClosedCheckpoint(turn: ActiveTurnState, seat: Seat, stopReason: 'interrupted' | 'error'): Promise<void> {
    const pending = this.turnFinishes.get(seat.id);
    if (pending) return pending;
    const finish = Promise.resolve(this.deps.checkpoints.captureAfter(turn, seat)).then(() => {
      this.deps.turns.appendFinal(turn, seat, {
        type: 'turn_end', sessionId: turn.sessionId, backend: turn.backend, turnId: turn.turnId,
        stopReason, at: this.ctx.now(), totals: null, durationMs: null,
      });
    }).finally(() => this.turnFinishes.delete(seat.id));
    this.turnFinishes.set(seat.id, finish);
    return finish;
  }

  private finalizeTurnEnd(taskId: TaskId, seatId: SeatId, ev: Extract<NormEvent, { type: 'turn_end' }>): void {
    if (this.ctx.isClosed()) return;
    const { store } = this.ctx;
    const turn = this.deps.turns.take(seatId);
    this.deps.clearSteerLock(seatId);
    const seat = store.getSeat(taskId, seatId);
    if (!seat) return;
    if (ev.totals) {
      const cache = turn && ev.backend !== 'codex' ? inputCacheUsage(ev.backend, ev.totals) : null;
      store.addSessionStats(ev.sessionId, ev.totals.inputTokens, ev.totals.outputTokens, cache);
      store.addSegmentOutputTokens(taskId, seatId, turn?.segmentId ?? null, ev.totals.outputTokens);
      if (cache) {
        const session = store.getSession(ev.sessionId);
        if (session) this.ctx.emit('session/updated', { session });
      }
    }

    const contentBlocked = classifyFailure(turn?.lastError) === 'content_policy';
    const willRetry = ev.stopReason === 'error' && !contentBlocked && store.seatExt(taskId, seatId).crashCount + 1 < this.deps.maxCrashRestarts;
    if (turn) {
      const st = ev.stopReason === 'quota_exhausted' ? 'failed' : ev.stopReason === 'error' ? (willRetry ? 'pending' : 'failed') : 'consumed';
      store.setDeliveryState(taskId, seatId, turn.deliveredSeqs, st, ev.at);
      if (st === 'consumed') store.updateSeat(taskId, seatId, { lastReadSeq: Math.max(...turn.deliveredSeqs, seat.lastReadSeq ?? 0) as BoardSeq });
      if (st === 'consumed') this.commitPendingRecall(turn, ev.sessionId);
      else this.pendingRecalls.delete(turn);
      this.deps.turns.appendFinal(turn, seat, ev);
    }

    if (ev.stopReason === 'quota_exhausted') {
      const resetsAt = this.deps.gates.quotaResetsAt(seat.model.backend);
      const reason = `${seat.model.backend} 额度已耗尽${resetsAt !== null ? `（预计 ${formatLocalDateTime(resetsAt, ev.at)} 恢复）` : ''}；不做跨后端自动回退，请等待重置或手动换人。`;
      store.updateSeat(taskId, seatId, { runtime: 'quota_blocked', statusReason: reason });
      this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
      this.deps.gates.raiseQuotaBlocked(taskId, seat, resetsAt, ev.at);
      if (seat.role === 'lead' || !isLeadFullAccess(store, taskId)) this.ctx.emit('kernel/notice', { level: 'warn', message: `@${seat.handle}：${reason}`, taskId });
    } else if (ev.stopReason === 'interrupted') {
      store.updateSeat(taskId, seatId, { runtime: 'idle' });
      this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
    } else if (ev.stopReason === 'error') {
      const crashes = store.seatExt(taskId, seatId).crashCount + 1;
      store.updateSeatExt(taskId, seatId, { crashCount: crashes });
      const tr = turn?.lastError && classifyFailure(turn.lastError) === 'transient' ? transientReason(seat.model.backend, seat.model.modelId, turn.lastError) : null;
      if (!willRetry) {
        const reason = contentBlocked ? contentPolicyReason(turn!.lastError!) : tr ? `${tr}（已自动重试 ${crashes} 次）` : `连续失败 ${crashes} 次，已停止自动重试${turn?.lastError ? `：${turn.lastError.slice(0, 200)}` : ''}`;
        store.updateSeat(taskId, seatId, { runtime: 'failed', statusReason: reason });
        this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
        if (!this.notifyLeadOfMemberFailure(seat, reason)) this.ctx.emit('kernel/notice', { level: tr || contentBlocked ? 'warn' : 'error', message: `@${seat.handle} ${reason}`, taskId });
      } else {
        const reason = tr ? `${tr}（自动重试第 ${crashes}/${this.deps.maxCrashRestarts} 次）` : `回合异常结束（第 ${crashes}/${this.deps.maxCrashRestarts} 次）`;
        store.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: reason });
        this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
      }
      queueMicrotask(() => { if (!this.ctx.isClosed()) { this.ctx.drainQueue(); this.deps.checkStall(taskId); } });
      return;
    } else {
      store.updateSeatExt(taskId, seatId, { crashCount: 0 });
      store.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: null });
      this.ctx.emit('seat/updated', { seat: store.getSeat(taskId, seatId)! });
    }

    const summary = this.deps.ledger.take(seat.id, seat.handle);
    if (summary) this.ctx.emit('board/appended', { event: store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: AutoApprovalLedger.bodyOf(summary), payload: summary, turnId: turn?.turnId ?? ev.turnId, createdAt: this.ctx.now() }) });
    void this.checkForeignCommit(taskId, seat);
    this.ctx.drainQueue();
    this.deps.checkStall(taskId);
  }

  private async checkForeignCommit(taskId: TaskId, seat: Seat): Promise<void> {
    try {
      const moved = await this.ctx.worktrees.detectForeignCommit(taskId, seat.id);
      if (!moved) return;
      const message = `@${seat.handle} 私自执行了 git commit（HEAD ${moved.from.slice(0, 7)} → ${moved.to.slice(0, 7)}）。内核会在交付时代提交，不会自动回滚；请检查该提交是否符合预期。`;
      this.ctx.emit('kernel/notice', { level: 'warn', message, taskId });
      this.ctx.emit('board/appended', { event: this.ctx.store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: message, createdAt: this.ctx.now() }) });
    } catch { /* ignore */ }
  }
}
