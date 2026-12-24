import { DEFAULT_APPROVAL_DENIAL } from '@swarmide/shared';
import { appendUserMessage } from './mailbox/user-input';
import type {
  ApprovalBatchItem,
  ApprovalDecision,
  ApprovalId,
  ApprovalRequest,
  BackendKind,
  EngineSessionId,
  NormEvent,
  SeatId,
  SessionHandle,
  TaskAllowEntry,
  TaskId,
} from '@swarmide/shared';
import { ApprovalDeliveryError, isApprovalRaw, type ApprovalRaw } from '../adapters/approval-raw';
import { KernelError } from '../errors';
import { newId } from '../util/ids';
import { leadIntegrationWorktree, leadUsesIntegrationWorktree } from '../util/lead-worktree';
import type { AutoApprovalLedger } from './auto-approval-ledger';
import {
  effectiveSeatPermission,
  emitSeat,
  isUnattendedLead,
  requireSeat,
  requireTask,
  type ActiveTurnState,
  type OrchestratorContext,
} from './context';
import { reviewCommandWithTypeSafe, type AiCommandReviewer } from './decision-reviewer';
import { readStoredPermissionSettings, resolveAiAutoApproval } from './permission-settings';
import {
  describeSessionApproval,
  evaluatePolicy,
  isGitCommitCommand,
  isSandboxEscapeInput,
  NON_COMMAND_SESSION_REASON,
  withSessionHints,
} from './policy';
import { preverifyProjectScripts, systemProjectScriptEnv, type ProjectScriptEnv } from './checks/project-scripts';
import { displayPattern, type ShellSegment } from './shell-safety';

export interface ApprovalDeskDeps {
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

  private canUseProjectScripts(backend: BackendKind, root: string | null, cwd: string | null): boolean {
    return Boolean(
      root &&
      cwd &&
      readStoredPermissionSettings(this.ctx.store).projectScripts &&
      this.ctx.adapters[backend].capabilities.sandbox === 'none',
    );
  }

  private record(approval: ApprovalRequest): ApprovalRequest {
    this.ctx.store.workflow.insertApproval(approval);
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
    discardLedgerEntry?: () => void,
  ): Promise<ApprovalRequest['state']> {
    let state: ApprovalRequest['state'] = allow ? 'approved' : 'denied';
    try {
      if (!handle) throw new Error('审批所属会话已关闭');
      await this.ctx.adapters[handle.backend].respondApproval(handle, nativeRequestId, payload);
    } catch (err) {
      state = err instanceof ApprovalDeliveryError ? err.state : 'expired';
      this.reportDeliveryError(taskId, seatId, err);
    }
    if (state !== 'approved') discardLedgerEntry?.();
    return state;
  }

