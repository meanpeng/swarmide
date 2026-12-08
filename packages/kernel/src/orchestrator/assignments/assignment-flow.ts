import {
  clipPayloadText, formatCommitRef, payloadBudgetFor, payloadBytes,
  type Assignment, type AssignmentId, type BoardRecord, type BoardSeq,
  type ReviewRequestPayload, type MergeApplyResult, type MergePreviewResult, type ReviewEscalationDecision,
  type DeliveryPreflightResult, type Seat, type SeatId, type TaskContract, type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { ExperienceService } from '../../experience/service';
import { contextPaths } from '../../util/context-paths';
import { KeyedMutex } from '../../util/emitter';
import { newId } from '../../util/ids';
import { gitOrThrow } from '../../worktree/git';
import {
  arbitrateReview as arbitrateReviewOp,
  decideEscalation as decideEscalationOp,
  dispute as disputeOp,
  reconcileEscalations as reconcileEscalationsOp,
  reviewVerdict as reviewVerdictOp,
} from './assignment-review';
import { forkOrigin } from '../turns/checkpoints';
import { emitTask, fromSnapshotOf, parseIntegrationCheckNames, type OrchestratorContext } from '../context';
import { assertPreflightCurrent, checkDelivery, PREFLIGHT_RUNNING_NOTE, returnPreflight, type PreflightSubmission } from '../checks/delivery-preflight';
import type { BackgroundChecks } from '../checks/background-checks';
import type { DeliveryReader } from './deliveries';
import {
  clearPendingCheckFailures, formatVerification, preparationOf, readVerification, recordCheckFailure, replayVerification,
  type CheckedDelivery,
} from './delivery-verification';
import type { DecisionGates } from '../gates';
import type { IntegrationChecks } from '../checks/integration-checks';
import { finalizeMergeInTx } from '../merge-intent';
import { hasApprovalQuorum } from './review';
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
  readonly sessions: { dropSeatSession(seat: Seat): Promise<void> };
}

/** Everything a submission needs after its candidate commit exists. */
interface Submission extends PreflightSubmission {
  summary: string;
  verification: ReturnType<typeof readVerification>;
  prepared: ReturnType<typeof preparationOf>;
  checkEvents: BoardRecord[];
  newTitle: string | null;
  roundLimit: number;
  savedLimit: number;
  commitRes: { sha: string; diffStat: string } | null;
}

/** Assignment titles are given explicitly by the caller (contract v5); they are never cut out of the brief. */
function requireAssignmentTitle(raw: unknown, message = 'title is required（≤60 字，说明这项派活是什么）'): string {
  const title = typeof raw === 'string' ? raw.trim() : '';
  if (!title || title.length > 60) throw new KernelError('bad_request', message);
  return title;
}

export class AssignmentFlow {
  private readonly assigning = new Map<SeatId, number>();
  private readonly submissions = new KeyedMutex();

  constructor(private readonly ctx: OrchestratorContext, private readonly deps: AssignmentFlowDeps) {}

  isAssigning(seatId: SeatId): boolean { return this.assigning.has(seatId); }
  hasPreflight(taskId: TaskId): boolean { return this.deps.checks.hasPreflight(taskId); }

  setTaskContract(taskId: TaskId, args: Record<string, unknown>) {
    const strList = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
    const previous = this.ctx.store.tasks.getTask(taskId)?.contract;
    const integrationChecks = args.integrationChecks === undefined ? previous?.integrationChecks : parseIntegrationCheckNames(args.integrationChecks);
    const deliveryChecks = args.deliveryChecks === undefined ? previous?.deliveryChecks
      : Array.isArray(args.deliveryChecks) && args.deliveryChecks.length === 0 ? [] : parseIntegrationCheckNames(args.deliveryChecks);
    const contract: TaskContract = { doneCriteria: strList(args.doneCriteria), constraints: strList(args.constraints), outOfScope: strList(args.outOfScope), ...(integrationChecks ? { integrationChecks } : {}), ...(deliveryChecks?.length ? { deliveryChecks } : {}) };
    this.ctx.store.tasks.updateTask(taskId, { contract }, this.ctx.now());
    emitTask(this.ctx, taskId);
    return { ok: true, doneCriteriaCount: contract.doneCriteria.length, constraintsCount: contract.constraints.length, outOfScopeCount: contract.outOfScope.length, ...(contract.integrationChecks ? { integrationChecks: contract.integrationChecks } : {}), ...(contract.deliveryChecks ? { deliveryChecks: contract.deliveryChecks } : {}) };
  }

