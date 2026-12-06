import {
  formatCommitRef,
  type Assignment, type AssignmentId, type BoardEvent, type BoardSeq,
  type MergeApplyResult, type MergePreviewResult, type ReviewCheckResultPayload, type ReviewEscalationDecision,
  type ReviewEscalationDecisionPayload, type ReviewEscalationResolution, type ReviewVerdict,
  type Seat, type SeatId, type TaskContract, type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import type { ExperienceService } from '../experience/service';
import type { TalentService } from '../talent/service';
import { KeyedMutex } from '../util/emitter';
import { newId } from '../util/ids';
import { gitExec, gitOrThrow } from '../worktree/git';
import type { BlindBrainstorm } from './brainstorm';
import { forkOrigin } from './checkpoints';
import { fromSnapshotOf, isLeadFullAccess, type OrchestratorContext } from './context';
import type { DeliveryReader } from './deliveries';
import {
  clearPendingCheckFailures, formatVerification, preparationOf, readVerification, recordCheckFailure, replayVerification,
  type CheckedDelivery,
} from './delivery-verification';
import type { DecisionGates } from './gates';
import type { IntegrationChecks } from './integration-checks';
import { isProjectCheckName } from './project-scripts';
import { collectReviewBlockers, evaluateVerdictTransition, hasApprovalQuorum, sanitizeReviewFindings, type RawBlockerInput } from './review';
import type { TurnStream } from './turn-stream';
import type { WorktreeFlow } from './worktree-flow';

export interface AssignmentFlowDeps {
  readonly turns: TurnStream;
  readonly deliveries: DeliveryReader;
  readonly gates: DecisionGates;
  readonly wtFlow: WorktreeFlow;
  readonly brainstorm: BlindBrainstorm;
  readonly integrationChecks: IntegrationChecks;
  isReviewCheckRunning(assignmentId: AssignmentId, checkerId: SeatId, round: number): boolean;
  readonly experience: ExperienceService;
  readonly talent?: TalentService;
  dropSeatSession(seat: Seat): Promise<void>;
}

export class AssignmentFlow {
  private readonly assigning = new Map<SeatId, number>();
  private readonly submissions = new KeyedMutex();

  constructor(private readonly ctx: OrchestratorContext, private readonly deps: AssignmentFlowDeps) {}

  isAssigning(seatId: SeatId): boolean { return this.assigning.has(seatId); }

  setTaskContract(taskId: TaskId, args: Record<string, unknown>): { contract: TaskContract } {
    const strList = (v: unknown) => (Array.isArray(v) ? v.map(String).filter(Boolean) : []);
    const current = this.ctx.store.getTask(taskId)?.contract;
    const req = args.integrationChecks;
    if (req !== undefined && (!Array.isArray(req) || req.length < 1 || req.length > 8 || !req.every((n) => typeof n === 'string' && isProjectCheckName(n)))) {
      throw new KernelError('bad_request', '请填写 1 至 8 个已有的 npm 检查脚本名，例如 test 或 typecheck。');
    }
    const integrationChecks = req === undefined ? current?.integrationChecks : [...new Set(req as string[])];
    const contract: TaskContract = {
      doneCriteria: strList(args.doneCriteria), constraints: strList(args.constraints), outOfScope: strList(args.outOfScope),
      ...(integrationChecks ? { integrationChecks } : {}),
    };
    this.ctx.store.updateTask(taskId, { contract }, this.ctx.now());
    this.ctx.emit('task/updated', { task: this.ctx.store.getTask(taskId)! });
    return { contract };
  }

  async assign(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const resolved = this.ctx.resolveTargetSeat(taskId, String(args.seatHandle ?? ''));
    const brief = String(args.brief ?? '').trim();
    if (!brief) throw new KernelError('bad_request', 'brief is required');
    const checkerHandles = Array.isArray(args.checkers) ? args.checkers.map(String) : [];
    const refs = Array.isArray(args.refs)
      ? store.eventsBySeqs(taskId, [...new Set(args.refs.filter(Number.isSafeInteger))].slice(0, 10)).map((e) => e.seq)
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
      const status = store.getTask(taskId)?.status;
      if (status === 'archived' || status === 'completed') throw new KernelError('conflict', '任务已结束，派活未生效');
      target = this.ctx.resolveTargetSeat(taskId, resolved.handle);
      if (target.id !== resolved.id) throw new KernelError('conflict', `岗位 @${resolved.handle} 在派活过程中发生变化，请重新派活`);
    }

    const checkerIds = checkerHandles.length > 0
      ? checkerHandles.map((h) => this.ctx.resolveTargetSeat(taskId, h).id).filter((id) => id !== target.id)
      : store.checkersOf(taskId, target.id).filter((id) => store.getSeat(taskId, id)?.lifecycle === 'active');

    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, leadSeat.id);
    const assignment: Assignment = {
      id: newId('asg') as AssignmentId, taskId, seatId: target.id, brief, state: 'working',
      reviewRound: 0, checkerSeatIds: checkerIds, deliverySha: null, createdAt: now, updatedAt: now,
    };
    const ev = store.tx(() => {
      store.insertAssignment(assignment);
      if (args.allowExtraReviewRound === true) store.setAssignmentRoundLimit(taskId, assignment.id, this.ctx.maxReviewRounds + 1);
      const conflictNote = worktreeSync?.status === 'conflict'
        ? `\n[内核提示] 你的工作树与集成分支自动同步冲突（${worktreeSync.conflictFiles.join(', ') || '未知文件'}），已保持原样；请先在工作树中合并集成分支最新提交再开工。`
        : '';
      const e = store.appendEvent({
        taskId, kind: 'handoff', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat),
        body: `[派活 -> @${target.handle}] ${brief}${conflictNote}`, refs,
        payload: { type: 'assign', assignmentId: assignment.id, seatId: target.id, checkerSeatIds: checkerIds, worktreeSync, verificationAvailable: target.access === 'write' && Boolean(target.worktree) },
        createdAt: now,
      });
      store.insertDelivery(taskId, e.seq, target.id, 'handoff');
      store.updateTaskExt(taskId, { stallStage: 0 });
      return store.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    this.ctx.drainQueue();
    return { assignment, seq: ev.seq, worktreeSync };
  }

  async syncWorktree(taskId: TaskId, args: Record<string, unknown>) {
    const handle = typeof args.seatHandle === 'string' ? args.seatHandle.trim() : '';
    const stashDirty = args.stashDirty === true;
    const seats = handle
      ? [this.ctx.resolveTargetSeat(taskId, handle)]
      : this.ctx.store.listSeats(taskId).filter((s) => s.lifecycle === 'active' && s.role === 'member' && s.access === 'write');
    const results: { seat: string; status: string; conflictFiles: string[]; reason: string | null; stashed?: boolean }[] = [];
    for (const seat of seats) {
      if (seat.access !== 'write' || seat.role !== 'member') { results.push({ seat: seat.handle, status: 'skipped', conflictFiles: [], reason: '只读岗位或主控没有独立工作树' }); continue; }
      if (!seat.worktree) { results.push({ seat: seat.handle, status: 'skipped', conflictFiles: [], reason: '工作树尚未创建（首次派活时自动创建并同步）' }); continue; }
      const r = await this.deps.wtFlow.syncSeat(taskId, seat.id, { stashDirty });
      results.push({ seat: seat.handle, status: r.status, conflictFiles: r.conflictFiles, reason: r.reason, ...(r.stashed ? { stashed: true } : {}) });
    }
    return { results };
  }

  private hasReviewClearance(a: Assignment): boolean {
    return a.state === 'accepted' && Boolean(a.deliverySha) && (
      this.ctx.store.hasReviewWaiver(a) || hasApprovalQuorum(a, this.ctx.store.verdicts(a.taskId, a.id, a.reviewRound))
    );
  }

  private async commitAndEmit(taskId: TaskId, seat: Seat, summary: string, worktreeSeatId: SeatId | null = seat.id) {
    const res = await this.ctx.worktrees.commitSeatWork(taskId, seat, summary, worktreeSeatId);
    if (res?.committed) {
      const wt = this.ctx.store.worktree(taskId, worktreeSeatId);
      if (wt) this.ctx.emit('worktree/updated', { worktree: wt });
      this.ctx.store.updateTaskExt(taskId, { pingpongCount: 0 });
    }
    return res;
  }

  prepareDeliveryCheck(taskId: TaskId, authorSeat: Seat, args: Record<string, unknown>) {
    return this.submissions.run(`${taskId}:${authorSeat.id}`, async () => {
      const { store, worktrees } = this.ctx;
      const assignment = this.ownedAssignment(taskId, authorSeat, args.assignmentId);
      if (authorSeat.access !== 'write' || !store.worktree(taskId, authorSeat.id)) throw new KernelError('conflict', '验证需要岗位自己的 Git 工作树');
      this.assertCurrentAssignment(assignment);
      if (assignment.state !== 'briefed' && assignment.state !== 'working' && assignment.state !== 'changes_requested') {
        throw new KernelError('conflict', '只有待交付或待修改的任务可以准备验证');
      }
      if (assignment.reviewRound >= store.assignmentRoundLimit(taskId, assignment.id, this.ctx.maxReviewRounds)) {
        throw new KernelError('conflict', '交付已达到审查轮次上限');
      }
      const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim() : assignment.brief;
      await this.commitAndEmit(taskId, authorSeat, summary);
      const snapshot = await worktrees.inspectSeatDelivery(taskId, authorSeat.id);
      const range = await this.deps.deliveries.candidateRange(assignment, snapshot.sha);
      if (!range.ok) throw new KernelError('conflict', range.message);
      this.assertCurrentAssignment(assignment);
      const round = assignment.reviewRound + 1;
      const last = store.deliveryCheckEvents(taskId, assignment.id, round).at(-1);
      const result = { assignmentId: assignment.id, deliverySha: snapshot.sha, baseSha: range.baseSha, worktree: snapshot.path };
      const same = preparationOf(last);
      if (last && same?.deliverySha === result.deliverySha && same.baseSha === result.baseSha && same.worktree === result.worktree) {
        return { ...result, preparedSeq: last.seq };
      }
      this.deps.turns.flushSegment(taskId, authorSeat.id);
      const event = store.appendEvent({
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
    const a = this.ctx.store.getAssignment(taskId, id.trim() as AssignmentId);
    if (!a || a.seatId !== author.id) throw new KernelError('not_found', '交付不存在或不属于当前岗位');
    return a;
  }

  private assertCurrentAssignment(expected: Assignment): void {
    const { store } = this.ctx;
    const task = store.getTask(expected.taskId);
    const cur = store.getAssignment(expected.taskId, expected.id);
    if (!task || task.status === 'archived' || task.status === 'completed' ||
        store.getSeat(expected.taskId, expected.seatId)?.lifecycle !== 'active' ||
        !cur || cur.state !== expected.state || cur.reviewRound !== expected.reviewRound || cur.deliverySha !== expected.deliverySha) {
      throw new KernelError('conflict', '任务、岗位或交付已变化，请重新核对');
    }
  }

  submitForReview(taskId: TaskId, author: Seat, args: Record<string, unknown>): Promise<CheckedDelivery> {
    return this.submissions.run(`${taskId}:${author.id}`, () => this.submit(taskId, author, args));
  }

  private async submit(taskId: TaskId, authorSeat: Seat, args: Record<string, unknown>): Promise<CheckedDelivery> {
    const { store } = this.ctx;
    const task = store.getTask(taskId)!;
    const summary = typeof args.summary === 'string' ? args.summary.trim() : '提交审查';
    const verification = readVerification(args.verification);
    const verifiedAsg = verification ? this.ownedAssignment(taskId, authorSeat, args.assignmentId) : null;
    const prepared = verification ? preparationOf(store.getEvent(taskId, verification.preparedSeq)) : null;
    const checkEvents = verifiedAsg && prepared ? store.deliveryCheckEvents(taskId, verifiedAsg.id, prepared.round) : [];
    if (verification && verifiedAsg) {
      if (!prepared || prepared.assignmentId !== verifiedAsg.id) throw new KernelError('conflict', '验证记录不属于本次交付，请先调用 prepare_delivery_check');
      const replay = replayVerification(checkEvents, verification);
      if (replay) return replay;
      if (prepared.round !== verifiedAsg.reviewRound + 1 || checkEvents.at(-1)?.seq !== verification.preparedSeq) {
        throw new KernelError('conflict', '验证记录已过期，请使用最新的准备记录');
      }
    }

    const frozen = store.seatExt(taskId, authorSeat.id).frozenReason;
    if (frozen) throw new KernelError('conflict', `工作树写锁已冻结（${frozen}），禁止提交审查或代提交`);

    const open = store.assignmentsOf(taskId, authorSeat.id).filter((a) => a.state !== 'accepted' && a.state !== 'cancelled');
    let latestOpen: Assignment | undefined;
    if (typeof args.assignmentId === 'string' && args.assignmentId.trim()) {
      const picked = store.getAssignment(taskId, args.assignmentId.trim() as AssignmentId);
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

    if (latestOpen?.state === 'escalated') throw new KernelError('conflict', `交付 ${latestOpen.id} 已达 ${store.assignmentRoundLimit(taskId, latestOpen.id, this.ctx.maxReviewRounds)} 轮审查上限，须等待裁决后才能重新提审`);
    if (latestOpen?.state === 'in_review') throw new KernelError('conflict', `交付 ${latestOpen.id} 正在第 ${latestOpen.reviewRound} 轮审查中，请等待审查结论后再提交`);
    const savedLimit = latestOpen ? store.assignmentRoundLimit(taskId, latestOpen.id, this.ctx.maxReviewRounds) : this.ctx.maxReviewRounds;
    const roundLimit = latestOpen?.state === 'accepted' ? Math.max(savedLimit, latestOpen.reviewRound + 1) : savedLimit;
    if (latestOpen && latestOpen.reviewRound >= roundLimit) throw new KernelError('conflict', `交付 ${latestOpen.id} 已达最大审查轮次（${roundLimit}），不可继续提交`);
    const existing = latestOpen ?? null;
    if (!verification && existing && store.deliveryCheckEvents(taskId, existing.id, existing.reviewRound + 1).length > 0) {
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

    const checkerIds = existing?.checkerSeatIds.length ? existing.checkerSeatIds : store.checkersOf(taskId, authorSeat.id);
    const checkerSeats = [...new Set(checkerIds)].map((id) => store.getSeat(taskId, id)).filter((s): s is Seat => s !== null && s.lifecycle === 'active' && s.id !== authorSeat.id);
    if (existing?.checkerSeatIds.some((id) => !checkerSeats.some((c) => c.id === id))) throw new KernelError('conflict', '指定审查人已不在岗，请主控重新指派交付及审查人');
    if (typeof args.checker === 'string' && args.checker.trim()) {
      const explicit = this.ctx.resolveTargetSeat(taskId, args.checker);
      if (explicit.id === authorSeat.id) throw new KernelError('bad_request', '作者不能指定自己为审查人（必须交叉审查）');
      if (checkerSeats.length === 0) checkerSeats.push(explicit);
      else if (!checkerSeats.some((c) => c.id === explicit.id)) throw new KernelError('bad_request', '请使用交付已指定的审查人');
    }
    if (checkerSeats.length === 0) {
      const lead = store.getSeat(taskId, task.leadSeatId)!;
      if (lead.id === authorSeat.id) throw new KernelError('bad_request', '缺少独立审查人：作者不能自审');
      checkerSeats.push(lead);
    }

    if (!verification && authorSeat.access === 'write' && authorSeat.worktree) commitRes = await this.commitAndEmit(taskId, authorSeat, summary);

    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, authorSeat.id);
    const deliverySha = commitRes?.sha ?? authorSeat.worktree?.headSha ?? 'no-git-commit';
    let assignmentId!: AssignmentId, nextRound!: number, ev!: BoardEvent;

    store.tx(() => {
      if (existing) {
        const cur = store.getAssignment(taskId, existing.id);
        if (!cur || cur.state !== existing.state || cur.reviewRound !== existing.reviewRound || cur.deliverySha !== existing.deliverySha) {
          throw new KernelError('conflict', '交付状态已变化，请重新核对');
        }
        assignmentId = existing.id;
        nextRound = existing.reviewRound + 1;
        store.updateAssignment(taskId, assignmentId, { state: 'in_review', reviewRound: nextRound, deliverySha }, now);
        if (roundLimit > savedLimit) store.setAssignmentRoundLimit(taskId, assignmentId, roundLimit);
        store.setAssignmentCheckers(taskId, assignmentId, checkerSeats.map((c) => c.id));
      } else {
        assignmentId = newId('asg') as AssignmentId;
        nextRound = 1;
        store.insertAssignment({ id: assignmentId, taskId, seatId: authorSeat.id, brief: summary, state: 'in_review', reviewRound: 1, checkerSeatIds: checkerSeats.map((c) => c.id), deliverySha, createdAt: now, updatedAt: now });
      }
      const contractText = nextRound === 1 && task.contract ? `\n[任务完成标准] ${task.contract.doneCriteria.join('；')}` : '';
      const related = existing ? store.assignmentEventRefs(taskId, assignmentId, existing.reviewRound) : [];
      const inherited = existing ? store.eventsBySeqs(taskId, related).find((e) => e.kind === 'handoff')?.refs ?? [] : [];
      const refs = [...new Set([...related, ...inherited, ...(verification ? [verification.preparedSeq] : [])])];
      const checkText = verification ? `\n[作者报告的验证结果]\n${formatVerification(verification)}` : '';
      ev = store.appendEvent({
        taskId, kind: 'review_request', from: { kind: 'seat', seatId: authorSeat.id }, fromSnapshot: fromSnapshotOf(authorSeat),
        body: `提交第 ${nextRound} 轮审查（${formatCommitRef(deliverySha)}）：${summary}${contractText}${checkText}`, refs,
        payload: { assignmentId, round: nextRound, deliverySha, previousDeliverySha: existing?.deliverySha ?? null, diffStat: commitRes?.diffStat ?? '', ...(verification && prepared ? { verification, baseSha: prepared.baseSha, checkers: checkerSeats.map((c) => c.handle) } : {}) },
        createdAt: now,
      });
      if (verification) clearPendingCheckFailures(this.ctx, taskId, [authorSeat.id, task.leadSeatId], checkEvents, now);
      for (const c of checkerSeats) store.insertDelivery(taskId, ev.seq, c.id, 'handoff');
      store.updateTaskExt(taskId, { stallStage: 0 });
    });

    this.ctx.emit('board/appended', { event: store.getEvent(taskId, ev.seq)! });
    this.ctx.drainQueue();
    const experienceHint = nextRound >= 2 ? this.deps.experience.reflectionHintIfNeeded(task, authorSeat.handle, '已完成审查打回后的修复提审') : null;
    return { assignmentId, reviewRound: nextRound, deliverySha, checkers: checkerSeats.map((c) => c.handle), ...(verification ? { verificationSeq: ev.seq } : {}), ...(experienceHint ? { experienceHint } : {}) };
  }

  reconcileEscalations(taskId: TaskId, seatId?: SeatId): BoardSeq[] {
    const { store } = this.ctx;
    const task = store.getTask(taskId);
    if (!task || task.status === 'archived') return [];
    const pending = store.pendingGates(taskId, ['review_escalation']);
    if (!pending.length) return [];

    const now = this.ctx.now(), updatedSeqs: BoardSeq[] = [];
    store.tx(() => {
      for (const ev of pending) {
        const gp = ev.payload as (Record<string, unknown> & { assignmentId?: AssignmentId }) | null;
        const a = gp?.assignmentId ? store.getAssignment(taskId, gp.assignmentId) : null;
        if (seatId && a && a.seatId !== seatId) continue;
        const ofSeat = a ? store.assignmentsOf(taskId, a.seatId) : [];
        const idx = a ? ofSeat.findIndex((x) => x.id === a.id) : -1;
        const laterAccepted = idx >= 0 && ofSeat.slice(idx + 1).some((x) => x.state === 'accepted');
        const alreadyCleared = a !== null && a.state !== 'escalated' && (a.state !== 'accepted' || hasApprovalQuorum(a, store.verdicts(taskId, a.id, a.reviewRound)) || store.hasReviewWaiver(a));
        if (!(task.status === 'completed' || !a || a.state === 'cancelled' || alreadyCleared || laterAccepted)) continue;
        if (a?.state === 'escalated') store.updateAssignment(taskId, a.id, { state: 'cancelled' }, now);
        const resolved: ReviewEscalationResolution = {
          status: 'resolved', decision: 'superseded', decidedAt: now,
          resolution: task.status === 'completed' ? '任务已合入完成，历史升级决策卡已自动收口。' : '已有后续交付通过审查，该旧升级决策卡已自动收口。',
        };
        store.updateEventPayload(taskId, ev.seq, { ...gp, ...resolved });
        updatedSeqs.push(ev.seq);
      }
    });
    for (const seq of updatedSeqs) this.deps.gates.emitGateUpdated(taskId, seq);
    return updatedSeqs;
  }

  async reviewVerdict(taskId: TaskId, checkerSeat: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    const task = store.getTask(taskId)!;
    const reqVerdict = args.verdict;
    if (reqVerdict !== 'approve' && reqVerdict !== 'changes_requested') throw new KernelError('bad_request', 'verdict 必须为 approve 或 changes_requested');
    if (typeof args.assignmentId !== 'string' || !args.assignmentId.trim()) throw new KernelError('bad_request', '请按提审记录提供 assignmentId');
    const a = store.getAssignment(taskId, args.assignmentId as AssignmentId);
    if (!a) throw new KernelError('not_found', 'no matching in-review assignment found');
    if (a.state !== 'in_review') throw new KernelError('conflict', `交付 ${a.id} 当前状态为 ${a.state}（非 in_review），不可出具审查结论`);
    if (checkerSeat.id === a.seatId) throw new KernelError('bad_request', '作者本人无权对自己的交付出具审查结论（禁止自审自批）');
    if (!a.checkerSeatIds.includes(checkerSeat.id)) throw new KernelError('bad_request', `岗位 @${checkerSeat.handle} 不是交付 ${a.id} 的指定审查人，无权出具审查结论`);
    if (!Number.isSafeInteger(args.round) || typeof args.reviewedSha !== 'string' || !args.reviewedSha) throw new KernelError('bad_request', '请按提审记录提供 round 和 reviewedSha');
    const reviewedSha = a.deliverySha;
    if (!reviewedSha || args.round !== a.reviewRound || args.reviewedSha !== reviewedSha) throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
    const previous = store.verdicts(taskId, a.id, a.reviewRound);
    if (previous.some((v) => v.checkerSeatId === checkerSeat.id && v.reviewedSha === reviewedSha)) throw new KernelError('conflict', '你已对本轮提交出具审查结论');
    if (this.deps.isReviewCheckRunning(a.id, checkerSeat.id, a.reviewRound)) throw new KernelError('conflict', '本轮补测仍在运行，请等结果回来再提交审查结论');

    const author = store.getSeat(taskId, a.seatId)!;
    const sanitized = sanitizeReviewFindings(Array.isArray(args.blockers) ? (args.blockers as RawBlockerInput[]) : [], Array.isArray(args.suggestions) ? args.suggestions : []);
    const roundLimit = store.assignmentRoundLimit(taskId, a.id, this.ctx.maxReviewRounds);
    const transition = evaluateVerdictTransition(a.reviewRound, reqVerdict, sanitized.blockers, roundLimit);
    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, checkerSeat.id);

    const verdictRecord: ReviewVerdict = {
      assignmentId: a.id, taskId, checkerSeatId: checkerSeat.id, round: a.reviewRound, reviewedSha,
      verdict: transition.effectiveVerdict, blockers: sanitized.blockers, suggestions: sanitized.suggestions, createdAt: now,
    };
    const roundEvents = store.reviewRoundEvents(taskId, a.id, a.reviewRound);
    const checkRefs = roundEvents.filter((e) => {
      const p = e.payload as { deliverySha?: string; verification?: unknown } | null;
      return p?.deliverySha === reviewedSha && (e.kind === 'system' ? (e.payload as ReviewCheckResultPayload).checkerSeatId === checkerSeat.id : Boolean(p.verification));
    }).map((e) => e.seq);
    const verdicts = [...previous, verdictRecord].filter((v) => v.reviewedSha === reviewedSha && a.checkerSeatIds.includes(v.checkerSeatId));
    const blockers = collectReviewBlockers(verdicts);
    const suggestions = [...new Set(verdicts.flatMap((v) => v.suggestions))];
    const allReported = a.checkerSeatIds.every((id) => verdicts.some((v) => v.checkerSeatId === id));
    const stopReview = args.stopReview === true && verdictRecord.verdict === 'changes_requested';
    const nextState = allReported || stopReview
      ? evaluateVerdictTransition(a.reviewRound, blockers.length ? 'changes_requested' : 'approve', blockers, roundLimit).nextState
      : 'in_review';
    const verdictLabel = nextState === 'accepted' ? '全部通过' : verdictRecord.verdict === 'approve' ? '本审查人通过' : '本审查人要求修改';
    const toLead = nextState === 'escalated' && isLeadFullAccess(store, taskId);

    let verdictEv!: BoardEvent, escalationEv: BoardEvent | null = null, feedbackEv: BoardEvent | null = null;
    store.tx(() => {
      store.insertVerdict(newId('rv'), verdictRecord, { raw: sanitized.blockers.length + sanitized.demotedCount, autoDemoted: sanitized.demotedCount });
      store.updateAssignment(taskId, a.id, { state: nextState }, now);
      if (stopReview && !allReported) {
        const req = roundEvents.find((e) => e.kind === 'review_request');
        for (const id of a.checkerSeatIds) {
          if (req && store.deliveriesFor(taskId, id, ['pending']).some((d) => d.seq === req.seq)) store.setDeliveryState(taskId, id, [req.seq], 'failed', now);
        }
      }
      const lines = [
        `第 ${a.reviewRound} 轮审查结论：${verdictLabel}${nextState === 'in_review' ? '，等待其余审查人' : ''}（有效阻断 ${sanitized.blockers.length} 条${sanitized.demotedCount > 0 ? `，已自动降级 ${sanitized.demotedCount} 条缺项阻断为建议` : ''}）`,
        ...sanitized.blockers.map((b) => `- [BLOCKER] ${b.file}:${b.line} | ${b.why} | 复现: ${b.repro}`),
        ...sanitized.suggestions.map((s) => `- [建议] ${s}`),
      ];
      verdictEv = store.appendEvent({
        taskId, kind: 'review_verdict', from: { kind: 'seat', seatId: checkerSeat.id }, fromSnapshot: fromSnapshotOf(checkerSeat),
        body: lines.join('\n'), refs: checkRefs, payload: verdictRecord, createdAt: now,
      });
      if (nextState === 'accepted') store.insertDelivery(taskId, verdictEv.seq, task.leadSeatId, 'lead');
      else if (nextState === 'changes_requested') {
        if (verdicts.length > 1) {
          feedbackEv = store.appendEvent({
            taskId, kind: 'handoff', from: { kind: 'kernel' },
            body: [`第 ${a.reviewRound} 轮审查退回。请一次处理以下阻断项再重新提审。`, ...blockers.map((b) => `- [BLOCKER] ${b.file}:${b.line} | ${b.why} | 复现: ${b.repro}`), ...suggestions.map((s) => `- [建议] ${s}`)].join('\n'),
            refs: store.assignmentEventRefs(taskId, a.id, a.reviewRound),
            payload: { type: 'review_round_feedback', assignmentId: a.id, round: a.reviewRound, deliverySha: reviewedSha, blockers, suggestions }, createdAt: now,
          });
        }
        if (author.lifecycle === 'active') store.insertDelivery(taskId, feedbackEv?.seq ?? verdictEv.seq, author.id, 'handoff');
      } else if (nextState === 'escalated') {
        escalationEv = store.appendEvent({
          taskId, kind: 'gate', from: { kind: 'kernel' }, body: `审查已达第 ${a.reviewRound} 轮仍有 ${blockers.length} 条阻断项，已交给${toLead ? '主控' : '用户'}裁决。`,
          refs: store.assignmentEventRefs(taskId, a.id, a.reviewRound),
          payload: {
            type: 'review_escalation', status: 'pending', ...(toLead ? { decisionOwner: 'lead' } : {}), assignmentId: a.id, authorHandle: author.handle,
            checkerHandle: verdicts.filter((v) => v.verdict === 'changes_requested').map((v) => store.getSeat(taskId, v.checkerSeatId)?.handle ?? '已离岗审查人').join('、'),
            round: a.reviewRound, reviewedSha, blockers, suggestions,
          },
          createdAt: now,
        });
        store.insertDelivery(taskId, escalationEv.seq, task.leadSeatId, 'lead');
      }
      store.updateTaskExt(taskId, { stallStage: 0 });
    });

    this.ctx.emit('board/appended', { event: store.getEvent(taskId, verdictEv.seq)! });
    if (feedbackEv) this.ctx.emit('board/appended', { event: store.getEvent(taskId, (feedbackEv as BoardEvent).seq)! });
    if (nextState === 'accepted') this.reconcileEscalations(taskId, a.seatId);
    if (escalationEv) {
      this.ctx.emit('board/appended', { event: store.getEvent(taskId, (escalationEv as BoardEvent).seq)! });
      if (!toLead) this.ctx.emit('kernel/notice', { level: 'warn', message: `@${author.handle} 的交付经 ${a.reviewRound} 轮审查仍有阻断项，已生成用户决策卡。`, taskId });
    }
    this.ctx.drainQueue();
    const experienceHint = nextState === 'accepted' && a.reviewRound >= 2 && !this.deps.experience.hasTaskSeatRecorded(task.id, author.handle)
      ? this.deps.experience.reflectionHintIfNeeded(task, checkerSeat.handle, '本次多轮审查已全部通过')
      : null;
    return {
      assignmentId: a.id, round: a.reviewRound, effectiveVerdict: transition.effectiveVerdict, state: nextState,
      validBlockers: sanitized.blockers.length, demotedBlockers: sanitized.demotedCount, escalated: nextState === 'escalated',
      ...(experienceHint ? { experienceHint } : {}),
    };
  }

  async decideEscalation(params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision }, leadRationale?: string) {
    const { store } = this.ctx;
    const { taskId, gateSeq, decision } = params;
    if (decision !== 'reopen' && decision !== 'waive') throw new KernelError('bad_request', `invalid decision: ${String(decision)}`);
    const task = store.getTask(taskId);
    if (!task) throw new KernelError('not_found', `task ${taskId} not found`);
    const gate = store.getEvent(taskId, gateSeq);
    const gp = gate?.payload as (Record<string, unknown> & { type?: string; status?: string; assignmentId?: AssignmentId }) | null;
    if (!gate || gate.kind !== 'gate' || gp?.type !== 'review_escalation' || !gp.assignmentId) throw new KernelError('not_found', `review escalation gate #${gateSeq} not found`);
    const a = store.getAssignment(taskId, gp.assignmentId);
    if (!a) throw new KernelError('not_found', `assignment ${gp.assignmentId} not found`);

    if (gp.status !== 'pending') {
      const prev = gp as Partial<ReviewEscalationResolution>;
      if (prev.status === 'resolved' && prev.decision === decision && typeof prev.receiptSeq === 'number') {
        return { gateSeq, decision, assignment: a, receiptSeq: prev.receiptSeq };
      }
      throw new KernelError('conflict', `决策卡 #${gateSeq} 已裁决（${String(prev.decision ?? gp.status)}），不可更改`);
    }
    const alreadyAccepted = a.state === 'accepted';
    if (a.state !== 'escalated' && !(decision === 'waive' && alreadyAccepted)) {
      throw new KernelError('conflict', `交付 ${a.id} 当前状态为 ${a.state}，无法执行「${decision === 'reopen' ? '退回继续修复' : '豁免并接受'}」`);
    }
    if (gp.round !== a.reviewRound || gp.reviewedSha !== a.deliverySha) throw new KernelError('conflict', '此裁决卡对应的审查轮次或提交已变化');
    const author = store.getSeat(taskId, a.seatId)!;
    if (decision === 'reopen' && author.lifecycle !== 'active') throw new KernelError('conflict', `作者 @${author.handle} 已不在岗（${author.lifecycle}），无法退回修复；可选择「豁免并接受」，或重新招聘后另行指派`);

    const now = this.ctx.now(), newLimit = a.reviewRound + this.ctx.maxReviewRounds;
    const ruling = leadRationale ? '主控裁决' : '用户裁决';
    const resolution = (decision === 'reopen'
      ? `${ruling}：退回 @${author.handle} 继续修复（阻断项见 #${gateSeq}），修复后请重新提交审查（审查轮次上限放宽至 ${newLimit} 轮）。`
      : `${ruling}：豁免剩余阻断项，接受 @${author.handle} 的交付；请主控验收合入。`) +
      (leadRationale ? ` 理由：${leadRationale}` : '');
    let receipt!: BoardEvent;
    store.tx(() => {
      if (decision === 'reopen') { store.updateAssignment(taskId, a.id, { state: 'changes_requested' }, now); store.setAssignmentRoundLimit(taskId, a.id, newLimit); }
      else if (!alreadyAccepted) store.updateAssignment(taskId, a.id, { state: 'accepted' }, now);
      const payload: ReviewEscalationDecisionPayload = { type: 'review_escalation_decision', gateSeq, assignmentId: a.id, decision, resolution };
      receipt = store.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: resolution, refs: [gateSeq], payload, createdAt: now });
      store.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
      if (decision === 'reopen' && author.id !== task.leadSeatId && author.lifecycle === 'active') store.insertDelivery(taskId, receipt.seq, author.id, 'handoff');
      store.updateEventPayload(taskId, gateSeq, { ...gp, status: 'resolved', decision, resolution, receiptSeq: receipt.seq, decidedAt: now } satisfies Record<string, unknown>);
      store.updateTaskExt(taskId, { stallStage: 0 });
      store.touchTask(taskId, now);
    });
    this.deps.gates.emitGateUpdated(taskId, gateSeq);
    this.ctx.emit('board/appended', { event: store.getEvent(taskId, receipt.seq)! });
    this.ctx.drainQueue();
    return { gateSeq, decision, assignment: store.getAssignment(taskId, a.id)!, receiptSeq: receipt.seq };
  }

  arbitrateReview(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>) {
    const { store } = this.ctx;
    if (!store.getTask(taskId)) throw new KernelError('not_found', `task ${taskId} not found`);
    const assignmentId = typeof args.assignmentId === 'string' ? (args.assignmentId.trim() as AssignmentId) : ('' as AssignmentId);
    const round = typeof args.round === 'number' ? args.round : NaN;
    const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
    const demoteAll = args.demoteAll === true;
    const rawIndices = Array.isArray(args.demoteIndices) ? args.demoteIndices : [];
    if (!assignmentId || !Number.isSafeInteger(round) || round < 1) throw new KernelError('bad_request', '请提供有效的 assignmentId 和 round');
    if (rationale.length < 6) throw new KernelError('bad_request', '主控仲裁降级必须提供至少 6 字的明确理由（rationale）');
    if (!demoteAll && !rawIndices.length) throw new KernelError('bad_request', '请指定 demoteIndices 或传入 demoteAll: true');

    const a = store.getAssignment(taskId, assignmentId);
    if (!a) throw new KernelError('not_found', `assignment ${assignmentId} not found`);
    if (a.seatId === leadSeat.id) throw new KernelError('conflict', '主控不可仲裁自己的交付');
    if (a.reviewRound !== round || !a.deliverySha) throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
    if (a.state !== 'changes_requested' && a.state !== 'escalated' && a.state !== 'in_review') throw new KernelError('conflict', `交付当前状态为 ${a.state}，无法进行阻断仲裁`);

    const reviewedSha = a.deliverySha;
    const verdicts = store.verdicts(taskId, a.id, round).filter((v) => v.reviewedSha === reviewedSha && a.checkerSeatIds.includes(v.checkerSeatId));
    const currentBlockers = collectReviewBlockers(verdicts);
    if (!currentBlockers.length) throw new KernelError('conflict', '本轮当前没有可降级的阻断项');

    const bKey = (b: ReviewVerdict['blockers'][number]) => JSON.stringify([b.file, b.line, b.repro, b.why]);
    const demotedList: ReviewVerdict['blockers'] = [];
    if (demoteAll) demotedList.push(...currentBlockers);
    else {
      const seen = new Set<number>();
      for (const idx of rawIndices) {
        if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= currentBlockers.length) {
          throw new KernelError('bad_request', `无效的阻断项索引 ${String(idx)}（有效范围 0..${currentBlockers.length - 1}）`);
        }
        if (!seen.has(idx)) { seen.add(idx); demotedList.push(currentBlockers[idx]!); }
      }
    }
    const demoteKeys = new Set(demotedList.map(bKey));
    const now = this.ctx.now();
    this.deps.turns.flushSegment(taskId, leadSeat.id);

    const affected = new Set<SeatId>();
    const updatedVerdicts = verdicts.map((v) => {
      const kept = v.blockers.filter((b) => !demoteKeys.has(bKey(b)));
      const dropped = v.blockers.filter((b) => demoteKeys.has(bKey(b)));
      if (!dropped.length) return v;
      affected.add(v.checkerSeatId);
      return { ...v, verdict: (kept.length ? 'changes_requested' : 'approve') as 'approve' | 'changes_requested', blockers: kept, suggestions: [...v.suggestions, ...dropped.map((b) => `[主控仲裁降级] ${b.file}:${b.line} | ${b.why}（仲裁理由：${rationale}）`)] };
    });

    const remaining = collectReviewBlockers(updatedVerdicts);
    const allReported = a.checkerSeatIds.every((id) => updatedVerdicts.some((v) => v.checkerSeatId === id));
    const nextState: Assignment['state'] = allReported && !remaining.length ? 'accepted' : !allReported ? 'in_review' : a.state === 'escalated' ? 'escalated' : 'changes_requested';
    const author = store.getSeat(taskId, a.seatId);
    const body = [
      `主控仲裁（第 ${round} 轮）：已将 ${demotedList.length} 条阻断项降级为建议，剩余有效阻断 ${remaining.length} 条；当前交付状态：${nextState === 'accepted' ? '已通过（可验收合入）' : nextState === 'in_review' ? '等待其余审查人' : '仍需处理剩余阻断'}。`,
      `仲裁理由：${rationale}`,
      ...demotedList.map((b) => `- [已降级为建议] ${b.file}:${b.line} | ${b.why}`),
      ...remaining.map((b) => `- [保留阻断] ${b.file}:${b.line} | ${b.why}`),
    ].join('\n');

    let ev!: BoardEvent;
    store.tx(() => {
      for (const v of updatedVerdicts) if (affected.has(v.checkerSeatId)) store.updateVerdictFindings(taskId, a.id, v.checkerSeatId, round, reviewedSha, v.verdict, v.blockers, v.suggestions);
      store.updateAssignment(taskId, a.id, { state: nextState }, now);
      ev = store.appendEvent({
        taskId, kind: 'system', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat), body,
        refs: store.assignmentEventRefs(taskId, a.id, round),
        payload: { type: 'review_arbitration', assignmentId: a.id, round, reviewedSha, demotedCount: demotedList.length, remainingBlockers: remaining.length, nextState, rationale },
        createdAt: now,
      });
      if (author?.lifecycle === 'active' && nextState === 'changes_requested') store.insertDelivery(taskId, ev.seq, author.id, 'handoff');
      store.updateTaskExt(taskId, { stallStage: 0 });
      store.touchTask(taskId, now);
    });
    this.ctx.emit('board/appended', { event: store.getEvent(taskId, ev.seq)! });
    if (nextState === 'accepted') this.reconcileEscalations(taskId, a.seatId);
    this.ctx.drainQueue();
    return { assignmentId: a.id, round, demotedCount: demotedList.length, remainingBlockers: remaining.length, state: nextState, seq: ev.seq };
  }

  dispute(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): { seq: BoardSeq } {
    const { store } = this.ctx;
    const task = store.getTask(taskId)!;
    const item = String(args.item ?? '').trim(), reason = String(args.reason ?? '').trim();
    if (!item || !reason) throw new KernelError('bad_request', 'item and reason are required');
    this.deps.turns.flushSegment(taskId, fromSeat.id);
    const ev = store.tx(() => {
      const e = store.appendEvent({
        taskId, kind: 'gate', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat),
        body: `争议上报（${item}）：${reason}`, payload: { type: 'dispute', item, reason, assignmentId: args.assignmentId ?? null }, createdAt: this.ctx.now(),
      });
      store.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
      return store.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    this.ctx.drainQueue();
    return { seq: ev.seq };
  }

  async reportDone(taskId: TaskId, fromSeat: Seat, args: Record<string, unknown>): Promise<{ seq: BoardSeq; committedSha: string | null }> {
    const { store } = this.ctx;
    const summary = String(args.summary ?? '').trim();
    if (!summary) throw new KernelError('bad_request', 'summary is required');
    if (this.ctx.isSeatInOpenBrainstorm(taskId, fromSeat.id)) return this.deps.brainstorm.submitFromReport(taskId, fromSeat, summary);

    let committedSha: string | null = null;
    const origin = fromSeat.role === 'lead' ? forkOrigin(store, taskId) : null;
    const ownsIntegration = origin !== null && origin.isolatedWorktree !== false;
    if (fromSeat.access === 'write' && (fromSeat.worktree || ownsIntegration)) {
      const frozen = store.seatExt(taskId, fromSeat.id).frozenReason;
      if (frozen) throw new KernelError('conflict', `工作树写锁已冻结（${frozen}），禁止代提交或汇报完成`);
      committedSha = (await this.commitAndEmit(taskId, fromSeat, summary, ownsIntegration ? null : fromSeat.id))?.sha ?? null;
    }

    const task = store.getTask(taskId)!;
    this.deps.turns.flushSegment(taskId, fromSeat.id);
    let closingEv: BoardEvent | null = null;
    const ev = store.tx(() => {
      const e = store.appendEvent({
        taskId, kind: 'agent_message', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat),
        body: `[完成汇报] ${summary}${committedSha ? ` (sha: ${committedSha.slice(0, 10)})` : ''}`,
        payload: { type: 'report_done', summary, committedSha }, createdAt: this.ctx.now(),
      });
      if (fromSeat.id !== task.leadSeatId) store.insertDelivery(taskId, e.seq, task.leadSeatId, 'handoff');
      // Read-only work has no merge step: once all of it is reported, ride the closing reminder on the same batch.
      if (fromSeat.id !== task.leadSeatId && fromSeat.access === 'read') closingEv = this.deps.talent?.appendNoMergeClosingHint(taskId, 'readonly_done') ?? null;
      return store.getEvent(taskId, e.seq)!;
    });
    this.ctx.emit('board/appended', { event: ev });
    if (closingEv) this.ctx.emit('board/appended', { event: closingEv });
    this.ctx.drainQueue();
    return { seq: ev.seq, committedSha };
  }

  async acceptAndMerge(taskId: TaskId, leadSeat: Seat, args: Record<string, unknown>): Promise<{ status: string; integrationHead?: string; integrationWorktree?: string; conflictFiles?: string[]; experienceHint?: string; closingChecklist?: string }> {
    const { store } = this.ctx;
    let targetSeat: Seat | null = null, assignment: Assignment | null = null;
    if (typeof args.assignmentId === 'string' && args.assignmentId) {
      assignment = store.getAssignment(taskId, args.assignmentId as AssignmentId);
      if (assignment) targetSeat = store.getSeat(taskId, assignment.seatId);
    } else if (typeof args.seatHandle === 'string' && args.seatHandle) {
      targetSeat = this.ctx.resolveTargetSeat(taskId, args.seatHandle);
      assignment = store.assignmentsOf(taskId, targetSeat.id).reverse()[0] ?? null;
    }
    if (!targetSeat) throw new KernelError('not_found', 'target seat or assignment not found');
    const frozen = store.seatExt(taskId, targetSeat.id).frozenReason;
    if (frozen) throw new KernelError('conflict', `岗位 @${targetSeat.handle} 的工作树写锁已冻结（${frozen}），禁止验收或合入`);
    if (!assignment?.deliverySha || !this.hasReviewClearance(assignment)) throw new KernelError('conflict', '交付须由本轮指定审查人全部通过，或经裁决明确豁免，才能合入');

    const reviewedSha = assignment.deliverySha;
    if (reviewedSha === 'no-git-commit') return { status: 'accepted_no_worktree' };
    if (!store.worktree(taskId, targetSeat.id)) throw new KernelError('conflict', '交付的工作树不可用，无法合入已审查的提交');

    const accepted = assignment;
    const res = await this.ctx.worktrees.integrateSeatBranch(taskId, targetSeat.id, {
      sha: reviewedSha,
      validate: () => {
        const cur = store.getAssignment(taskId, accepted.id);
        if (!cur || cur.reviewRound !== accepted.reviewRound || cur.deliverySha !== reviewedSha || !this.hasReviewClearance(cur)) {
          throw new KernelError('conflict', '交付的审查状态已变化，请重新核对');
        }
      },
    });
    for (const sid of [targetSeat.id, null]) { const wt = store.worktree(taskId, sid); if (wt) this.ctx.emit('worktree/updated', { worktree: wt }); }

    if (res.status === 'conflict') {
      const ev = store.tx(() => {
        const cur = store.getAssignment(taskId, accepted.id);
        if (cur?.state === 'accepted' && cur.reviewRound === accepted.reviewRound && cur.deliverySha === reviewedSha) {
          store.updateAssignment(taskId, accepted.id, { state: 'changes_requested' }, this.ctx.now());
          store.setAssignmentRoundLimit(taskId, accepted.id, Math.max(store.assignmentRoundLimit(taskId, accepted.id, this.ctx.maxReviewRounds), accepted.reviewRound + 1));
        }
        const e = store.appendEvent({
          taskId, kind: 'system', from: { kind: 'kernel' },
          body: `@${targetSeat!.handle} 的已审查提交合入集成分支时发生冲突（${res.conflictFiles.join(', ')}）。请处理冲突后重新提审。`,
          payload: { type: 'integration_conflict', seatId: targetSeat!.id, assignmentId: accepted.id, conflictFiles: res.conflictFiles }, createdAt: this.ctx.now(),
        });
        if (targetSeat!.lifecycle === 'active') store.insertDelivery(taskId, e.seq, targetSeat!.id, 'handoff');
        store.insertDelivery(taskId, e.seq, leadSeat.id, 'lead');
        return store.getEvent(taskId, e.seq)!;
      });
      this.ctx.emit('board/appended', { event: ev });
      this.ctx.drainQueue();
    }
    const integrationWorktree = store.worktree(taskId, null)?.path;
    const baseResult = { ...res, ...(integrationWorktree ? { integrationWorktree } : {}) };
    if (res.status === 'merged' || res.status === 'up_to_date') {
      const task = store.getTask(taskId);
      if (!task) return baseResult;
      const wantsExperience = this.deps.experience.hasClosingExperiences(task);
      const wantsModel = this.deps.talent?.hasPendingModelEvaluation(task) ?? false;
      if (!wantsExperience && !wantsModel) return baseResult;
      if (await this.hasOtherPendingAssignments(taskId, accepted.id, res.integrationHead)) return baseResult;
      // `experienceHint` keeps its historical meaning; `closingChecklist` is the unified closing prompt (experience first, then models).
      const experienceHint = wantsExperience ? this.deps.experience.buildClosingGardenerHint(task) : null;
      const closingChecklist = this.deps.talent?.closingChecklist(task, experienceHint) ?? null;
      return { ...baseResult, ...(experienceHint ? { experienceHint } : {}), ...(closingChecklist ? { closingChecklist } : {}) };
    }
    return baseResult;
  }

  private async hasOtherPendingAssignments(taskId: TaskId, currentAssignmentId: AssignmentId, integrationHead?: string): Promise<boolean> {
    const { store } = this.ctx;
    const integration = store.worktree(taskId, null);
    const targetHead = integrationHead || integration?.headSha || null;
    const checkedMerged = new Map<AssignmentId, string>();
    for (;;) {
      const pendingGit: Array<{ id: AssignmentId; sha: string }> = [];
      for (const other of store.assignmentsOf(taskId)) {
        if (other.id === currentAssignmentId || other.state === 'cancelled') continue;
        const owner = store.getSeat(taskId, other.seatId);
        if (owner && owner.lifecycle !== 'active') continue;
        if (other.state !== 'accepted') return true;
        if (!other.deliverySha || other.deliverySha === 'no-git-commit') continue;
        if (checkedMerged.get(other.id) === other.deliverySha) continue;
        if (!integration || !targetHead) {
          const wt = store.worktree(taskId, other.seatId);
          if (wt && wt.state !== 'merged') return true;
          checkedMerged.set(other.id, other.deliverySha);
          continue;
        }
        pendingGit.push({ id: other.id, sha: other.deliverySha });
      }
      if (pendingGit.length === 0 || !integration || !targetHead) return false;
      for (const item of pendingGit) {
        const merged = (await gitExec(integration.path, ['merge-base', '--is-ancestor', item.sha, targetHead])).code === 0;
        if (!merged) return true;
        checkedMerged.set(item.id, item.sha);
      }
    }
  }

  async mergePreview(taskId: TaskId): Promise<MergePreviewResult> {
    return this.deps.integrationChecks.preview(taskId, await this.ctx.worktrees.mergePreview(taskId));
  }

  async mergeApply(taskId: TaskId, expectedTargetHead: string, expectedCandidateSha: string): Promise<MergeApplyResult> {
    const { store } = this.ctx;
    if (!expectedTargetHead || !expectedCandidateSha) throw new KernelError('bad_request', '请使用包含目标与候选 SHA 的最新合入预览');
    const res = await this.ctx.worktrees.mergeApply(taskId, expectedTargetHead, expectedCandidateSha, (t, th, cs) => this.deps.integrationChecks.requirePassed(t, th, cs));
    const integration = store.worktree(taskId, null);
    if (integration) this.ctx.emit('worktree/updated', { worktree: integration });
    if (res.status === 'merged') {
      if (res.receipt) this.ctx.emit('board/appended', { event: res.receipt });
      store.updateTask(taskId, { status: 'completed' }, this.ctx.now());
      this.deps.gates.reconcileStale(taskId, (id) => this.reconcileEscalations(id));
      const cleanup = await this.deps.wtFlow.cleanupTask(taskId, (seat) => this.deps.dropSeatSession(seat));
      this.ctx.emit('task/updated', { task: store.getTask(taskId)! });
      return { status: res.status, mergedSha: res.mergedSha, cleanup };
    }
    if (res.status === 'stale') this.ctx.emit('kernel/notice', { level: 'warn', message: '目标分支或候选提交在预览后已变化，请刷新预览后再次确认合入。', taskId });
    else if (res.status === 'conflict') this.ctx.emit('kernel/notice', { level: 'error', message: `合入存在冲突${res.conflictFiles?.length ? `（${res.conflictFiles.join(', ')}）` : ''}，已保持主工作区未修改。`, taskId });
    return { status: res.status, mergedSha: res.mergedSha };
  }
}