  handleRequest(taskId: TaskId, seatId: SeatId, ev: Extract<NormEvent, { type: 'approval_request' }>, turn?: ActiveTurnState): void {
    const { ctx } = this;
    const seat = ctx.store.tasks.getSeat(taskId, seatId),
      task = ctx.store.tasks.getTask(taskId);
    if (!seat || !task) return;

    const raw: ApprovalRaw | null = isApprovalRaw(ev.rawInput) ? ev.rawInput : null;
    const leadIsolated = seat.role === 'lead' && leadUsesIntegrationWorktree(ctx.store, taskId);
    const writableRoot =
      seat.worktree?.path ?? (leadIsolated ? (leadIntegrationWorktree(ctx.store, taskId)?.path ?? null) : (task.projectDir ?? null));
    const cwd = ctx.store.runtime.getSession(ev.sessionId)?.cwd ?? writableRoot;
    const base = {
      id: newId('apr') as ApprovalId,
      taskId,
      seatId,
      sessionId: ev.sessionId,
      backend: ev.backend,
      nativeRequestId: ev.nativeRequestId,
      title: ev.title,
      command: ev.command,
      paths: ev.paths,
      cwd,
      createdAt: ev.at,
    };

    if (raw?.autoDecision) {
      this.record({
        ...base,
        kind: raw.kind,
        rawInput: raw.input,
        hardGate: false,
        state: raw.autoDecision.decision === 'cancelled' ? 'expired' : raw.autoDecision.decision === 'allow' ? 'approved' : 'denied',
        decidedBy: 'policy',
        decidedAt: ev.at,
      });
      return;
    }

    const granted = ctx.store.workflow.sessionAllow(taskId, seatId);
    const permission = effectiveSeatPermission(seat);
    const policyInput = {
      permission,
      unattendedLead: isUnattendedLead(seat),
      charter: granted.length ? { ...seat.charter, autoApproveCommands: [...seat.charter.autoApproveCommands, ...granted] } : seat.charter,
      seatRole: seat.role,
      writableRoot,
      cwd,
      raw,
      command: ev.command,
      paths: ev.paths,
    };
    const decision = evaluatePolicy(policyInput);
    const handle = this.deps.getHandle(ev.sessionId);
    const rawInput = raw ? raw.input : ev.rawInput;

    const finishNonAsk = (dec: typeof decision, liveHandle: SessionHandle | undefined, quiet = false) => {
      const allow = dec.action === 'approve';
      if (!allow && !quiet) ctx.emit('kernel/notice', { level: 'warn', message: `已拦截 @${seat.handle} 的操作：${dec.reason}`, taskId });
      const discard =
        turn && allow && !raw?.swarmTool
          ? this.ledger.recordPolicy(turn, { command: ev.command, title: ev.title, reason: dec.reason })
          : undefined;
      void (async () => {
        const state = await this.deliverPolicyDecision(
          liveHandle,
          taskId,
          seatId,
          ev.nativeRequestId,
          allow ? { decision: 'allow', scope: 'once' } : { decision: 'deny', message: dec.reason },
          allow,
          discard,
        );
        this.record({
          ...base,
          kind: dec.kind,
          rawInput,
          hardGate: dec.hardGate,
          state,
          decidedBy: dec.hardGate || state === 'expired' ? null : 'policy',
          decidedAt: ctx.now(),
        });
      })();
    };

    if (decision.action !== 'ask') {
      finishNonAsk(decision, handle);
      return;
    }
    // A member's request never waits for anyone: hard gates are final, everything else is denied with a request channel.
    const isMember = seat.role === 'member';
    const settleMember = (dec: typeof decision, liveHandle: SessionHandle | undefined) =>
      finishNonAsk(
        {
          ...dec,
          action: 'deny',
          reason:
            dec.category === 'hard_gate'
              ? `${dec.reason}（不可申请）`
              : `${dec.reason}。确需执行时调用 request_command 写明理由，由主控决定是否代为执行一次`,
        },
        liveHandle,
        true,
      );
    if (isMember && (decision.category === 'hard_gate' || decision.category === 'network' || decision.category === 'sandbox_escape')) {
      settleMember(decision, handle);
      return;
    }

    const emitPending = (dec = decision) => {
      this.record({ ...base, kind: dec.kind, rawInput, hardGate: dec.hardGate, state: 'pending', decidedBy: null, decidedAt: null });
      ctx.store.tasks.updateSeat(taskId, seatId, { runtime: 'awaiting_approval' });
      emitSeat(ctx, taskId, seatId);
    };

    const runAiOrPending = (dec: typeof decision) => {
      const aiCfg = resolveAiAutoApproval(readStoredPermissionSettings(ctx.store).aiAutoApproval);
      const canAi =
        aiCfg.enabled &&
        aiCfg.apiKey !== null &&
        permission === 'auto_edit' &&
        dec.kind === 'command' &&
        !dec.hardGate &&
        !raw?.sandboxEscape &&
        raw?.networkHost === undefined &&
        Boolean(ev.command?.trim()) &&
        !isGitCommitCommand(ev.command!) &&
        Boolean(writableRoot);
      if (!canAi) {
        if (isMember) settleMember(dec, handle);
        else emitPending(dec);
        return;
      }

      void (async () => {
        let review;
        try {
          review = await this.aiReviewer({
            apiKey: aiCfg.apiKey!,
            threshold: aiCfg.threshold,
            command: ev.command!,
            writableRoot: writableRoot!,
            cwd,
            paths: ev.paths,
            title: ev.title,
          });
        } catch (err) {
          review = { approve: false, reason: `AI 审核异常已回退确认（${err instanceof Error ? err.message : String(err)}）` };
        }
        const liveHandle = this.deps.getHandle(ev.sessionId);
        if (!liveHandle) {
          this.record({
            ...base,
            kind: dec.kind,
            rawInput,
            hardGate: dec.hardGate,
            state: 'expired',
            decidedBy: null,
            decidedAt: ctx.now(),
          });
          return;
        }
        const liveSeat = ctx.store.tasks.getSeat(taskId, seatId);
        const livePermission = liveSeat && effectiveSeatPermission(liveSeat);
        if (livePermission !== 'auto_edit') {
          this.handleRequest(taskId, seatId, ev, turn);
          return;
        }
        if (!review.approve) {
          if (isMember) settleMember({ ...dec, reason: `${dec.reason}；${review.reason}` }, liveHandle);
          else emitPending(dec);
          return;
        }
        const discard = turn && this.ledger.recordPolicy(turn, { command: ev.command, title: ev.title, reason: review.reason });
        const state = await this.deliverPolicyDecision(
          liveHandle,
          taskId,
          seatId,
          ev.nativeRequestId,
          { decision: 'allow', scope: 'once' },
          true,
          discard,
        );
        this.record({
          ...base,
          kind: dec.kind,
          rawInput,
          hardGate: false,
          state,
          decidedBy: state === 'expired' ? null : 'policy',
          decidedAt: ctx.now(),
        });
      })();
    };

    if (
      permission === 'auto_edit' &&
      decision.kind === 'command' &&
      !decision.hardGate &&
      ev.command &&
      this.canUseProjectScripts(seat.model.backend, writableRoot, cwd)
    ) {
      const baseSha = ctx.store.runtime.worktree(taskId, seatId)?.baseSha ?? ctx.store.tasks.getTask(taskId)?.baseSha ?? null;
      void (async () => {
        let projectScript: ((seg: ShellSegment) => boolean) | undefined;
        try {
          projectScript = await preverifyProjectScripts(ev.command!, { cwd: cwd!, root: writableRoot!, baseSha }, this.scriptEnv);
        } catch {
          projectScript = undefined;
        }
        const liveHandle = this.deps.getHandle(ev.sessionId);
        if (!liveHandle) {
          this.record({
            ...base,
            kind: decision.kind,
            rawInput,
            hardGate: decision.hardGate,
            state: 'expired',
            decidedBy: null,
            decidedAt: ctx.now(),
          });
          return;
        }
        const rechecked = evaluatePolicy({ ...policyInput, projectScript });
        if (rechecked.action !== 'ask') finishNonAsk(rechecked, liveHandle);
        else runAiOrPending(rechecked);
      })();
      return;
    }

    runAiOrPending(decision);
  }

