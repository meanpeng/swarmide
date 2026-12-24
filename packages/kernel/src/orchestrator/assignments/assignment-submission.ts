import {
  formatCommitRef,
  type Assignment,
  type AssignmentId,
  type DeliveryPreflightResult,
  type ReviewRequestPayload,
  type Seat,
  type SeatId,
  type TaskId,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { ExperienceService } from '../../experience/service';
import type { McpArgs } from '../../mcp/schemas';
import { newId } from '../../util/ids';
import { fromSnapshotOf, type OrchestratorContext } from '../context';
import type { BackgroundChecks } from '../checks/background-checks';
import {
  assertPreflightCurrent,
  checkDelivery,
  PREFLIGHT_RUNNING_NOTE,
  returnPreflight,
  type PreflightSubmission,
} from '../checks/delivery-preflight';
import type { TurnStream } from '../turns/turn-stream';
import { assertSeatNotFrozen, commitSeatWorkAndEmit, requireAssignmentTitle } from './assignment-guards';
import type { DeliveryReader } from './deliveries';

/**
 * submit_for_review: commits the candidate, runs the task's delivery checks (inline when there are none, otherwise in
 * the background), then opens the next review round for the assigned checkers.
 */

export interface SubmissionDeps {
  readonly turns: TurnStream;
  readonly deliveries: DeliveryReader;
  readonly checks: BackgroundChecks;
  readonly experience: ExperienceService;
  /** Serializes with this seat's other submissions and kernel commits. */
  runSeatExclusive<T>(taskId: TaskId, seatId: SeatId, fn: () => Promise<T>): Promise<T>;
}

/** Everything a submission needs after its candidate commit exists. */
interface Submission extends PreflightSubmission {
  summary: string;
  assignment: Assignment;
  replaces: Assignment | null;
  commitRes: { sha: string; diffStat: string } | null;
}

export interface CheckedDelivery {
  assignmentId: AssignmentId;
  reviewRound: number;
  deliverySha: string;
  checkers: string[];
  status?: 'checking';
  note?: string;
  preflight?: DeliveryPreflightResult[];
}

export async function submitDelivery(
  ctx: OrchestratorContext,
  deps: SubmissionDeps,
  taskId: TaskId,
  caller: Seat,
  args: McpArgs<'submit_for_review'>,
): Promise<CheckedDelivery> {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId);
  const authorSeat = store.tasks.getSeat(taskId, caller.id);
  if (!task || task.status === 'archived' || task.status === 'completed' || authorSeat?.lifecycle !== 'active') {
    throw new KernelError('conflict', '任务或作者已不在岗，无法提审');
  }
  assertSeatNotFrozen(ctx, taskId, authorSeat.id, (reason) => `工作树写锁已冻结（${reason}），禁止提审`);
  if (deps.checks.hasPreflight(taskId, authorSeat.id)) throw new KernelError('conflict', '上一次提审的检查还在运行');
  const id = args.assignmentId || null;
  const open = store.workflow.assignmentsOf(taskId, authorSeat.id).filter((a) => a.state !== 'accepted' && a.state !== 'cancelled');
  if (!id && open.length > 1) throw new KernelError('conflict', '有多个未结交付，请指定 assignmentId');
  const selected = id ? store.workflow.getAssignment(taskId, id) : open[0];
  if (id && selected?.seatId !== authorSeat.id) throw new KernelError('not_found', '交付不存在或不属于当前成员');
  const replaces = selected?.state === 'accepted' && selected.reviewRound === 0 && selected.deliverySha === null ? selected : null;
  const existing = replaces ? null : (selected ?? null);
  const supersedes = existing?.state === 'in_review' ? existing : null;
  if (existing && !supersedes && existing.state !== 'working' && existing.state !== 'changes_requested') {
    throw new KernelError('conflict', `交付 ${existing.id} 当前为 ${existing.state}，不可提交审查`);
  }
  const assertReplaceable = () => {
    if (supersedes && store.workflow.verdicts(taskId, supersedes.id, supersedes.reviewRound).length)
      throw new KernelError('conflict', '本轮已有审查人给出结论，不能替换候选；请等本轮结束后再提审');
  };
  assertReplaceable();
  if (existing && existing.reviewRound >= store.workflow.assignmentRoundLimit(taskId, existing.id, ctx.maxReviewRounds)) {
    throw new KernelError('conflict', '交付已达到审查轮次上限');
  }

  const summary = args.summary?.trim() ?? '提交审查';
  const title = existing?.title ?? replaces?.title ?? requireAssignmentTitle(args.title, '无关联派工单时请提供交付标题（≤60 字）');
  const checkerIds = existing?.checkerSeatIds.length ? existing.checkerSeatIds : store.tasks.checkersOf(taskId, authorSeat.id);
  const checkerSeats = [...new Set(checkerIds)]
    .map((checkerId) => store.tasks.getSeat(taskId, checkerId))
    .filter((seat): seat is Seat => seat?.lifecycle === 'active' && seat.id !== authorSeat.id);
  if (existing?.checkerSeatIds.some((checkerId) => !checkerSeats.some((seat) => seat.id === checkerId))) {
    throw new KernelError('conflict', '指定审查人已不在岗，请主控重新指派');
  }
  if (args.checker?.trim()) {
    const checker = ctx.resolveTargetSeat(taskId, args.checker);
    if (checker.id === authorSeat.id) throw new KernelError('bad_request', '作者不能自审');
    if (!checkerSeats.length) checkerSeats.push(checker);
    else if (!checkerSeats.some((seat) => seat.id === checker.id)) throw new KernelError('bad_request', '请使用交付已指定的审查人');
  }
  if (!checkerSeats.length) {
    const lead = store.tasks.getSeat(taskId, task.leadSeatId);
    if (!lead || lead.id === authorSeat.id || lead.lifecycle !== 'active') throw new KernelError('bad_request', '缺少独立审查人');
    checkerSeats.push(lead);
  }

  const validateStart = () => {
    const currentTask = store.tasks.getTask(taskId);
    if (
      !currentTask ||
      currentTask.status === 'archived' ||
      currentTask.status === 'completed' ||
      store.tasks.getSeat(taskId, authorSeat.id)?.lifecycle !== 'active'
    ) {
      throw new KernelError('conflict', '任务或作者状态已变化，无法提审');
    }
    const current = selected && store.workflow.getAssignment(taskId, selected.id);
    if (
      selected &&
      (!current ||
        current.state !== selected.state ||
        current.reviewRound !== selected.reviewRound ||
        current.deliverySha !== selected.deliverySha)
    ) {
      throw new KernelError('conflict', '交付状态已变化，请重新核对');
    }
    assertReplaceable();
  };
  const commitRes =
    authorSeat.access === 'write' && authorSeat.worktree
      ? await commitSeatWorkAndEmit(ctx, taskId, authorSeat, summary, authorSeat.id, validateStart)
      : null;
  const deliverySha = commitRes?.sha ?? authorSeat.worktree?.headSha ?? 'no-git-commit';
  if (supersedes?.deliverySha === deliverySha) throw new KernelError('conflict', '候选没有新改动，本轮审查仍在进行，不用重复提审');
  deps.turns.flushSegment(taskId, authorSeat.id);
  const now = ctx.now();
  const assignment: Assignment = {
    id: existing?.id ?? (newId('asg') as AssignmentId),
    taskId,
    seatId: authorSeat.id,
    title,
    brief: existing?.brief ?? replaces?.brief ?? summary,
    state: 'verifying',
    reviewRound: existing?.reviewRound ?? 0,
    reopenCount: existing?.reopenCount ?? 0,
    checkerSeatIds: checkerSeats.map((seat) => seat.id),
    deliverySha,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const sub: Submission = { task, authorSeat, existing, assignment, deliverySha, checkerSeats, summary, replaces, commitRes };
  const start = store.tx(() => {
    validateStart();
    if (supersedes) dropUnreadRequest(ctx, supersedes, now);
    if (existing) {
      store.workflow.updateAssignment(taskId, assignment.id, { state: 'verifying', deliverySha }, now);
      store.workflow.setAssignmentCheckers(taskId, assignment.id, assignment.checkerSeatIds);
    } else store.workflow.insertAssignment(assignment);
    return store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      createdAt: now,
      body: `开始验证候选提交 ${formatCommitRef(deliverySha)}。`,
      payload: {
        type: 'delivery_verification_started',
        assignmentId: assignment.id,
        deliverySha,
        previousDeliverySha: existing?.deliverySha ?? null,
      },
    });
  });
  ctx.emit('board/appended', { event: start });
  if (!task.contract?.deliveryChecks?.length) {
    try {
      return await finishSubmission(ctx, deps, sub, [], true);
    } catch (error) {
      for (const event of returnPreflight(ctx, sub, [], 'stale')) ctx.emit('board/appended', { event });
      ctx.drainQueue();
      throw error;
    }
  }
  void deps.checks
    .run({ kind: 'preflight', taskId, seatId: authorSeat.id }, (signal, release) => runPreflight(ctx, deps, sub, signal, release))
    .catch((error: unknown) => {
      console.error('提审检查结果记录失败', error);
      if (!ctx.isClosed()) {
        recoverVerification(ctx, taskId, assignment.id);
        ctx.emit('kernel/notice', { taskId, level: 'error', message: '提审结果未能写盘，请重新提审。' });
      }
    });
  return {
    assignmentId: assignment.id,
    reviewRound: assignment.reviewRound,
    deliverySha,
    checkers: checkerSeats.map((seat) => seat.handle),
    status: 'checking',
    note: PREFLIGHT_RUNNING_NOTE,
  };
}

