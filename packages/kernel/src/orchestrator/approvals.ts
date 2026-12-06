import type { ApprovalBatchItem, ApprovalDecision, ApprovalId, ApprovalRequest, BackendKind, EngineSessionId, NormEvent, SeatId, SessionHandle, TaskAllowEntry, TaskId } from '@swarmide/shared';
import { ApprovalDeliveryError, isApprovalRaw, type ApprovalRaw } from '../adapters/approval-raw';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import type { AutoApprovalLedger } from './auto-approval-ledger';
import { effectiveSeatPermission, emitSeat, isLeadFullAccess, requireSeat, requireTask, type OrchestratorContext } from './context';
import { reviewCommandWithTypeSafe, type AiCommandReviewer } from './decision-reviewer';
import { readStoredPermissionSettings, resolveAiAutoApproval } from './permission-settings';
import { describeSessionApproval, evaluatePolicy, isGitCommitCommand, isSandboxEscapeInput, NON_COMMAND_SESSION_REASON, withSessionHints } from './policy';
import { isVerifiedProjectScript, systemProjectScriptEnv, type ProjectScriptEnv } from './project-scripts';
import { displayPattern, type ShellSegment } from './shell-safety';

export interface ApprovalDeskDeps {
  isForceReadOnly(taskId: TaskId, seatId: SeatId): boolean;
  getHandle(sessionId: EngineSessionId): SessionHandle | undefined;
  hasActiveTurn(seatId: SeatId): boolean;
}