  async respond(approvalId: ApprovalId, decision: ApprovalDecision, decidedBy: 'user' | 'policy' = 'user'): Promise<ApprovalRequest> {
    const { ctx } = this;
    const req = ctx.store.workflow.getApproval(approvalId);
    if (!req) throw new KernelError('not_found', `approval ${approvalId} not found`);
    if (req.state !== 'pending') throw new KernelError('conflict', `approval ${approvalId} is already ${req.state}`);
    if (this.responding.has(approvalId)) throw new KernelError('conflict', '该审批正在处理');

    const handle = this.deps.getHandle(req.sessionId);
    if (!handle) {
      ctx.store.workflow.decideApproval(approvalId, 'expired', null, ctx.now());
      ctx.emit('approval/updated', { approval: withSessionHints(ctx.store.workflow.getApproval(approvalId)!) });
      throw new KernelError('conflict', '该审批所属会话已关闭，审批已作废');
    }

    let effective: ApprovalDecision = decision,
      remembered: string[] = [];
    if (decision.decision === 'allow' && decision.scope === 'session') {
      const info =
        req.kind === 'command'
          ? describeSessionApproval(req.command, req.hardGate, isSandboxEscapeInput(req.rawInput), req.cwd)
          : { sessionPatterns: [], sessionDisabledReason: NON_COMMAND_SESSION_REASON };
      if (info.sessionDisabledReason) {
        effective = { ...decision, scope: 'once' };
        ctx.emit('kernel/notice', {
          level: 'warn',
          message: `「本任务允许」未生效，已按单次放行：${info.sessionDisabledReason}`,
          taskId: req.taskId,
        });
      } else remembered = info.sessionPatterns;
    }

    const native: ApprovalDecision = effective.decision === 'allow' ? { ...effective, scope: 'once' } : effective;
    let state: ApprovalRequest['state'] = effective.decision === 'allow' ? 'approved' : 'denied';
    let deliveryError: string | null = null;
    this.responding.add(approvalId);
    try {
      await ctx.adapters[handle.backend].respondApproval(handle, req.nativeRequestId, native);
    } catch (err) {
      state = err instanceof ApprovalDeliveryError ? err.state : 'expired';
      deliveryError = this.reportDeliveryError(req.taskId, req.seatId, err);
    } finally {
      this.responding.delete(approvalId);
    }

    if (ctx.store.workflow.getApproval(approvalId)?.state !== 'pending')
      throw new KernelError('conflict', '审批所属会话已关闭，审批已作废');
    const seat = ctx.store.tasks.getSeat(req.taskId, req.seatId);
    ctx.store.tx(() => {
      ctx.store.workflow.decideApproval(
        approvalId,
        state,
        deliveryError === null ? decidedBy : null,
        ctx.now(),
        decidedBy === 'policy' && deliveryError === null,
      );
      if (state === 'approved' && remembered.length && seat)
        ctx.store.workflow.addSessionAllow(req.taskId, req.seatId, remembered, ctx.now());
    });
    if (state === 'approved' && remembered.length && seat) {
      ctx.emit('kernel/notice', {
        level: 'info',
        message: `已为 @${seat.handle} 记住本任务白名单：${remembered.map(displayPattern).join('、')}`,
        taskId: req.taskId,
      });
    }
    const updated = withSessionHints(ctx.store.workflow.getApproval(approvalId)!);
    ctx.emit('approval/updated', { approval: updated });
    if (
      seat &&
      seat.runtime === 'awaiting_approval' &&
      ctx.store.workflow.pendingApprovalsOfSession(req.sessionId).length === 0 &&
      this.deps.hasActiveTurn(seat.id)
    ) {
      ctx.store.tasks.updateSeat(req.taskId, req.seatId, { runtime: 'running' });
      emitSeat(ctx, req.taskId, req.seatId);
    }
    if (deliveryError !== null) throw new KernelError('conflict', deliveryError);
    // ACP and app-server only accept option IDs. Deliver a custom denial via
    // the seat mailbox (native steer when possible, otherwise next turn).
    if (
      decidedBy === 'user' &&
      native.decision === 'deny' &&
      native.message.trim() &&
      native.message !== DEFAULT_APPROVAL_DENIAL &&
      handle.backend !== 'claude-code'
    ) {
      const sent = appendUserMessage(
        ctx,
        {
          taskId: req.taskId,
          focusSeatId: req.seatId,
          mentions: [],
          text: '已拒绝「' + req.title + '」。原因：' + native.message,
          clientMessageId: newId('deny'),
        },
        {},
      );
      if (sent.ok) ctx.drainQueue();
      else ctx.emit('kernel/notice', { level: 'warn', message: '操作已拒绝，成员已离岗，未能送达原因', taskId: req.taskId });
    }
    return updated;
  }