/** A reviewer who has not picked up the replaced round's request should only get the new one. */
function dropUnreadRequest(ctx: OrchestratorContext, { taskId, id, reviewRound, checkerSeatIds }: Assignment, now: number): void {
  const { board } = ctx.store;
  const request = board.reviewRoundEvents(taskId, id, reviewRound).find((e) => e.kind === 'review_request');
  if (!request) return;
  for (const seatId of checkerSeatIds) {
    if (board.deliveriesFor(taskId, seatId, ['pending']).some((d) => d.seq === request.seq))
      board.setDeliveryState(taskId, seatId, [request.seq], 'failed', now);
  }
}

async function runPreflight(
  ctx: OrchestratorContext,
  deps: SubmissionDeps,
  sub: Submission,
  signal: AbortSignal,
  release: () => void,
): Promise<void> {
  const { task, authorSeat } = sub;
  const results = await checkDelivery(ctx, task, authorSeat.id, sub.deliverySha, signal).catch(() =>
    (task.contract?.deliveryChecks ?? []).map((name): DeliveryPreflightResult => ({
      command: `npm run ${name}`,
      status: 'unavailable',
      exitCode: null,
      output: '内核未能执行检查。',
    })),
  );
  await deps.runSeatExclusive(task.id, authorSeat.id, async () => {
    if (signal.aborted || ctx.isClosed()) return;
    try {
      await assertPreflightCurrent(ctx, sub);
      if (!results.some((result) => result.status === 'failed')) {
        await finishSubmission(ctx, deps, sub, results, false);
        return;
      }
      for (const event of returnPreflight(ctx, sub, results, 'failed')) ctx.emit('board/appended', { event });
    } catch (error) {
      if (signal.aborted || ctx.isClosed()) return;
      const reason = error instanceof KernelError && error.code === 'conflict' ? 'stale' : 'failed';
      for (const event of returnPreflight(ctx, sub, results, reason)) ctx.emit('board/appended', { event });
    } finally {
      release();
      ctx.drainQueue();
    }
  });
}

