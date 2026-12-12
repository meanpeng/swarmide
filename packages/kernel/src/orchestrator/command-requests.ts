import fs from 'node:fs';
import type { AssignmentId, BoardRecord, BoardSeq, CommandOutcome, Seat, SeatId, SystemPayloadOf, TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import type { McpArgs } from '../mcp/schemas';
import { newId } from '../util/ids';
import { COMMAND_ENV_NOTE, planCommand, redactSecrets, runSandboxedCommand, type CommandRun, type CommandRunner } from './command-runner';
import { effectiveSeatPermission, openAssignmentsHint, requireTask, type OrchestratorContext } from './context';
import { reviewCommandWithTypeSafe, type AiCommandReviewer } from './decision-reviewer';
import { readStoredPermissionSettings, resolveAiAutoApproval } from './permission-settings';
import { hardGateReason, isGitCommitCommand } from './policy';

/**
 * Member command requests (docs/ORCHESTRATION_REBUILD.md §8): a member asks for a command its sandbox or the policy
 * refused, the lead decides, and on approval the kernel runs that exact command once through `command-runner.ts`.
 * Requests, execution claims and results are append-only board events, so the board is the audit trail and a restart
 * can tell a command that never started from one whose result is unknown. A claimed command is never run again.
 */
export const MAX_PENDING_COMMAND_REQUESTS = 3;
const MAX_RUNNING_COMMANDS = 2;
const RUNNABLE_STATES: ReadonlySet<string> = new Set(['working', 'changes_requested']);

type Unplaced<T> = Omit<T, 'anchor' | 'links' | 'severity'>;
type CommandRequestPayload = Unplaced<SystemPayloadOf<'command_request'>>;
type CommandClaimPayload = Unplaced<SystemPayloadOf<'command_claim'>>;
type CommandResponsePayload = Unplaced<SystemPayloadOf<'command_response'>>;
type CommandReviewNote = CommandRequestPayload['review'];
type StoredRequest = { taskId: TaskId; seq: BoardSeq; payload: CommandRequestPayload };

export interface CommandDeskDeps {
  aiReviewer?: AiCommandReviewer;
  runner?: CommandRunner;
  /** Runs `fn` exclusively with the member's delivery commits, so a command never races a kernel commit. */
  seatExclusive<T>(taskId: TaskId, seatId: SeatId, fn: () => Promise<T>): Promise<T>;
  /** Registers the run with the task's worktree operations, so archive and cleanup wait for it. */
  trackOperation<T>(taskId: TaskId, fn: () => Promise<T>): Promise<T>;
  isRewinding(taskId: TaskId): boolean;
  isRetiring(seatId: SeatId): boolean;
  /** Paths the command must not read: credential stores plus the kernel's own data. */
  denyRead(): readonly string[];
}

export class CommandRequestDesk {
  private readonly responding = new Set<string>();
  private readonly running = new Map<string, { taskId: TaskId; abort: AbortController }>();
  private readonly aiReviewer: AiCommandReviewer;
  private readonly runner: CommandRunner;

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: CommandDeskDeps,
  ) {
    this.aiReviewer = deps.aiReviewer ?? reviewCommandWithTypeSafe;
    this.runner = deps.runner ?? runSandboxedCommand;
  }

  /** `args` is trimmed, non-empty and length-bounded by the request_command runtime schema. */
  async request(taskId: TaskId, seat: Seat, { command, reason, assignmentId }: McpArgs<'request_command'>) {
    const { store } = this.ctx;
    const task = requireTask(store, taskId);
    const cwd = this.rootOf(taskId, seat.id);
    const refusal = this.refusalFor(taskId, seat.id, assignmentId, command, cwd, true);
    if (refusal) throw new KernelError(refusal.code, refusal.message);

    if (cwd === null) throw new KernelError('conflict', '成员没有独立的可写工作树');
    const review = await this.review(command, cwd);
    const requestId = newId('cmd');
    const payload: CommandRequestPayload = {
      type: 'command_request',
      requestId,
      seatId: seat.id,
      assignmentId,
      command,
      cwd,
      reason,
      review,
    };
    const body = [
      `@${seat.handle} 申请执行命令（requestId=${requestId}，派工单 ${assignmentId}）：`,
      '```',
      command,
      '```',
      `目录：${cwd}`,
      `理由：${reason}`,
      `AI 参考：${review.note}`,
      '用 respond_command 批准或拒绝并写明理由；需要联网时传 network: true。批准后内核在受限沙箱中代为执行一次（凭证不可读、只能写该工作树）。',
    ].join('\n');
    const event = store.tx(() => {
      const refusal = this.refusalFor(taskId, seat.id, assignmentId, command, cwd, true);
      if (refusal) throw new KernelError(refusal.code, refusal.message);
      const ev = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body,
        payload: payload as never,
        createdAt: this.ctx.now(),
      });
      store.board.insertDelivery(taskId, ev.seq, task.leadSeatId, 'lead');
      return store.board.getEvent(taskId, ev.seq)!;
    });
    this.ctx.emit('board/appended', { event });
    this.ctx.drainQueue();
    return { requestId, status: 'pending' as const, note: '已提交给主控，不必等待；结果会以消息发给你。' };
  }

  async respond(taskId: TaskId, approverSeatId: SeatId, args: McpArgs<'respond_command'>) {
    this.requireApprover(taskId, approverSeatId);
    const { requestId, decision, reason } = args;
    const network = decision === 'allow' && args.network === true;
    const req = this.findRequest(taskId, requestId);
    if (!req) throw new KernelError('not_found', `命令申请 ${requestId} 不存在`);
    this.assertOpen(taskId, requestId);

    this.responding.add(requestId);
    try {
      if (decision === 'deny') return this.finish(req, { approverSeatId, decision, outcome: 'denied', network, reason, run: null });
      const refusal = this.refusalFor(taskId, req.payload.seatId, req.payload.assignmentId, req.payload.command, req.payload.cwd, false);
      if (refusal)
        return this.finish(req, {
          approverSeatId,
          decision,
          outcome: 'refused',
          network,
          reason: `${reason}；内核未执行：${refusal.message}`,
          run: null,
        });
      this.assertCapacity(taskId);
      return await this.deps.trackOperation(taskId, () =>
        this.deps.seatExclusive(taskId, req.payload.seatId, () => this.execute(req, approverSeatId, reason, network)),
      );
    } finally {
      this.responding.delete(requestId);
    }
  }

  /** Requests of a seat still awaiting a result; requests of an ended assignment or a departed seat no longer count. */
  pending(taskId: TaskId, seatId: SeatId): string[] {
    const answered = this.answeredIds(taskId);
    return this.requests(taskId)
      .filter((r) => r.payload.seatId === seatId && !answered.has(r.payload.requestId) && this.stillWanted(taskId, r))
      .map((r) => r.payload.requestId);
  }

  /** Startup: a claim with no result means the kernel stopped mid-run. Report it as unknown; never run it again. */
  reconcileOnStartup(): void {
    const { store } = this.ctx;
    for (const task of store.tasks.listTasks(true)) {
      const answered = this.answeredIds(task.id);
      const claimed = new Map(
        store.execution.kernelEventsOfType(task.id, 'command_claim').map((e) => [String(e.payload.requestId), e.payload]),
      );
      for (const req of this.requests(task.id)) {
        const claim = claimed.get(req.payload.requestId);
        if (!claim || answered.has(req.payload.requestId)) continue;
        this.finish(
          req,
          {
            approverSeatId: (claim.approverSeatId as SeatId | undefined) ?? task.leadSeatId,
            decision: 'allow',
            outcome: 'unknown',
            network: claim.network === true,
            run: null,
            reason: '内核在代执行期间停止，执行结果不明；该命令不会再次执行。请检查工作树后决定是否重新申请。',
          },
          true,
        );
      }
    }
  }

  shutdown(): void {
    for (const r of this.running.values()) r.abort.abort();
  }

  private async execute(req: StoredRequest, approverSeatId: SeatId, reason: string, network: boolean) {
    const { store } = this.ctx;
    const { taskId } = req;
    // State may have changed while waiting for the seat lock: check again, then persist the claim before starting.
    const refusal = this.refusalFor(taskId, req.payload.seatId, req.payload.assignmentId, req.payload.command, req.payload.cwd, false);
    if (refusal)
      return this.finish(req, {
        approverSeatId,
        decision: 'allow',
        outcome: 'refused',
        network,
        reason: `${reason}；内核未执行：${refusal.message}`,
        run: null,
      });
    this.requireApprover(taskId, approverSeatId);
    this.assertCapacity(taskId);
    const plan = planCommand(req.payload.command);
    if (!plan.ok)
      return this.finish(req, {
        approverSeatId,
        decision: 'allow',
        outcome: 'refused',
        network,
        reason: `${reason}；内核未执行：${plan.reason}`,
        run: null,
      });
    const claim: CommandClaimPayload = {
      type: 'command_claim',
      requestId: req.payload.requestId,
      requestSeq: req.seq,
      seatId: req.payload.seatId,
      assignmentId: req.payload.assignmentId,
      approverSeatId,
      network,
      reason,
    };
    const claimEv = store.tx(() => {
      this.assertOpen(taskId, req.payload.requestId, true);
      return store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: `内核开始代执行命令申请 ${req.payload.requestId}${network ? '（允许联网）' : ''}。`,
        refs: [req.seq],
        payload: claim as never,
        createdAt: this.ctx.now(),
      });
    });
    const abort = new AbortController();
    this.running.set(req.payload.requestId, { taskId, abort });
    let run: CommandRun;
    try {
      this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, claimEv.seq)! });
      run = await this.runner({ argv: plan.argv, cwd: req.payload.cwd, network, denyRead: this.deps.denyRead(), signal: abort.signal });
    } catch (err) {
      run = { exitCode: null, timedOut: false, output: '', refused: `执行器异常：${err instanceof Error ? err.message : String(err)}` };
    } finally {
      this.running.delete(req.payload.requestId);
    }
    if (this.ctx.isClosed()) return { requestId: req.payload.requestId, outcome: 'unknown' as const };
    return this.finish(
      req,
      run.refused
        ? { approverSeatId, decision: 'allow', outcome: 'refused', network, reason: `${reason}；内核未执行：${run.refused}`, run: null }
        : { approverSeatId, decision: 'allow', outcome: 'completed', network, reason, run },
    );
  }

  private finish(
    req: StoredRequest,
    r: {
      approverSeatId: SeatId;
      decision: 'allow' | 'deny';
      outcome: CommandOutcome;
      network: boolean;
      reason: string;
      run: CommandRun | null;
    },
    notifyLead = false,
  ) {
    const { store } = this.ctx;
    const { taskId } = req;
    const run = r.run ?? { exitCode: null, timedOut: false, output: '' };
    const output = redactSecrets(run.output);
    const id = req.payload.requestId;
    const failed = r.outcome === 'completed' && (run.timedOut || run.exitCode !== 0);
    const payload: CommandResponsePayload = {
      type: 'command_response',
      requestId: id,
      requestSeq: req.seq,
      seatId: req.payload.seatId,
      assignmentId: req.payload.assignmentId,
      approverSeatId: r.approverSeatId,
      decision: r.decision,
      outcome: r.outcome,
      network: r.network,
      reason: r.reason,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      output,
    };
    const body =
      r.outcome === 'completed'
        ? [
            `主控批准了命令申请 ${id}（理由：${r.reason}），内核已在受限沙箱中代为执行一次${r.network ? '（允许联网）' : ''}：`,
            '```',
            req.payload.command,
            '```',
            `退出码：${run.timedOut ? '超时' : (run.exitCode ?? '未知')}`,
            output ? `输出：\n${output}` : '无输出。',
            ...(failed ? [COMMAND_ENV_NOTE] : []),
          ].join('\n')
        : r.outcome === 'denied'
          ? `主控拒绝了命令申请 ${id}：${r.reason}`
          : r.outcome === 'refused'
            ? `命令申请 ${id} 未执行：${r.reason}`
            : `命令申请 ${id}：${r.reason}`;
    let event!: BoardRecord;
    store.tx(() => {
      const ev = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body,
        refs: [req.seq],
        payload: payload as never,
        createdAt: this.ctx.now(),
      });
      const seat = store.tasks.getSeat(taskId, req.payload.seatId);
      if (seat?.lifecycle === 'active') store.board.insertDelivery(taskId, ev.seq, seat.id, 'direct');
      const leadId = store.tasks.getTask(taskId)?.leadSeatId;
      if (notifyLead && leadId) store.board.insertDelivery(taskId, ev.seq, leadId, 'lead');
      event = store.board.getEvent(taskId, ev.seq)!;
    });
    this.ctx.emit('board/appended', { event });
    this.ctx.drainQueue();
    return {
      requestId: id,
      decision: r.decision,
      outcome: r.outcome,
      exitCode: run.exitCode,
      timedOut: run.timedOut,
      output,
      ...(r.outcome === 'refused' ? { note: r.reason } : failed ? { note: COMMAND_ENV_NOTE } : {}),
    };
  }

  /** Why the command may not be requested or run right now, or null. Re-run at request, decision and lock time. */
  private refusalFor(
    taskId: TaskId,
    seatId: SeatId,
    assignmentId: AssignmentId,
    command: string,
    cwd: string | null,
    requesting: boolean,
  ): { code: 'bad_request' | 'conflict' | 'not_found'; message: string } | null {
    const { store } = this.ctx;
    const task = store.tasks.getTask(taskId);
    if (!task || (task.status !== 'active' && task.status !== 'paused')) return { code: 'conflict', message: '任务已结束' };
    if (this.deps.isRewinding(taskId)) return { code: 'conflict', message: '任务正在回退' };
    const seat = store.tasks.getSeat(taskId, seatId);
    if (
      !seat ||
      seat.role !== 'member' ||
      seat.access !== 'write' ||
      seat.lifecycle !== 'active' ||
      effectiveSeatPermission(seat) !== 'auto_edit'
    ) {
      return {
        code: requesting ? 'bad_request' : 'conflict',
        message: requesting ? '只有在岗的可写成员可以申请执行命令' : '申请人已离岗或已不是可写成员',
      };
    }
    if (this.deps.isRetiring(seatId)) return { code: 'conflict', message: '成员正在退席' };
    if (requesting && this.pending(taskId, seatId).length >= MAX_PENDING_COMMAND_REQUESTS) {
      return { code: 'conflict', message: `你已有 ${MAX_PENDING_COMMAND_REQUESTS} 条命令申请待主控处理，请等待已有结果` };
    }
    const frozen = store.tasks.seatExt(taskId, seatId).frozenReason;
    if (frozen) return { code: 'conflict', message: `成员工作树写锁已冻结（${frozen}）` };
    const asg = store.workflow.getAssignment(taskId, assignmentId);
    if (!asg || asg.seatId !== seatId)
      return {
        code: 'not_found',
        message: `派工单 ${assignmentId} 不存在或不属于该成员${openAssignmentsHint(store.workflow.assignmentsOf(taskId, seatId))}`,
      };
    if (!RUNNABLE_STATES.has(asg.state))
      return { code: 'conflict', message: `派工单 ${assignmentId} 当前为 ${asg.state}，只在进行中或待修改时可以代执行命令` };
    if (cwd === null) return { code: 'conflict', message: '成员没有独立的可写工作树' };
    if (cwd !== this.rootOf(taskId, seatId) || !fs.existsSync(cwd)) return { code: 'conflict', message: '成员工作树已变化或不存在' };
    const plan = planCommand(command);
    if (!plan.ok) return { code: 'bad_request', message: plan.reason };
    const gate = hardGateReason({ command, paths: [], writableRoot: cwd, cwd, raw: null });
    if (gate) return { code: 'bad_request', message: `硬闸门命令不可申请：${gate}` };
    if (isGitCommitCommand(command)) return { code: 'bad_request', message: 'git commit 由内核在交付时代为提交，不可申请' };
    return null;
  }

  private assertOpen(taskId: TaskId, requestId: string, claiming = false): void {
    if (this.answeredIds(taskId).has(requestId)) throw new KernelError('conflict', `命令申请 ${requestId} 已处理`);
    if (this.ctx.store.execution.kernelEventsOfType(taskId, 'command_claim').some((e) => e.payload.requestId === requestId)) {
      throw new KernelError('conflict', `命令申请 ${requestId} 已开始执行，结果出来前不会再次执行`);
    }
    if (!claiming && this.responding.has(requestId)) throw new KernelError('conflict', `命令申请 ${requestId} 正在处理`);
  }

  private stillWanted(taskId: TaskId, r: StoredRequest): boolean {
    const seat = this.ctx.store.tasks.getSeat(taskId, r.payload.seatId);
    const asg = this.ctx.store.workflow.getAssignment(taskId, r.payload.assignmentId);
    return seat?.lifecycle === 'active' && asg?.seatId === r.payload.seatId && asg.state !== 'accepted' && asg.state !== 'cancelled';
  }

  private requireApprover(taskId: TaskId, seatId: SeatId): void {
    const { store } = this.ctx;
    const lead = store.tasks.getSeat(taskId, seatId);
    if (store.tasks.getTask(taskId)?.leadSeatId !== seatId || lead?.role !== 'lead' || lead.lifecycle !== 'active') {
      throw new KernelError('bad_request', '只有本任务在岗主控可以处理命令申请');
    }
  }

  private assertCapacity(taskId: TaskId): void {
    const busy = [...this.running.values()];
    if (busy.length >= MAX_RUNNING_COMMANDS || busy.some((r) => r.taskId === taskId)) {
      throw new KernelError('conflict', '已有代执行的命令在运行，请稍后再批准这条申请');
    }
  }

  private rootOf(taskId: TaskId, seatId: SeatId): string | null {
    const worktree = this.ctx.store.runtime.worktree(taskId, seatId);
    return worktree?.state === 'ready' ? worktree.path : null;
  }

  private async review(command: string, cwd: string): Promise<CommandReviewNote> {
    const cfg = resolveAiAutoApproval(readStoredPermissionSettings(this.ctx.store).aiAutoApproval);
    if (!cfg.enabled || cfg.apiKey === null) return { minScore: null, scores: null, note: '无评分（AI 审核未启用）' };
    try {
      const r = await this.aiReviewer({
        apiKey: cfg.apiKey,
        threshold: cfg.threshold,
        command,
        writableRoot: cwd,
        cwd,
        paths: [],
        title: command,
      });
      return { minScore: r.minScore ?? null, scores: r.scores ?? null, note: r.reason };
    } catch (err) {
      return { minScore: null, scores: null, note: `无评分（AI 审核异常：${err instanceof Error ? err.message : String(err)}）` };
    }
  }

  private requests(taskId: TaskId): StoredRequest[] {
    return this.ctx.store.execution
      .kernelEventsOfType(taskId, 'command_request')
      .map((e) => ({ taskId, seq: e.seq as BoardSeq, payload: e.payload as unknown as CommandRequestPayload }));
  }

  private findRequest(taskId: TaskId, requestId: string): StoredRequest | null {
    return this.requests(taskId).find((r) => r.payload.requestId === requestId) ?? null;
  }

  private answeredIds(taskId: TaskId): Set<string> {
    return new Set(this.ctx.store.execution.kernelEventsOfType(taskId, 'command_response').map((e) => String(e.payload.requestId)));
  }
}