  async assign(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const resolved = this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? ''));
    const brief = String(args.brief ?? '').trim();
    if (!brief) throw new KernelError('bad_request', 'brief is required');
    const title = requireAssignmentTitle(args.title);
    const checkerHandles = Array.isArray(args.checkers) ? args.checkers.map(String) : [];
    const refs = Array.isArray(args.refs)
      ? store.board.eventsBySeqs(taskId, [...new Set(args.refs.filter(Number.isSafeInteger))].slice(0, 10)).map((e) => e.seq)
      : [];
    for (const h of checkerHandles) this.ctx.resolveTargetSeat(taskId, h);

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
        if (n > 0) this.assigning.set(resolved.id, n); else this.assigning.delete(resolved.id);
      }
      const status = store.tasks.getTask(taskId)?.status;
      if (status === 'archived' || status === 'completed') throw new KernelError('conflict', '任务已结束，派活未生效');
      target = this.ctx.resolveTargetSeat(taskId, resolved.handle);
      if (target.id !== resolved.id) throw new KernelError('conflict', `成员 @${resolved.handle} 在派活过程中发生变化，请重新派活`);
    }

    const checkerIds = checkerHandles.length > 0
      ? checkerHandles.map((h) => this.ctx.resolveTargetSeat(taskId, h).id).filter((id) => id !== target.id)
      : store.tasks.checkersOf(taskId, target.id).filter((id) => store.tasks.getSeat(taskId, id)?.lifecycle === 'active');

    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, leadSeat.id);
    const assignment: Assignment = {
      id: newId('asg') as AssignmentId, taskId, seatId: target.id, title, brief, state: 'working',
      reviewRound: 0, checkerSeatIds: checkerIds, deliverySha: null, createdAt: now, updatedAt: now,
    };
    const ownedPaths = contextPaths(target.charter.ownedPaths);
    const baseSha = target.worktree?.headSha;
    const ev = store.tx(() => {
      store.workflow.insertAssignment(assignment);
      if (args.allowExtraReviewRound === true) store.workflow.setAssignmentRoundLimit(taskId, assignment.id, this.ctx.maxReviewRounds + 1);
      const conflictNote = worktreeSync?.status === 'conflict'
        ? `\n[内核提示] 你的工作树与集成分支自动同步冲突（${worktreeSync.conflictFiles.join(', ') || '未知文件'}），已保持原样；请先在工作树中合并集成分支最新提交再开工。`
        : '';
      const e = store.board.appendEvent({
        taskId, kind: 'handoff', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
        body: `[派活 -> @${target.handle}] ${brief}${conflictNote}`, refs,
        payload: { type: 'assign', assignmentId: assignment.id, title, seatId: target.id, checkerSeatIds: checkerIds, worktreeSync, verificationAvailable: target.access === 'write' && Boolean(target.worktree), ...(ownedPaths.total ? { ownedPaths } : {}), ...(baseSha ? { baseSha } : {}) },
        createdAt: now,
      });
      store.board.insertDelivery(taskId, e.seq, target.id, 'handoff');
      store.tasks.updateTaskExt(taskId, { stallStage: 0 });
      return store.board.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    this.ctx.drainQueue();
    return { assignmentId: assignment.id, seq: ev.seq, state: assignment.state, seatHandle: target.handle, worktreeSync };
  }

  async syncWorktree(taskId: TaskId, args: Record<string, unknown>) {
    const handle = typeof args.seatHandle === 'string' ? args.seatHandle.trim() : '';
    const stashDirty = args.stashDirty === true;
    const seats = handle
      ? [this.ctx.resolveTargetSeat(taskId, handle)]
      : this.ctx.store.tasks.listSeats(taskId).filter((s) => s.lifecycle === 'active' && s.role === 'member' && s.access === 'write');
    const results: { seat: string; status: string; conflictFiles: string[]; reason: string | null; stashed?: boolean }[] = [];
    for (const seat of seats) {
      if (seat.access !== 'write' || seat.role !== 'member') { results.push({ seat: seat.handle, status: 'skipped', conflictFiles: [], reason: '只读成员或主控没有独立工作树' }); continue; }
      if (!seat.worktree) { results.push({ seat: seat.handle, status: 'skipped', conflictFiles: [], reason: '工作树尚未创建（首次派活时自动创建并同步）' }); continue; }
      const r = await this.deps.wtFlow.syncSeat(taskId, seat.id, { stashDirty });
      results.push({ seat: seat.handle, status: r.status, conflictFiles: r.conflictFiles, reason: r.reason, ...(r.stashed ? { stashed: true } : {}) });
    }
    return { results };
  }

  private hasReviewClearance(a: Assignment): boolean {
    return a.state === 'accepted' && Boolean(a.deliverySha) && (
      this.ctx.store.workflow.hasReviewWaiver(a) || hasApprovalQuorum(a, this.ctx.store.workflow.verdicts(a.taskId, a.id, a.reviewRound))
    );
  }

  private async commitAndEmit(taskId: TaskId, seat: Seat, summary: string, worktreeSeatId: SeatId | null = seat.id) {
    const res = await this.ctx.worktrees.commitSeatWork(taskId, seat, summary, worktreeSeatId);
    if (res?.committed) {
      const wt = this.ctx.store.runtime.worktree(taskId, worktreeSeatId);
      if (wt) this.ctx.emit('worktree/updated', { worktree: wt });
      this.ctx.store.tasks.updateTaskExt(taskId, { pingpongCount: 0 });
    }
    return res;
  }

  prepareDeliveryCheck(taskId: TaskId, authorSeat: Seat, args: Record<string, unknown>) {
    return this.submissions.run(`${taskId}:${authorSeat.id}`, async () => {
      const { store, worktrees } = this.ctx;
      const assignment = this.ownedAssignment(taskId, authorSeat, args.assignmentId);
      if (authorSeat.access !== 'write' || !store.runtime.worktree(taskId, authorSeat.id)) throw new KernelError('conflict', '验证需要成员自己的 Git 工作树');
      this.assertCurrentAssignment(assignment);
      if (assignment.state !== 'briefed' && assignment.state !== 'working' && assignment.state !== 'changes_requested') {
        throw new KernelError('conflict', '只有待交付或待修改的任务可以准备验证');
      }
      if (assignment.reviewRound >= store.workflow.assignmentRoundLimit(taskId, assignment.id, this.ctx.maxReviewRounds)) {
        throw new KernelError('conflict', '交付已达到审查轮次上限');
      }
      const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : assignment.brief;
      await this.commitAndEmit(taskId, authorSeat, summary);
      const snapshot = await worktrees.inspectSeatDelivery(taskId, authorSeat.id);
      const range = await this.deps.deliveries.candidateRange(assignment, snapshot.sha);
      if (!range.ok) throw new KernelError('conflict', range.message);
      this.assertCurrentAssignment(assignment);
      const round = assignment.reviewRound + 1;
      const last = store.board.deliveryCheckEvents(taskId, assignment.id, round).at(-1);
      const result = { assignmentId: assignment.id, deliverySha: snapshot.sha, baseSha: range.baseSha, worktree: snapshot.path };
      const same = preparationOf(last);
      if (last && same?.deliverySha === result.deliverySha && same.baseSha === result.baseSha && same.worktree === result.worktree) {
        return { ...result, preparedSeq: last.seq };
      }
      this.deps.turns.flushSegment(taskId, authorSeat.id);
      const event = store.board.appendEvent({
        taskId, kind: 'system', from: { kind: 'kernel' },
        body: `已为 @${authorSeat.handle} 准备验证提交 ${formatCommitRef(snapshot.sha)}。`,
        payload: { type: 'delivery_check_prepared', ...result, round }, createdAt: this.ctx.now(),
      });
      this.ctx.emit('board/appended', { event });
      return { ...result, preparedSeq: event.seq };
    });
  }

  private ownedAssignment(taskId: TaskId, author: Seat, id: unknown): Assignment {
    if (typeof id !== 'string' || !id.trim()) throw new KernelError('bad_request', '请提供 assignmentId');
    const a = this.ctx.store.workflow.getAssignment(taskId, id.trim() as AssignmentId);
    if (!a || a.seatId !== author.id) throw new KernelError('not_found', '交付不存在或不属于当前成员');
    return a;
  }

  private assertCurrentAssignment(expected: Assignment): void {
    const { store } = this.ctx;
    const task = store.tasks.getTask(expected.taskId);
    const cur = store.workflow.getAssignment(expected.taskId, expected.id);
    if (!task || task.status === 'archived' || task.status === 'completed' ||
        store.tasks.getSeat(expected.taskId, expected.seatId)?.lifecycle !== 'active' ||
        !cur || cur.state !== expected.state || cur.reviewRound !== expected.reviewRound || cur.deliverySha !== expected.deliverySha) {
      throw new KernelError('conflict', '任务、成员或交付已变化，请重新核对');
    }
  }

  submitForReview(taskId: TaskId, author: Seat, args: Record<string, unknown>): Promise<CheckedDelivery> {
    return this.submissions.run(`${taskId}:${author.id}`, () => this.submit(taskId, author, args));
  }

  private assertNotFrozen(taskId: TaskId, seatId: SeatId, detail: (reason: string) => string): void {
    const frozen = this.ctx.store.tasks.seatExt(taskId, seatId).frozenReason;
    if (frozen) throw new KernelError('conflict', detail(frozen));
  }

  private async submit(taskId: TaskId, authorSeat: Seat, args: Record<string, unknown>): Promise<CheckedDelivery> {
    const { store } = this.ctx;
    if (this.deps.checks.hasPreflight(taskId, authorSeat.id)) throw new KernelError('conflict', '上一次提审的检查还在运行，结果出来前不要重复提交');
    const task = store.tasks.getTask(taskId)!;
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '提交审查';
    const verification = readVerification(args.verification);
    const verifiedAsg = verification ? this.ownedAssignment(taskId, authorSeat, args.assignmentId) : null;
    const prepared = verification ? preparationOf(store.board.getEvent(taskId, verification.preparedSeq)) : null;
    const checkEvents = verifiedAsg && prepared ? store.board.deliveryCheckEvents(taskId, verifiedAsg.id, prepared.round) : [];
    if (verification && verifiedAsg) {
      if (!prepared || prepared.assignmentId !== verifiedAsg.id) throw new KernelError('conflict', '验证记录不属于本次交付，请先调用 prepare_delivery_check');
      const replay = replayVerification(checkEvents, verification);
      if (replay) return replay;
      if (prepared.round !== verifiedAsg.reviewRound + 1 || checkEvents.at(-1)?.seq !== verification.preparedSeq) {
        throw new KernelError('conflict', '验证记录已过期，请使用最新的准备记录');
      }
    }

    this.assertNotFrozen(taskId, authorSeat.id, (r) => `工作树写锁已冻结（${r}），禁止提交审查或代提交`);

    const open = store.workflow.assignmentsOf(taskId, authorSeat.id).filter((a) => a.state !== 'accepted' && a.state !== 'cancelled');
    let latestOpen: Assignment | undefined;
    if (typeof args.assignmentId === 'string' && args.assignmentId.trim()) {
      const picked = store.workflow.getAssignment(taskId, args.assignmentId.trim() as AssignmentId);
      if (!picked || picked.seatId !== authorSeat.id) throw new KernelError('not_found', `交付 ${args.assignmentId} 不存在或不属于 @${authorSeat.handle}`);
      if (picked.state === 'cancelled' || this.hasReviewClearance(picked)) throw new KernelError('conflict', `交付 ${picked.id} 已结案（${picked.state}），不可再提交审查`);
      latestOpen = picked;
    } else {
      const submittable = open.filter((a) => a.state !== 'escalated');
      if (submittable.length > 1) {
        throw new KernelError('conflict', `你有 ${submittable.length} 个未结交付：${submittable.map((a) => `${a.id}（${a.state}，第 ${a.reviewRound} 轮）`).join('、')}；请在 submit_for_review 中传 assignmentId 指明本次提交的是哪一个`);
      }
      latestOpen = submittable[0] ?? open[open.length - 1];
    }

    if (latestOpen?.state === 'escalated') throw new KernelError('conflict', `交付 ${latestOpen.id} 已达 ${store.workflow.assignmentRoundLimit(taskId, latestOpen.id, this.ctx.maxReviewRounds)} 轮审查上限，须等待裁决后才能重新提审`);
    if (latestOpen?.state === 'in_review') throw new KernelError('conflict', `交付 ${latestOpen.id} 正在第 ${latestOpen.reviewRound} 轮审查中，请等待审查结论后再提交`);
    const savedLimit = latestOpen ? store.workflow.assignmentRoundLimit(taskId, latestOpen.id, this.ctx.maxReviewRounds) : this.ctx.maxReviewRounds;
    const roundLimit = latestOpen?.state === 'accepted' ? Math.max(savedLimit, latestOpen.reviewRound + 1) : savedLimit;
    if (latestOpen && latestOpen.reviewRound >= roundLimit) throw new KernelError('conflict', `交付 ${latestOpen.id} 已达最大审查轮次（${roundLimit}），不可继续提交`);
    const existing = latestOpen ?? null;
    const newTitle = existing ? null : requireAssignmentTitle(args.title, 'submit_for_review 没有关联到已有派活时必须提供 title（≤60 字），说明这项交付是什么');
    if (!verification && !task.contract?.deliveryChecks?.length && existing && store.board.deliveryCheckEvents(taskId, existing.id, existing.reviewRound + 1).length > 0) {
      throw new KernelError('conflict', '本轮已准备验证，请提交当前候选的检查结果');
    }

    let commitRes: { sha: string; diffStat: string } | null = null;
    if (verification && prepared && verifiedAsg) {
      this.assertCurrentAssignment(verifiedAsg);
      const cand = await this.ctx.worktrees.inspectSeatDelivery(taskId, authorSeat.id);
      this.assertCurrentAssignment(verifiedAsg);
      if (cand.sha !== prepared.deliverySha || cand.path !== prepared.worktree) throw new KernelError('conflict', '工作树提交已变化，请重新准备并运行检查');
      if (verification.checks.some((c) => c.exitCode !== 0)) {
        this.deps.turns.flushSegment(taskId, authorSeat.id);
        const failure = recordCheckFailure(this.ctx, verifiedAsg, authorSeat, task.leadSeatId, prepared, verification, checkEvents, this.ctx.now());
        this.deps.turns.get(authorSeat.id)?.deferredSeqs.add(failure.seq);
        this.ctx.emit('board/appended', { event: failure });
        this.ctx.drainQueue();
        return { assignmentId: verifiedAsg.id, reviewRound: verifiedAsg.reviewRound, deliverySha: prepared.deliverySha, checkers: [], status: 'verification_failed', verificationSeq: failure.seq };
      }
      const stat = await gitOrThrow(cand.path, ['diff', '--stat', prepared.baseSha, cand.sha, '--']);
      this.assertCurrentAssignment(verifiedAsg);
      commitRes = { sha: cand.sha, diffStat: stat.trim() };
    }

    const checkerIds = existing?.checkerSeatIds.length ? existing.checkerSeatIds : store.tasks.checkersOf(taskId, authorSeat.id);
    const checkerSeats = [...new Set(checkerIds)].map((id) => store.tasks.getSeat(taskId, id)).filter((s): s is Seat => s !== null && s.lifecycle === 'active' && s.id !== authorSeat.id);
    if (existing?.checkerSeatIds.some((id) => !checkerSeats.some((c) => c.id === id))) throw new KernelError('conflict', '指定审查人已不在岗，请主控重新指派交付及审查人');
    if (typeof args.checker === 'string' && args.checker.trim()) {
      const explicit = this.ctx.resolveTargetSeat(taskId, args.checker);
      if (explicit.id === authorSeat.id) throw new KernelError('bad_request', '作者不能指定自己为审查人（必须交叉审查）');
      if (checkerSeats.length === 0) checkerSeats.push(explicit);
      else if (!checkerSeats.some((c) => c.id === explicit.id)) throw new KernelError('bad_request', '请使用交付已指定的审查人');
    }
    if (checkerSeats.length === 0) {
      const lead = store.tasks.getSeat(taskId, task.leadSeatId)!;
      if (lead.id === authorSeat.id) throw new KernelError('bad_request', '缺少独立审查人：作者不能自审');
      checkerSeats.push(lead);
    }

    if (!verification && authorSeat.access === 'write' && authorSeat.worktree) commitRes = await this.commitAndEmit(taskId, authorSeat, summary);

    const deliverySha = commitRes?.sha ?? authorSeat.worktree?.headSha ?? 'no-git-commit';
    const submission: Submission = {
      task, authorSeat, existing, deliverySha, summary, verification, prepared, checkEvents, newTitle, checkerSeats, roundLimit, savedLimit, commitRes,
    };
    if ((commitRes || (authorSeat.access === 'write' && authorSeat.worktree)) && task.contract?.deliveryChecks?.length) {
      void this.deps.checks.run({ kind: 'preflight', taskId, seatId: authorSeat.id },
        (signal, release) => this.runPreflight(submission, signal, release))
        .catch((error: unknown) => {
          console.error('提审检查结果记录失败', error);
          if (!this.ctx.isClosed()) this.ctx.emit('kernel/notice', { taskId, level: 'error', message: '提审检查结果未能写盘，请重新提审。' });
        });
      return {
        assignmentId: existing?.id ?? null, reviewRound: existing?.reviewRound ?? 0, deliverySha,
        checkers: checkerSeats.map((c) => c.handle), status: 'checking', note: PREFLIGHT_RUNNING_NOTE,
      };
    }
    return this.finishSubmission(submission, [], true);
  }

  /** Runs the configured checks off the tool call, then sends the candidate to review or back to its author. */
  private async runPreflight(sub: Submission, signal: AbortSignal, release: () => void): Promise<void> {
    const { task, authorSeat } = sub;
    const preflight = await checkDelivery(this.ctx, task, authorSeat.id, sub.deliverySha, signal)
      .catch((error: unknown): DeliveryPreflightResult[] => {
        if (!signal.aborted) console.error('运行提审检查失败', error);
        return [{ command: '提审检查', status: 'unavailable', exitCode: null, output: '内核未能执行检查，请重试。' }];
      });
    await this.submissions.run(`${task.id}:${authorSeat.id}`, async () => {
      if (signal.aborted || this.ctx.isClosed()) return;
      let reason: 'failed' | 'stale' = 'failed';
      if (preflight.length === task.contract?.deliveryChecks?.length && preflight.every(({ status, sandboxLimited }) =>
        status === 'passed' || (status === 'unavailable' && sandboxLimited === true))) {
        try {
          await this.finishSubmission(sub, preflight, false, signal);
          release();
          this.ctx.drainQueue();
          return;
        } catch (error) {
          if (signal.aborted || this.ctx.isClosed()) return;
          if (error instanceof KernelError && error.code === 'conflict') reason = 'stale';
          else {
            console.error('提审检查通过后记录提审失败', error);
            preflight.push({ command: '记录提审', status: 'unavailable', exitCode: null, output: '内核未能记录提审，请重试。' });
          }
        }
      }
      const event = returnPreflight(this.ctx, sub, preflight, reason);
      release();
      if (!event) return;
      this.ctx.emit('board/appended', { event });
      this.ctx.drainQueue();
    });
  }

  /** Records the review request. `inline` is true while the author's tool call is still open. */
  private async finishSubmission(sub: Submission, preflight: DeliveryPreflightResult[], inline: boolean, signal?: AbortSignal): Promise<CheckedDelivery> {
    const { store } = this.ctx;
    const { task, authorSeat, existing, deliverySha, summary, verification, prepared, checkEvents, newTitle, checkerSeats, roundLimit, savedLimit, commitRes } = sub;
    const taskId = task.id;
    const reviewContext = commitRes
      ? await this.deps.deliveries.candidateContext(existing ?? { taskId, seatId: authorSeat.id, createdAt: this.ctx.now() }, deliverySha, prepared)
      : {};
    if (signal) {
      signal.throwIfAborted();
      await assertPreflightCurrent(this.ctx, sub);
      signal.throwIfAborted();
    }
    const now = this.ctx.now();
    if (inline) this.deps.turns.flushSegment(taskId, authorSeat.id);
    let assignmentId!: AssignmentId, nextRound!: number, ev!: BoardRecord;

    store.tx(() => {
      if (existing) {
        const cur = store.workflow.getAssignment(taskId, existing.id);
        if (!cur || cur.state !== existing.state || cur.reviewRound !== existing.reviewRound || cur.deliverySha !== existing.deliverySha) {
          throw new KernelError('conflict', '交付状态已变化，请重新核对');
        }
        assignmentId = existing.id;
        nextRound = existing.reviewRound + 1;
        store.workflow.updateAssignment(taskId, assignmentId, { state: 'in_review', reviewRound: nextRound, deliverySha }, now);
        if (roundLimit > savedLimit) store.workflow.setAssignmentRoundLimit(taskId, assignmentId, roundLimit);
        store.workflow.setAssignmentCheckers(taskId, assignmentId, checkerSeats.map((c) => c.id));
      } else {
        assignmentId = newId('asg') as AssignmentId;
        nextRound = 1;
        store.workflow.insertAssignment({ id: assignmentId, taskId, seatId: authorSeat.id, title: newTitle!, brief: summary, state: 'in_review', reviewRound: 1, checkerSeatIds: checkerSeats.map((c) => c.id), deliverySha, createdAt: now, updatedAt: now });
      }
      const contractText = nextRound === 1 && task.contract ? `\n[任务完成标准] ${task.contract.doneCriteria.join('；')}` : '';
      const related = existing ? store.board.assignmentEventRefs(taskId, assignmentId, existing.reviewRound) : [];
      const inherited = existing ? store.board.eventsBySeqs(taskId, related).find((e) => e.kind === 'handoff')?.refs ?? [] : [];
      const refs = [...new Set([...related, ...inherited, ...(verification ? [verification.preparedSeq] : [])])];
      const preflightText = preflight.length ? `\n[内核提审检查] ${preflight.map(({ command, status, sandboxLimited }) =>
        `${command} (${status}${sandboxLimited ? '，隔离沙箱受限，请复核' : ''})`).join('；')}` : '';
      const checkText = verification ? `\n[作者报告的验证结果]\n${formatVerification(verification)}` : '';
      ev = store.board.appendEvent({
        taskId, kind: 'review_request', from: { kind: 'seat', seatId: authorSeat.id }, fromSnapshot: fromSnapshotOf(authorSeat),
        body: `提交第 ${nextRound} 轮审查（${formatCommitRef(deliverySha)}）：${summary}${contractText}${preflightText}${checkText}`, refs,
        payload: { type: 'review_request', assignmentId, title: existing?.title ?? newTitle!, round: nextRound, deliverySha, previousDeliverySha: existing?.deliverySha ?? null, diffStat: commitRes?.diffStat ?? '', ...reviewContext, ...(preflight.length ? { preflight } : {}), checkerHandles: checkerSeats.map((c) => c.handle), ...(verification && prepared ? { verification } : {}) } satisfies Omit<ReviewRequestPayload, 'anchor' | 'links' | 'severity'>,
        createdAt: now,
      });
      if (verification) clearPendingCheckFailures(this.ctx, taskId, [authorSeat.id, task.leadSeatId], checkEvents, now);
      for (const c of checkerSeats) store.board.insertDelivery(taskId, ev.seq, c.id, 'handoff');
      store.tasks.updateTaskExt(taskId, { stallStage: 0 });
    });

    this.ctx.emit('board/appended', { event: store.board.getEvent(taskId, ev.seq)! });
    if (inline) this.ctx.drainQueue();
    const experienceHint = inline && !authorSeat.ephemeral && nextRound >= 2 ? this.deps.experience.reflectionHintIfNeeded(task, authorSeat.handle, '已完成审查打回后的修复提审') : null;
    return { assignmentId, reviewRound: nextRound, deliverySha, checkers: checkerSeats.map((c) => c.handle), ...(verification ? { verificationSeq: ev.seq } : {}), ...(preflight.length ? { preflight } : {}), ...(experienceHint ? { experienceHint } : {}) };
  }

  reconcileEscalations(taskId: TaskId, seatId?: SeatId): BoardSeq[] {
    return reconcileEscalationsOp(this.ctx, this.deps.gates, taskId, seatId);
  }

  async reviewVerdict(taskId: TaskId, checkerSeat: Seat, args: Record<string, unknown>) {
    return reviewVerdictOp(this.ctx, this.deps, taskId, checkerSeat, args);
  }

  async decideEscalation(params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision }, leadRationale?: string) {
    return decideEscalationOp(this.ctx, this.deps.gates, params, leadRationale);
  }

  arbitrateReview(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    return arbitrateReviewOp(this.ctx, this.deps, taskId, leadSeat, args);
  }

  dispute(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq; assignmentId?: AssignmentId; round?: number } {
    return disputeOp(this.ctx, this.deps.turns, taskId, fromSeat, args);
  }

  async reportDone(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): Promise<{ seq: BoardSeq; committedSha: string | null; assignmentId?: AssignmentId; note?: string }> {
    const { store } = this.ctx, task = store.tasks.getTask(taskId)!;
    const summary = String(args.summary ?? '').trim();
    if (!summary) throw new KernelError('bad_request', 'summary is required');
    let linkedAssignment: Assignment | null = null;
    if (args.assignmentId !== undefined && args.assignmentId !== null && String(args.assignmentId).trim() !== '') {
      const aid = String(args.assignmentId).trim() as AssignmentId;
      const found = store.workflow.getAssignment(taskId, aid);
      if (!found || found.seatId !== fromSeat.id) throw new KernelError('bad_request', `派工单 ${aid} 不存在或不属于当前成员`);
      linkedAssignment = found;
    } else if (fromSeat.access === 'read') {
      const openReadOnly = store.workflow.assignmentsOf(taskId, fromSeat.id).filter((a) => a.state === 'briefed' || a.state === 'working');
      if (openReadOnly.length > 1) throw new KernelError('bad_request', '当前有多个未结只读派工单，请在 report_done 中指定 assignmentId 以明确完成归属');
      if (openReadOnly.length === 1) linkedAssignment = openReadOnly[0]!;
    }
    let committedSha: string | null = null;
    const origin = fromSeat.role === 'lead' ? forkOrigin(store, taskId) : null;
    const ownsIntegration = origin !== null && origin.isolatedWorktree !== false;
    if (fromSeat.access === 'write' && (fromSeat.worktree || ownsIntegration)) {
      this.assertNotFrozen(taskId, fromSeat.id, (r) => `工作树写锁已冻结（${r}），禁止代提交或汇报完成`);
      committedSha = (await this.commitAndEmit(taskId, fromSeat, summary, ownsIntegration ? null : fromSeat.id))?.sha ?? null;
    }
    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, fromSeat.id);
    const hasAssignedCheckers = Boolean(linkedAssignment && linkedAssignment.checkerSeatIds.length > 0);
    const ev = store.tx(() => {
      // Only auto-accept unreviewed read-only assignments; assignments with assigned checkers MUST go through submit_for_review.
      if (linkedAssignment && fromSeat.access === 'read' && !hasAssignedCheckers && (linkedAssignment.state === 'briefed' || linkedAssignment.state === 'working')) {
        store.workflow.updateAssignment(taskId, linkedAssignment.id, { state: 'accepted' }, now);
      }
      const payload = { type: 'report_done', summary: '', committedSha, ...(linkedAssignment ? { assignmentId: linkedAssignment.id } : {}) };
      payload.summary = clipPayloadText(summary, payloadBudgetFor('agent_message:report_done') - payloadBytes(payload) + 2);
      const e = store.board.appendEvent({
        taskId, kind: 'agent_message', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat),
        body: `[完成汇报] ${payload.summary}${committedSha ? ` (sha: ${committedSha.slice(0, 10)})` : ''}`,
        payload, createdAt: now,
      });
      if (fromSeat.id !== task.leadSeatId) store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'handoff');
      return store.board.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    this.ctx.drainQueue();
    return {
      seq: ev.seq, committedSha,
      ...(linkedAssignment ? { assignmentId: linkedAssignment.id } : {}),
      ...(hasAssignedCheckers ? { note: '该派工单已指定审查人，状态未自动结案；请通过 submit_for_review 提交审查。' } : {}),
    };
  }

  async acceptAndMerge(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>): Promise<{ status: string; integrationHead?: string; integrationWorktree?: string; conflictFiles?: string[] }> {
    const { store } = this.ctx;
    let targetSeat: Seat | null = null, assignment: Assignment | null = null;
    if (typeof args.assignmentId === 'string' && args.assignmentId) {
      assignment = store.workflow.getAssignment(taskId, args.assignmentId as AssignmentId);
      if (assignment) targetSeat = store.tasks.getSeat(taskId, assignment.seatId);
    } else if (typeof args.seatHandle === 'string' && args.seatHandle) {
      targetSeat = this.ctx.resolveTargetSeat(taskId, args.seatHandle);
      assignment = store.workflow.assignmentsOf(taskId, targetSeat.id).reverse()[0] ?? null;
    }
    if (!targetSeat) throw new KernelError('not_found', 'target seat or assignment not found');
    this.assertNotFrozen(taskId, targetSeat.id, (r) => `成员 @${targetSeat!.handle} 的工作树写锁已冻结（${r}），禁止验收或合入`);
    if (!assignment?.deliverySha || !this.hasReviewClearance(assignment)) throw new KernelError('conflict', '交付须由本轮指定审查人全部通过，或经裁决明确豁免，才能合入');

    const reviewedSha = assignment.deliverySha;
    if (reviewedSha === 'no-git-commit') return { status: 'accepted_no_worktree' };
    if (!store.runtime.worktree(taskId, targetSeat.id)) throw new KernelError('conflict', '交付的工作树不可用，无法合入已审查的提交');

    const accepted = assignment;
    const res = await this.ctx.worktrees.integrateSeatBranch(taskId, targetSeat.id, {
      sha: reviewedSha,
      validate: () => {
        const cur = store.workflow.getAssignment(taskId, accepted.id);
        if (!cur || cur.reviewRound !== accepted.reviewRound || cur.deliverySha !== reviewedSha || !this.hasReviewClearance(cur)) {
          throw new KernelError('conflict', '交付的审查状态已变化，请重新核对');
        }
      },
    });
    for (const sid of [targetSeat.id, null]) { const wt = store.runtime.worktree(taskId, sid); if (wt) this.ctx.emit('worktree/updated', { worktree: wt }); }

    if (res.status === 'conflict') {
      const ev = store.tx(() => {
        const cur = store.workflow.getAssignment(taskId, accepted.id);
        if (cur?.state === 'accepted' && cur.reviewRound === accepted.reviewRound && cur.deliverySha === reviewedSha) {
          store.workflow.updateAssignment(taskId, accepted.id, { state: 'changes_requested' }, this.ctx.now());
          store.workflow.setAssignmentRoundLimit(taskId, accepted.id, Math.max(store.workflow.assignmentRoundLimit(taskId, accepted.id, this.ctx.maxReviewRounds), accepted.reviewRound + 1));
        }
        const e = store.board.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: `@${targetSeat!.handle} 的已审查提交合入集成分支时发生冲突（${res.conflictFiles.join(', ')}）。请处理冲突后重新提审。`,
          payload: { type: 'integration_conflict', seatId: targetSeat!.id, assignmentId: accepted.id, conflictFiles: res.conflictFiles }, createdAt: this.ctx.now(),
        });
        if (targetSeat!.lifecycle === 'active') store.board.insertDelivery(taskId, e.seq, targetSeat!.id, 'handoff');
        store.board.insertDelivery(taskId, e.seq, leadSeat.id, 'lead');
        return store.board.getEvent(taskId, e.seq)!;
      });
      this.ctx.emit('board/appended', { event: ev });
      this.ctx.drainQueue();
    }
    const integrationWorktree = store.runtime.worktree(taskId, null)?.path;
    const baseResult = { ...res, ...(integrationWorktree ? { integrationWorktree } : {}) };
    return baseResult;
  }

  async mergePreview(taskId: TaskId): Promise<MergePreviewResult> { return this.deps.integrationChecks.preview(taskId, await this.ctx.worktrees.mergePreview(taskId)); }

  async mergeApply(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string): Promise<MergeApplyResult> {
    const { store } = this.ctx;
    if (!expectedTargetHead || !expectedCandidateSha) throw new KernelError('bad_request', '请使用包含目标与候选 SHA 的最新合入预览');
    const res = await this.ctx.worktrees.mergeApply(taskId, expectedTargetHead, expectedCandidateSha, (t, th, cs) => this.deps.integrationChecks.requirePassed(t, th, cs), (info) => finalizeMergeInTx(store, info));
    const integration = store.runtime.worktree(taskId, null);
    if (integration) this.ctx.emit('worktree/updated', { worktree: integration });
    if (res.status === 'merged') {
      if (res.receipt) this.ctx.emit('board/appended', { event: res.receipt });
      this.deps.gates.reconcileStale(taskId, (id) => this.reconcileEscalations(id));
      emitTask(this.ctx, taskId);
      const cleanup = await this.deps.wtFlow.cleanupTask(taskId, (seat) => this.deps.sessions.dropSeatSession(seat));
      if (res.intentId && !(cleanup.failed && cleanup.failed.length > 0)) store.runtime.clearMergeIntentCleanup(res.intentId, this.ctx.now());
      return { status: res.status, mergedSha: res.mergedSha, cleanup };
    }
    if (res.status === 'stale') this.ctx.emit('kernel/notice', { level: 'warn', message: '目标分支或候选提交在预览后已变化，请刷新预览后再次确认合入。', taskId });
    else if (res.status === 'conflict') this.ctx.emit('kernel/notice', { level: 'error', message: `合入存在冲突${res.conflictFiles?.length ? `（${res.conflictFiles.join(', ')}）` : ''}，已保持主工作区未修改。`, taskId });
    return { status: res.status, mergedSha: res.mergedSha };
  }
}