async function finishSubmission(
  ctx: OrchestratorContext,
  deps: SubmissionDeps,
  sub: Submission,
  preflight: DeliveryPreflightResult[],
  inline: boolean,
): Promise<CheckedDelivery> {
  const { store } = ctx;
  const { task, authorSeat, assignment, deliverySha, summary, checkerSeats, commitRes, existing, replaces } = sub;
  const reviewContext = commitRes ? await deps.deliveries.candidateContext(assignment, deliverySha) : {};
  await assertPreflightCurrent(ctx, sub);
  const { id: taskId } = task;
  const now = ctx.now(),
    nextRound = assignment.reviewRound + 1;
  const ev = store.tx(() => {
    store.workflow.updateAssignment(taskId, assignment.id, { state: 'in_review', reviewRound: nextRound }, now);
    const prior = existing ?? replaces;
    const related = prior ? store.board.assignmentEventRefs(taskId, prior.id, prior.reviewRound) : [];
    const report = replaces && store.board.lastAssignmentReport(taskId, replaces.id);
    if (report) related.push(report);
    const inherited = store.board.eventsBySeqs(taskId, related).find((event) => event.kind === 'handoff')?.refs ?? [];
    const refs = [...new Set([...related, ...inherited])];
    const checkText = preflight.length
      ? `\n[内核交付检查] ${preflight.map(({ command, status }) => `${command} (${status})`).join('；')}`
      : '';
    const event = store.board.appendEvent({
      taskId,
      kind: 'review_request',
      from: { kind: 'seat', seatId: authorSeat.id },
      fromSnapshot: fromSnapshotOf(authorSeat),
      body: `提交第 ${nextRound} 轮审查（${formatCommitRef(deliverySha)}${existing?.state === 'in_review' ? `，取代第 ${existing.reviewRound} 轮` : ''}）：${summary}${checkText}`,
      refs,
      payload: {
        type: 'review_request',
        assignmentId: assignment.id,
        title: assignment.title,
        round: nextRound,
        deliverySha,
        previousDeliverySha: prior?.deliverySha ?? null,
        diffStat: reviewContext.diffStat ?? '',
        ...(reviewContext.baseSha ? { baseSha: reviewContext.baseSha } : {}),
        ...(reviewContext.changedPaths ? { changedPaths: reviewContext.changedPaths } : {}),
        ...(preflight.length ? { preflight } : {}),
        checkerHandles: checkerSeats.map((seat) => seat.handle),
      } satisfies Omit<ReviewRequestPayload, 'anchor' | 'links' | 'severity'>,
      createdAt: now,
    });
    for (const seat of checkerSeats) store.board.insertDelivery(taskId, event.seq, seat.id, 'handoff');
    return store.board.getEvent(taskId, event.seq)!;
  });
  ctx.emit('board/appended', { event: ev });
  if (inline) ctx.drainQueue();
  const experienceHint =
    inline && !authorSeat.ephemeral && nextRound >= 2
      ? deps.experience.reflectionHintIfNeeded(task, authorSeat.handle, '已完成审查打回后的修复提审')
      : null;
  return {
    assignmentId: assignment.id,
    reviewRound: nextRound,
    deliverySha,
    checkers: checkerSeats.map((seat) => seat.handle),
    ...(preflight.length ? { preflight } : {}),
    ...(experienceHint ? { experienceHint } : {}),
  };
}

