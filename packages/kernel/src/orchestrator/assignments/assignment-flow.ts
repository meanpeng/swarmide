import {
  clipPayloadText,
  payloadBudgetFor,
  payloadBytes,
  type Assignment,
  type AssignmentId,
  type BoardSeq,
  type MergeApplyResult,
  type MergePreviewResult,
  type ReviewEscalationDecision,
  type Seat,
  type SeatId,
  type TaskContract,
  type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { McpArgs } from '../../mcp/schemas';
import type { ExperienceService } from '../../experience/service';
import { contextPaths } from '../../util/context-paths';
import { KeyedMutex } from '../../util/emitter';
import { newId } from '../../util/ids';
import {
  decideEscalation as decideEscalationOp,
  dispute as disputeOp,
  reconcileEscalations as reconcileEscalationsOp,
  reviewVerdict as reviewVerdictOp,
} from './assignment-review';
import { arbitrate as arbitrateOp } from './arbitration';
import { changeUnsubmittedAssignment, resolveAssignmentCheckers, type UnsubmittedChange } from './unsubmitted-assignment';
import { assignContextCheck } from './assignment-context';
import { assertNeedsGrantable, describeNeeds, parseAssignmentNeeds } from './assignment-needs';
import { assertSeatNotFrozen, commitSeatWorkAndEmit, requireAssignmentTitle } from './assignment-guards';
import { acceptAndMerge as acceptAndMergeOp, mergeApply as mergeApplyOp } from './assignment-merge';
import {
  recoverVerification as recoverVerificationOp,
  submitDelivery,
  type CheckedDelivery,
  type SubmissionDeps,
} from './assignment-submission';
import { leadUsesIntegrationWorktree } from '../../util/lead-worktree';
import { emitTask, fromSnapshotOf, openAssignmentsHint, type OrchestratorContext } from '../context';
import type { BackgroundChecks } from '../checks/background-checks';
import type { DeliveryReader } from './deliveries';
import type { DecisionGates } from '../gates';
import type { IntegrationChecks } from '../checks/integration-checks';
import type { TurnStream } from '../turns/turn-stream';
import type { WorktreeFlow } from '../worktree-flow';

export interface AssignmentFlowDeps {
  readonly turns: TurnStream;
  readonly deliveries: DeliveryReader;
  readonly gates: DecisionGates;
  readonly wtFlow: WorktreeFlow;
  readonly integrationChecks: IntegrationChecks;
  readonly checks: BackgroundChecks;
  readonly experience: ExperienceService;
  readonly sessions: {
    dropSeatSession(seat: Seat): Promise<void>;
    withSeatContext<T>(
      taskId: TaskId,
      seat: Seat,
      action: 'compact' | 'reset',
      then: () => T,
    ): Promise<{ failure: unknown; value: Awaited<T> }>;
  };
  /** Brings a failed member back (arbitration `reassign` to the same seat). */
  reviveSeat(taskId: TaskId, seatId: SeatId): Promise<void>;
}

export class AssignmentFlow {
  private readonly assigning = new Map<SeatId, number>();
  private readonly submissions = new KeyedMutex();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: AssignmentFlowDeps,
  ) {}

  isAssigning(seatId: SeatId): boolean {
    return this.assigning.has(seatId);
  }
  hasPreflight(taskId: TaskId): boolean {
    return this.deps.checks.hasPreflight(taskId);
  }

  setTaskContract(
    taskId: TaskId,
    { doneCriteria, constraints, outOfScope, deliveryChecks: requestedChecks }: McpArgs<'set_task_contract'>,
  ) {
    const deliveryChecks = requestedChecks ?? this.ctx.store.tasks.getTask(taskId)?.contract?.deliveryChecks;
    const contract: TaskContract = {
      doneCriteria,
      constraints,
      outOfScope,
      ...(deliveryChecks?.length ? { deliveryChecks } : {}),
    };
    this.ctx.store.tasks.updateTask(taskId, { contract }, this.ctx.now());
    emitTask(this.ctx, taskId);
    return {
      ok: true,
      doneCriteriaCount: contract.doneCriteria.length,
      constraintsCount: contract.constraints.length,
      outOfScopeCount: contract.outOfScope.length,
      ...(contract.deliveryChecks ? { deliveryChecks: contract.deliveryChecks } : {}),
    };
  }

  /** MCP `assign`: returns the member's state when a context choice is needed; compact/reset run inside assign. */
  async assignFromLead(taskId: TaskId, leadSeat: Seat, args: McpArgs<'assign'>) {
    const choice = args.context ?? null;
    const seat = this.ctx.resolveTargetSeat(taskId, args.seatHandle);
    const check = assignContextCheck(this.ctx, taskId, seat, choice);
    if (check) return check;
    return this.assign(taskId, leadSeat, args, undefined, choice === 'compact' || choice === 'reset' ? choice : undefined);
  }

  async assign(
    taskId: TaskId,
    leadSeat: Seat,
    args: McpArgs<'assign'>,
    beforeInsert?: (assignment: Assignment) => void,
    sessionAction?: 'compact' | 'reset',
  ) {
    const { store } = this.ctx;
    const resolved = this.ctx.resolveTargetSeat(taskId, args.seatHandle);
    const brief = args.brief.trim();
    if (!brief) throw new KernelError('bad_request', 'brief is required');
    const title = requireAssignmentTitle(args.title);
    const checkerHandles = args.checkers ?? [];
    const refs = args.refs ? store.board.eventsBySeqs(taskId, [...new Set(args.refs)]).map((e) => e.seq) : [];
    for (const h of checkerHandles) this.ctx.resolveTargetSeat(taskId, h);
    const needs = parseAssignmentNeeds(args.needs);
    if (needs) assertNeedsGrantable(this.ctx, resolved, needs);

    let worktreeSync: { status: string; conflictFiles: string[]; reason: string | null } | null = null;
    let target = resolved;
    if (resolved.role === 'member' && resolved.access === 'write') {
      this.assigning.set(resolved.id, (this.assigning.get(resolved.id) ?? 0) + 1);
      try {
        target = await this.deps.wtFlow.ensureSeatWorktree(taskId, resolved.id);
        if (target.worktree) {
          const s = await this.deps.wtFlow.syncSeat(taskId, target.id);
          worktreeSync = { status: s.status, conflictFiles: s.conflictFiles, reason: s.reason };
        }
      } finally {
        const n = (this.assigning.get(resolved.id) ?? 1) - 1;
        if (n > 0) this.assigning.set(resolved.id, n);
        else this.assigning.delete(resolved.id);
      }
      const status = store.tasks.getTask(taskId)?.status;
      if (status === 'archived' || status === 'completed') throw new KernelError('conflict', '任务已结束，派活未生效');
      target = this.ctx.resolveTargetSeat(taskId, resolved.handle);
      if (target.id !== resolved.id) throw new KernelError('conflict', `成员 @${resolved.handle} 在派活过程中发生变化，请重新派活`);
    }

    const checkers = resolveAssignmentCheckers(this.ctx, taskId, target.id, checkerHandles);
    const checkerIds = checkers.map((seat) => seat.id);

    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, leadSeat.id);
    const assignment: Assignment = {
      id: newId('asg') as AssignmentId,
      taskId,
      seatId: target.id,
      title,
      brief,
      state: 'working',
      reviewRound: 0,
      reopenCount: 0,
      checkerSeatIds: checkerIds,
      deliverySha: null,
      createdAt: now,
      updatedAt: now,
    };
    const ownedPaths = contextPaths(target.charter.ownedPaths);
    const baseSha = target.worktree?.headSha;
    const insert = () =>
      store.tx(() => {
        // The session action above can take a while; the task may be archived or the seat dismissed meanwhile.
        const taskStatus = store.tasks.getTask(taskId)?.status;
        if (taskStatus === 'archived' || taskStatus === 'completed') throw new KernelError('conflict', '任务已结束，派活未生效');
        if (store.tasks.getSeat(taskId, target.id)?.lifecycle !== 'active')
          throw new KernelError('conflict', `成员 @${target.handle} 已不在岗，派活未生效`);
        beforeInsert?.(assignment);
        store.workflow.insertAssignment(assignment);
        if (args.allowExtraReviewRound === true)
          store.workflow.setAssignmentRoundLimit(taskId, assignment.id, this.ctx.maxReviewRounds + 1);
        const conflictNote =
          worktreeSync?.status === 'conflict'
            ? `\n[内核提示] 你的工作树与集成分支自动同步冲突（${worktreeSync.conflictFiles.join(', ') || '未知文件'}），已保持原样；请先在工作树中合并集成分支最新提交再开工。`
            : '';
        const e = store.board.appendEvent({
          taskId,
          kind: 'handoff',
          from: { kind: 'seat', seatId: leadSeat.id },
          fromSnapshot: fromSnapshotOf(leadSeat),
          body: `[派活 -> @${target.handle}] ${brief}${conflictNote}${needs ? `\n[内核提示] 本派工期间你的沙箱已授予：${describeNeeds(needs)}，直接在沙箱内执行即可，不必申请代执行。` : ''}`,
          refs,
          payload: {
            type: 'assign',
            assignmentId: assignment.id,
            title,
            seatId: target.id,
            checkerSeatIds: checkerIds,
            worktreeSync,
            verificationAvailable: target.access === 'write' && Boolean(target.worktree),
            ...(ownedPaths.total ? { ownedPaths } : {}),
            ...(baseSha ? { baseSha } : {}),
            ...(needs ? { needs } : {}),
          },
          createdAt: now,
        });
        store.board.insertDelivery(taskId, e.seq, target.id, 'handoff');
        return store.board.getEvent(taskId, e.seq)!;
      });
    let contextAction: 'compact' | 'reset' | 'compact_failed' | 'reset_failed' | undefined;
    let ev: ReturnType<typeof insert>;
    if (sessionAction && target.role === 'member') {
      // Validation and worktree prep are done; the session action and the handoff insert share one seat lock.
      const r = await this.deps.sessions.withSeatContext(taskId, target, sessionAction, insert);
      ev = r.value;
      contextAction = r.failure ? `${sessionAction}_failed` : sessionAction;
    } else ev = insert();
    this.ctx.emit('board/appended', { event: ev });
    this.ctx.drainQueue();
    return {
      assignmentId: assignment.id,
      seq: ev.seq,
      state: assignment.state,
      seatHandle: target.handle,
      checkers: checkers.map((seat) => seat.handle),
      worktreeSync,
      ...(contextAction ? { contextAction } : {}),
    };
  }

  async syncWorktree(taskId: TaskId, args: McpArgs<'sync_worktree'>) {
    const handle = args.seatHandle?.trim() ?? '';
    const stashDirty = args.stashDirty === true;
    const seats = handle
      ? [this.ctx.resolveTargetSeat(taskId, handle)]
      : this.ctx.store.tasks.listSeats(taskId).filter((s) => s.lifecycle === 'active' && s.role === 'member' && s.access === 'write');
    const results: { seat: string; status: string; conflictFiles: string[]; reason: string | null; stashed?: boolean }[] = [];
    for (const seat of seats) {
      if (seat.access !== 'write' || seat.role !== 'member') {
        results.push({ seat: seat.handle, status: 'skipped', conflictFiles: [], reason: '只读成员或主控没有独立工作树' });
        continue;
      }
      if (!seat.worktree) {
        results.push({ seat: seat.handle, status: 'skipped', conflictFiles: [], reason: '工作树尚未创建（首次派活时自动创建并同步）' });
        continue;
      }
      const r = await this.deps.wtFlow.syncSeat(taskId, seat.id, { stashDirty });
      results.push({
        seat: seat.handle,
        status: r.status,
        conflictFiles: r.conflictFiles,
        reason: r.reason,
        ...(r.stashed ? { stashed: true } : {}),
      });
    }
    return { results };
  }

  /** Serializes `fn` with this seat's submissions (and their kernel commits). */
  runSeatExclusive<T>(taskId: TaskId, seatId: SeatId, fn: () => Promise<T>): Promise<T> {
    return this.submissions.run(`${taskId}:${seatId}`, fn);
  }

  changeUnsubmitted(taskId: TaskId, lead: Seat, assignmentId: AssignmentId, change: UnsubmittedChange) {
    const assignment = this.ctx.store.workflow.getAssignment(taskId, assignmentId);
    if (!assignment) throw new KernelError('not_found', '任务中没有该派工单');
    return this.runSeatExclusive(taskId, assignment.seatId, async () =>
      changeUnsubmittedAssignment(this.ctx, taskId, lead, assignmentId, change),
    );
  }

  submitForReview(taskId: TaskId, author: Seat, args: McpArgs<'submit_for_review'>): Promise<CheckedDelivery> {
    return this.submissions.run(`${taskId}:${author.id}`, () => submitDelivery(this.ctx, this.submissionDeps(), taskId, author, args));
  }

  private submissionDeps(): SubmissionDeps {
    return {
      ...this.deps,
      runSeatExclusive: (taskId, seatId, fn) => this.runSeatExclusive(taskId, seatId, fn),
    };
  }

  recoverVerification(taskId: TaskId, only?: AssignmentId): void {
    recoverVerificationOp(this.ctx, taskId, only);
  }

  reconcileEscalations(taskId: TaskId, seatId?: SeatId): BoardSeq[] {
    return reconcileEscalationsOp(this.ctx, this.deps.gates, taskId, seatId);
  }

  async reviewVerdict(taskId: TaskId, checkerSeat: Seat, args: McpArgs<'review_verdict'>) {
    return reviewVerdictOp(this.ctx, this.deps, taskId, checkerSeat, args);
  }

  async decideEscalation(params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision }) {
    return decideEscalationOp(this.ctx, this.deps.gates, params);
  }

  arbitrate(taskId: TaskId, leadSeat: Seat, args: McpArgs<'arbitrate'>) {
    return arbitrateOp(
      this.ctx,
      {
        turns: this.deps.turns,
        assign: (tid, lead, a, beforeInsert) => this.assign(tid, lead, a, beforeInsert),
        reviveSeat: (tid, sid) => this.deps.reviveSeat(tid, sid),
      },
      taskId,
      leadSeat,
      args,
    );
  }

  dispute(taskId: TaskId, fromSeat: Seat, args: McpArgs<'dispute'>): { seq: BoardSeq; assignmentId?: AssignmentId; round?: number } {
    return disputeOp(this.ctx, this.deps.turns, taskId, fromSeat, args);
  }

  reportDone(taskId: TaskId, fromSeat: Seat, args: McpArgs<'report_done'>) {
    return this.runSeatExclusive(taskId, fromSeat.id, () => this.finishReport(taskId, fromSeat, args));
  }

  private async finishReport(
    taskId: TaskId,
    fromSeat: Seat,
    args: McpArgs<'report_done'>,
  ): Promise<{ seq: BoardSeq; committedSha: string | null; assignmentId?: AssignmentId; note?: string }> {
    const { store } = this.ctx,
      task = store.tasks.getTask(taskId)!;
    const summary = args.summary.trim();
    if (!summary) throw new KernelError('bad_request', 'summary is required');
    let linkedAssignment: Assignment | null = null;
    if (args.assignmentId) {
      const aid = args.assignmentId;
      const found = store.workflow.getAssignment(taskId, aid);
      if (!found || found.seatId !== fromSeat.id)
        throw new KernelError(
          'bad_request',
          `派工单 ${aid} 不存在或不属于当前成员${openAssignmentsHint(store.workflow.assignmentsOf(taskId, fromSeat.id))}`,
        );
      linkedAssignment = found;
    } else {
      const openUnreviewed = store.workflow
        .assignmentsOf(taskId, fromSeat.id)
        .filter((a) => a.state === 'working' && (fromSeat.access === 'read' || a.checkerSeatIds.length === 0));
      if (openUnreviewed.length > 1)
        throw new KernelError('bad_request', '当前有多个未结派工单，请在 report_done 中指定 assignmentId 以明确完成归属');
      if (openUnreviewed.length === 1) linkedAssignment = openUnreviewed[0]!;
    }
    // Reachable only through an explicit `assignmentId`: a submission stays `verifying` while its background delivery checks
    // run, and reporting (or auto-committing) then would race the check. The implicit pick above never selects one.
    if (linkedAssignment?.state === 'verifying') throw new KernelError('conflict', '交付正在检查，无法汇报完成');
    let committedSha: string | null = null,
      didAutoCommit = false;
    const ownsIntegration = fromSeat.role === 'lead' && leadUsesIntegrationWorktree(store, taskId);
    if (fromSeat.access === 'write' && (fromSeat.worktree || ownsIntegration)) {
      assertSeatNotFrozen(this.ctx, taskId, fromSeat.id, (r) => `工作树写锁已冻结（${r}），禁止代提交或汇报完成`);
      const autoCommit = await commitSeatWorkAndEmit(this.ctx, taskId, fromSeat, summary, ownsIntegration ? null : fromSeat.id);
      committedSha = autoCommit?.sha ?? null;
      didAutoCommit = Boolean(autoCommit?.committed);
    }
    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, fromSeat.id);
    const hasAssignedCheckers = Boolean(linkedAssignment && linkedAssignment.checkerSeatIds.length > 0);
    const ev = store.tx(() => {
      // Auto-accept assignments without assigned checkers (read-only or unreviewed write); checked assignments MUST go through submit_for_review.
      if (linkedAssignment && !hasAssignedCheckers && linkedAssignment.state === 'working') {
        store.workflow.updateAssignment(taskId, linkedAssignment.id, { state: 'accepted' }, now);
      }
      const payload = {
        type: 'report_done',
        summary: '',
        committedSha,
        ...(linkedAssignment ? { assignmentId: linkedAssignment.id } : {}),
      };
      payload.summary = clipPayloadText(summary, payloadBudgetFor('agent_message:report_done') - payloadBytes(payload) + 2);
      const e = store.board.appendEvent({
        taskId,
        kind: 'agent_message',
        from: { kind: 'seat', seatId: fromSeat.id },
        fromSnapshot: fromSnapshotOf(fromSeat),
        body: `[完成汇报] ${payload.summary}${committedSha ? ` (sha: ${committedSha.slice(0, 10)})` : ''}`,
        payload,
        createdAt: now,
      });
      if (fromSeat.id !== task.leadSeatId) store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'handoff');
      return store.board.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    this.ctx.drainQueue();
    const note = hasAssignedCheckers
      ? '该派工单已指定审查人，状态未自动结案；请通过 submit_for_review 提交审查。'
      : didAutoCommit && !ownsIntegration && fromSeat.access === 'write'
        ? '工作树已代提交新改动（尚未合入集成分支）；如需合入请用本派工单编号调用 submit_for_review，内核会创建关联的审查单。'
        : undefined;
    return {
      seq: ev.seq,
      committedSha,
      ...(linkedAssignment ? { assignmentId: linkedAssignment.id } : {}),
      ...(note ? { note } : {}),
    };
  }

  acceptAndMerge(taskId: TaskId, leadSeat: Seat, args: McpArgs<'accept_and_merge'>) {
    return acceptAndMergeOp(this.ctx, this.deps, taskId, leadSeat, args);
  }

  private async commitLeadWorkIfNeeded(taskId: TaskId): Promise<void> {
    const { store } = this.ctx;
    if (!leadUsesIntegrationWorktree(store, taskId)) return;
    const task = store.tasks.getTask(taskId);
    if (!task || task.status === 'archived') return;
    const lead = store.tasks.getSeat(taskId, task.leadSeatId);
    if (!lead) return;
    const integration = store.runtime.worktree(taskId, null);
    if (!integration) return;
    if (this.deps.turns.has(lead.id) || lead.runtime === 'running') {
      if (await this.ctx.worktrees.hasUncommittedDelivery(integration.path)) {
        throw new KernelError('conflict', '主控正在工作且独立工作树有未提交改动，请等本回合结束后再刷新合入预览');
      }
      return;
    }
    await commitSeatWorkAndEmit(this.ctx, taskId, lead, `主控在独立工作树的改动（${task.title}）`, null);
  }

  async mergePreview(taskId: TaskId): Promise<MergePreviewResult> {
    await this.commitLeadWorkIfNeeded(taskId);
    return this.deps.integrationChecks.preview(taskId, await this.ctx.worktrees.mergePreview(taskId));
  }

  mergeApply(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string): Promise<MergeApplyResult> {
    return mergeApplyOp(this.ctx, this.deps, taskId, expectedTargetHead, expectedCandidateSha);
  }
}