export class ApprovalDesk {
  private readonly responding = new Set<ApprovalId>();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: ApprovalDeskDeps,
    private readonly ledger: AutoApprovalLedger,
    private readonly scriptEnv: ProjectScriptEnv = systemProjectScriptEnv,
    private readonly aiReviewer: AiCommandReviewer = reviewCommandWithTypeSafe,
  ) {}

  private projectScriptCheck(taskId: TaskId, seatId: SeatId, backend: BackendKind, root: string | null, cwd: string | null): ((seg: ShellSegment) => boolean) | undefined {
    if (!root || !cwd || !readStoredPermissionSettings(this.ctx.store).projectScripts || this.ctx.adapters[backend].capabilities.sandbox !== 'none') return undefined;
    const baseSha = this.ctx.store.worktree(taskId, seatId)?.baseSha ?? this.ctx.store.getTask(taskId)?.baseSha ?? null;
    return (seg) => isVerifiedProjectScript(seg, { cwd, root, baseSha }, this.scriptEnv);
  }

  private record(approval: ApprovalRequest): ApprovalRequest {
    this.ctx.store.insertApproval(approval);
    const withHints = withSessionHints(approval);
    this.ctx.emit('approval/updated', { approval: withHints });
    return withHints;
  }

  private async deliverPolicyDecision(
    handle: SessionHandle | undefined,
    taskId: TaskId,
    seatId: SeatId,
    nativeRequestId: string,
    payload: ApprovalDecision,
    allow: boolean,
    ledgerEntry: { command: string | null; title: string; reason: string } | null,
  ): Promise<ApprovalRequest['state']> {
    let state: ApprovalRequest['state'] = allow ? 'approved' : 'denied';
    try {
      if (!handle) throw new Error('审批所属会话已关闭');
      await this.ctx.adapters[handle.backend].respondApproval(handle, nativeRequestId, payload);
    } catch (err) {
      state = err instanceof ApprovalDeliveryError ? err.state : 'expired';
      this.reportDeliveryError(taskId, seatId, err);
    }
    if (ledgerEntry && state !== 'approved') this.ledger.discardPolicy(seatId, ledgerEntry);
    return state;
  }

  handleRequest(taskId: TaskId, seatId: SeatId, ev: Extract<NormEvent, { type: 'approval_request' }>): void {
    const { ctx } = this;
    const seat = ctx.store.getSeat(taskId, seatId), task = ctx.store.getTask(taskId);
    if (!seat || !task) return;

    const raw: ApprovalRaw | null = isApprovalRaw(ev.rawInput) ? ev.rawInput : null;
    const writableRoot = seat.worktree?.path ?? task.projectDir ?? null;
    const cwd = ctx.store.getSession(ev.sessionId)?.cwd ?? writableRoot;
    const base = { id: newId('apr') as ApprovalId, taskId, seatId, sessionId: ev.sessionId, backend: ev.backend, nativeRequestId: ev.nativeRequestId, title: ev.title, command: ev.command, paths: ev.paths, cwd, createdAt: ev.at };

    if (raw?.autoDecision) {
      this.record({ ...base, kind: raw.kind, rawInput: raw.input, hardGate: false, state: raw.autoDecision.decision === 'cancelled' ? 'expired' : raw.autoDecision.decision === 'allow' ? 'approved' : 'denied', decidedBy: 'policy', decidedAt: ev.at });
      return;
    }

    const granted = ctx.store.sessionAllow(taskId, seatId);
    const leadFullAccess = isLeadFullAccess(ctx.store, taskId);
    const forceReadOnly = this.deps.isForceReadOnly(taskId, seatId);
    const permission = effectiveSeatPermission(seat, leadFullAccess, forceReadOnly);
    const decision = evaluatePolicy({
      permission, leadFullAccess,
      charter: granted.length ? { ...seat.charter, autoApproveCommands: [...seat.charter.autoApproveCommands, ...granted] } : seat.charter,
      seatRole: seat.role, writableRoot, cwd, forceReadOnly,
      raw, command: ev.command, paths: ev.paths, projectScript: this.projectScriptCheck(taskId, seatId, seat.model.backend, writableRoot, cwd),
    });
    const handle = this.deps.getHandle(ev.sessionId);
    const rawInput = raw ? raw.input : ev.rawInput;

    if (decision.action !== 'ask') {
      const allow = decision.action === 'approve';
      if (!allow) ctx.emit('kernel/notice', { level: 'warn', message: `已拦截 @${seat.handle} 的操作：${decision.reason}`, taskId });
      const ledgerEntry = allow && !raw?.swarmTool ? this.ledger.recordPolicy(seatId, { command: ev.command, title: ev.title, reason: decision.reason }) : null;
      void (async () => {
        const state = await this.deliverPolicyDecision(handle, taskId, seatId, ev.nativeRequestId, allow ? { decision: 'allow', scope: 'once' } : { decision: 'deny', message: decision.reason }, allow, ledgerEntry);
        this.record({ ...base, kind: decision.kind, rawInput, hardGate: decision.hardGate, state, decidedBy: decision.hardGate || state === 'expired' ? null : 'policy', decidedAt: ctx.now() });
      })();
      return;
    }

    const aiCfg = resolveAiAutoApproval(readStoredPermissionSettings(ctx.store).aiAutoApproval);
    const canAi = aiCfg.enabled && aiCfg.apiKey !== null && permission === 'auto_edit' &&
      decision.kind === 'command' && !decision.hardGate && !raw?.sandboxEscape && raw?.networkHost === undefined &&
      Boolean(ev.command?.trim()) && !isGitCommitCommand(ev.command!) && Boolean(writableRoot);

    const emitPending = () => {
      this.record({ ...base, kind: decision.kind, rawInput, hardGate: decision.hardGate, state: 'pending', decidedBy: null, decidedAt: null });
      ctx.store.updateSeat(taskId, seatId, { runtime: 'awaiting_approval' });
      emitSeat(ctx, taskId, seatId);
    };
    if (!canAi) { emitPending(); return; }

    void (async () => {
      let review;
      try { review = await this.aiReviewer({ apiKey: aiCfg.apiKey!, threshold: aiCfg.threshold, command: ev.command!, writableRoot: writableRoot!, cwd, paths: ev.paths, title: ev.title }); }
      catch (err) { review = { approve: false, reason: `AI 审核异常已回退确认（${err instanceof Error ? err.message : String(err)}）` }; }
      const liveHandle = this.deps.getHandle(ev.sessionId);
      if (!liveHandle) { this.record({ ...base, kind: decision.kind, rawInput, hardGate: decision.hardGate, state: 'expired', decidedBy: null, decidedAt: ctx.now() }); return; }
      const liveSeat = ctx.store.getSeat(taskId, seatId);
      const liveFullAccess = isLeadFullAccess(ctx.store, taskId);
      const livePermission = liveSeat && effectiveSeatPermission(liveSeat, liveFullAccess, this.deps.isForceReadOnly(taskId, seatId));
      if (!liveFullAccess && !review.approve && livePermission === 'auto_edit') { emitPending(); return; }
      if (liveFullAccess || livePermission !== 'auto_edit') { this.handleRequest(taskId, seatId, ev); return; }
      const ledgerEntry = this.ledger.recordPolicy(seatId, { command: ev.command, title: ev.title, reason: review.reason });
      const state = await this.deliverPolicyDecision(liveHandle, taskId, seatId, ev.nativeRequestId, { decision: 'allow', scope: 'once' }, true, ledgerEntry);
      this.record({ ...base, kind: decision.kind, rawInput, hardGate: false, state, decidedBy: state === 'expired' ? null : 'policy', decidedAt: ctx.now() });
    })();
  }

  async resolvePendingForLead(taskId: TaskId): Promise<void> {
    await Promise.allSettled(this.ctx.store.pendingApprovals(taskId).map((req) => {
      if (!isLeadFullAccess(this.ctx.store, taskId)) return;
      const seat = this.ctx.store.getSeat(taskId, req.seatId);
      const writable = seat && effectiveSeatPermission(seat, true, this.deps.isForceReadOnly(taskId, seat.id)) === 'full_access';
      return this.respond(req.id, writable ? { decision: 'allow', scope: 'once' } : { decision: 'deny', message: '只读岗位' }, 'policy');
    }));
  }

  async respond(approvalId: ApprovalId, decision: ApprovalDecision, decidedBy: 'user' | 'policy' = 'user'): Promise<ApprovalRequest> {
    const { ctx } = this;
    const req = ctx.store.getApproval(approvalId);
    if (!req) throw new KernelError('not_found', `approval ${approvalId} not found`);
    if (req.state !== 'pending') throw new KernelError('conflict', `approval ${approvalId} is already ${req.state}`);
    if (this.responding.has(approvalId)) throw new KernelError('conflict', '该审批正在处理');

    const handle = this.deps.getHandle(req.sessionId);
    if (!handle) {
      ctx.store.decideApproval(approvalId, 'expired', null, ctx.now());
      ctx.emit('approval/updated', { approval: withSessionHints(ctx.store.getApproval(approvalId)!) });
      throw new KernelError('conflict', '该审批所属会话已关闭，审批已作废');
    }

    let effective: ApprovalDecision = decision, remembered: string[] = [];
    if (decision.decision === 'allow' && decision.scope === 'session') {
      const info = req.kind === 'command' ? describeSessionApproval(req.command, req.hardGate, isSandboxEscapeInput(req.rawInput), req.cwd) : { sessionPatterns: [], sessionDisabledReason: NON_COMMAND_SESSION_REASON };
      if (info.sessionDisabledReason) {
        effective = { ...decision, scope: 'once' };
        ctx.emit('kernel/notice', { level: 'warn', message: `「本任务允许」未生效，已按单次放行：${info.sessionDisabledReason}`, taskId: req.taskId });
      } else remembered = info.sessionPatterns;
    }

    const native: ApprovalDecision = effective.decision === 'allow' ? { ...effective, scope: 'once' } : effective;
    let state: ApprovalRequest['state'] = effective.decision === 'allow' ? 'approved' : 'denied';
    let deliveryError: string | null = null;
    this.responding.add(approvalId);
    try { await ctx.adapters[handle.backend].respondApproval(handle, req.nativeRequestId, native); }
    catch (err) { state = err instanceof ApprovalDeliveryError ? err.state : 'expired'; deliveryError = this.reportDeliveryError(req.taskId, req.seatId, err); }
    finally { this.responding.delete(approvalId); }

    if (ctx.store.getApproval(approvalId)?.state !== 'pending') throw new KernelError('conflict', '审批所属会话已关闭，审批已作废');
    const seat = ctx.store.getSeat(req.taskId, req.seatId);
    ctx.store.tx(() => {
      ctx.store.decideApproval(approvalId, state, deliveryError === null ? decidedBy : null, ctx.now(), decidedBy === 'policy' && deliveryError === null);
      if (state === 'approved' && remembered.length && seat) ctx.store.addSessionAllow(req.taskId, req.seatId, remembered, ctx.now());
    });
    if (state === 'approved' && remembered.length && seat) {
      ctx.emit('kernel/notice', { level: 'info', message: `已为 @${seat.handle} 记住本任务白名单：${remembered.map(displayPattern).join('、')}`, taskId: req.taskId });
    }
    const updated = withSessionHints(ctx.store.getApproval(approvalId)!);
    ctx.emit('approval/updated', { approval: updated });
    if (seat && seat.runtime === 'awaiting_approval' && ctx.store.pendingApprovalsOfSession(req.sessionId).length === 0 && this.deps.hasActiveTurn(seat.id)) {
      ctx.store.updateSeat(req.taskId, req.seatId, { runtime: 'running' });
      emitSeat(ctx, req.taskId, req.seatId);
    }
    if (deliveryError !== null) throw new KernelError('conflict', deliveryError);
    return updated;
  }

  async respondBatch(approvalIds: ApprovalId[], decision: ApprovalDecision): Promise<ApprovalBatchItem[]> {
    const results: ApprovalBatchItem[] = [], seen = new Set<ApprovalId>();
    for (const approvalId of approvalIds) {
      if (seen.has(approvalId)) continue;
      seen.add(approvalId);
      const req = this.ctx.store.getApproval(approvalId);
      if (!req) { results.push({ approvalId, ok: false, error: '审批不存在' }); continue; }
      if (decision.decision === 'allow') {
        const h = withSessionHints(req);
        const skipped = h.networkEgress ? 'network' : h.sandboxEscape ? 'sandbox_escape' : req.hardGate ? 'hard_gate' : null;
        if (skipped) { results.push({ approvalId, ok: false, skipped }); continue; }
      }
      try { results.push({ approvalId, ok: true, approval: await this.respond(approvalId, decision.decision === 'allow' ? { decision: 'allow', scope: 'once' } : decision) }); }
      catch (err) { results.push({ approvalId, ok: false, error: err instanceof Error ? err.message : String(err) }); }
    }
    return results;
  }

  private reportDeliveryError(taskId: TaskId, seatId: SeatId, error: unknown): string {
    const message = `@${this.ctx.store.getSeat(taskId, seatId)?.handle ?? seatId} 的审批未按请求生效：${error instanceof Error ? error.message : String(error)}`;
    this.ctx.emit('kernel/notice', { level: 'error', message, taskId });
    return message;
  }

  expireSession(sessionId: EngineSessionId): void {
    const now = this.ctx.now();
    for (const a of this.ctx.store.pendingApprovalsOfSession(sessionId)) {
      this.ctx.store.decideApproval(a.id, 'expired', null, now);
      this.ctx.emit('approval/updated', { approval: withSessionHints(this.ctx.store.getApproval(a.id)!) });
    }
  }

  listTaskAllowlist(taskId: TaskId): TaskAllowEntry[] {
    requireTask(this.ctx.store, taskId);
    return this.ctx.store.taskSessionAllow(taskId).map((e) => ({
      seatId: e.seatId, handle: this.ctx.store.getSeat(taskId, e.seatId)?.handle ?? e.seatId,
      pattern: e.pattern, display: displayPattern(e.pattern), createdAt: e.createdAt,
    }));
  }

  revokeTaskAllow(taskId: TaskId, seatId: SeatId, pattern: string): TaskAllowEntry[] {
    requireSeat(this.ctx.store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    this.ctx.store.removeSessionAllow(taskId, seatId, pattern);
    return this.listTaskAllowlist(taskId);
  }
}