/** Returns `verifying` assignments whose candidate check never finished (crash, write failure) to `working` with a receipt. */
export function recoverVerification(ctx: OrchestratorContext, taskId: TaskId, only?: AssignmentId): void {
  const { store } = ctx;
  const started = store.execution.kernelEventsOfType(taskId, 'delivery_verification_started');
  for (const assignment of store.workflow.assignmentsOf(taskId)) {
    if (assignment.state !== 'verifying' || (only && assignment.id !== only)) continue;
    const previous = started.findLast((event) => event.payload.assignmentId === assignment.id)?.payload.previousDeliverySha;
    const event = store.tx(() => {
      store.workflow.updateAssignment(
        taskId,
        assignment.id,
        {
          state: 'working',
          deliverySha: typeof previous === 'string' ? previous : null,
        },
        ctx.now(),
      );
      const receipt = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        createdAt: ctx.now(),
        body: `派工单 ${assignment.id} 的验证未能完成，请重新提审。`,
        payload: { type: 'delivery_verification_interrupted', assignmentId: assignment.id },
      });
      if (store.tasks.getSeat(taskId, assignment.seatId)?.lifecycle === 'active') {
        store.board.insertDelivery(taskId, receipt.seq, assignment.seatId, 'handoff');
      }
      return store.board.getEvent(taskId, receipt.seq)!;
    });
    ctx.emit('board/appended', { event });
  }
  ctx.drainQueue();
}