  async respondBatch(approvalIds: ApprovalId[], decision: ApprovalDecision): Promise<ApprovalBatchItem[]> {
    const results: ApprovalBatchItem[] = [],
      seen = new Set<ApprovalId>();
    for (const approvalId of approvalIds) {
      if (seen.has(approvalId)) continue;
      seen.add(approvalId);
      const req = this.ctx.store.workflow.getApproval(approvalId);
      if (!req) {
        results.push({ approvalId, ok: false, error: '审批不存在' });
        continue;
      }
      if (decision.decision === 'allow') {
        const h = withSessionHints(req);
        const skipped = h.networkEgress ? 'network' : h.sandboxEscape ? 'sandbox_escape' : req.hardGate ? 'hard_gate' : null;
        if (skipped) {
          results.push({ approvalId, ok: false, skipped });
          continue;
        }
      }
      try {
        results.push({
          approvalId,
          ok: true,
          approval: await this.respond(approvalId, decision.decision === 'allow' ? { decision: 'allow', scope: 'once' } : decision),
        });
      } catch (err) {
        results.push({ approvalId, ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return results;
  }

  private reportDeliveryError(taskId: TaskId, seatId: SeatId, error: unknown): string {
    const message = `@${this.ctx.store.tasks.getSeat(taskId, seatId)?.handle ?? seatId} 的审批未按请求生效：${error instanceof Error ? error.message : String(error)}`;
    this.ctx.emit('kernel/notice', { level: 'error', message, taskId });
    return message;
  }

  expireSession(sessionId: EngineSessionId): void {
    const now = this.ctx.now();
    for (const a of this.ctx.store.workflow.pendingApprovalsOfSession(sessionId)) {
      this.ctx.store.workflow.decideApproval(a.id, 'expired', null, now);
      this.ctx.emit('approval/updated', { approval: withSessionHints(this.ctx.store.workflow.getApproval(a.id)!) });
    }
  }

  listTaskAllowlist(taskId: TaskId): TaskAllowEntry[] {
    requireTask(this.ctx.store, taskId);
    return this.ctx.store.workflow.taskSessionAllow(taskId).map((e) => ({
      seatId: e.seatId,
      handle: this.ctx.store.tasks.getSeat(taskId, e.seatId)?.handle ?? e.seatId,
      pattern: e.pattern,
      display: displayPattern(e.pattern),
      createdAt: e.createdAt,
    }));
  }

  revokeTaskAllow(taskId: TaskId, seatId: SeatId, pattern: string): TaskAllowEntry[] {
    requireSeat(this.ctx.store, taskId, seatId, `seat ${seatId} not found in task ${taskId}`);
    this.ctx.store.workflow.removeSessionAllow(taskId, seatId, pattern);
    return this.listTaskAllowlist(taskId);
  }
}
