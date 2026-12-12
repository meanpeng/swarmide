import type {
  ArbitrationDecision,
  Assignment,
  AssignmentId,
  BoardRecord,
  BoardSeq,
  SystemPayload,
  ReviewBlocker,
  Seat,
  SeatId,
  TaskId,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { McpArgs } from '../../mcp/schemas';
import { fromSnapshotOf, requireTask, type OrchestratorContext } from '../context';
import { blockerIdentityKey, blockerShortId, resolveArbitrationTargets } from '../blocker-targets';
import type { TurnStream } from '../turns/turn-stream';
import { collectReviewBlockers } from './review';

/**
 * Lead arbitration (docs/ORCHESTRATION_REBUILD.md §4). An assignment reaches `arbitrating` when the last allowed
 * review round still has blockers, or when its author disputes them. Only the lead decides there; after two lead
 * turns that end without a decision it moves to `needs_user` and becomes a user card.
 */
const MAX_REOPENS = 2;

export interface ArbitrationDeps {
  readonly turns: TurnStream;
  /** Opens a new assignment (the lead's `assign`); used by `reassign`. */
  assign(
    taskId: TaskId,
    leadSeat: Seat,
    args: McpArgs<'assign'>,
    beforeInsert: (assignment: Assignment) => void,
  ): Promise<{ assignmentId: AssignmentId }>;
  /** Brings a failed member back so a reassignment to the same seat can run. */
  reviveSeat(taskId: TaskId, seatId: SeatId): Promise<void>;
}

/** Whether the lead already demoted blockers of this exact round (positional indices from the original feedback shift). */
export function hasPriorDemotion(
  store: OrchestratorContext['store'],
  taskId: TaskId,
  assignmentId: AssignmentId,
  round: number,
  reviewedSha: string,
): boolean {
  return store.execution
    .kernelEventsOfType(taskId, 'arbitration_decision')
    .some(
      (e) =>
        e.payload.assignmentId === assignmentId &&
        e.payload.round === round &&
        e.payload.reviewedSha === reviewedSha &&
        e.payload.decision === 'demote',
    );
}

/** The blockers that stand for the assignment's current round (after any earlier demotion). */
function currentBlockers(ctx: OrchestratorContext, a: Assignment): { blockers: ReviewBlocker[]; suggestions: string[] } {
  const verdicts = a.deliverySha
    ? ctx.store.workflow
        .verdicts(a.taskId, a.id, a.reviewRound)
        .filter((v) => v.reviewedSha === a.deliverySha && a.checkerSeatIds.includes(v.checkerSeatId))
    : [];
  return { blockers: collectReviewBlockers(verdicts), suggestions: [...new Set(verdicts.flatMap((v) => v.suggestions))] };
}

/** Appends the "arbitration pending" fact for the lead. Call inside the transaction that moved the state. */
export function appendArbitrationPending(
  ctx: OrchestratorContext,
  a: Assignment,
  cause: Extract<SystemPayload, { type: 'arbitration_pending' }>['cause'],
  refs: BoardSeq[],
): BoardRecord {
  const { store } = ctx;
  const task = requireTask(store, a.taskId);
  const author = store.tasks.getSeat(a.taskId, a.seatId);
  const { blockers, suggestions } = currentBlockers(ctx, a);
  const reopensLeft = MAX_REOPENS - a.reopenCount;
  const reason = {
    dispute: '作者对审查阻断项提出异议',
    round_limit: `第 ${a.reviewRound} 轮仍有 ${blockers.length} 条阻断项，已达审查轮次上限`,
    check_failures: '提审检查失败已达上限，请查看关联的检查记录',
  }[cause];
  const body = [
    `派工单 ${a.id}（${a.title}，作者 @${author?.handle ?? '已离岗成员'}）进入主控仲裁：${reason}。`,
    ...blockers.map((b) => `- [BLOCKER id=${blockerShortId(b)}] ${b.file}:${b.line} | ${b.why} | 复现: ${b.repro}`),
    `请调用 arbitrate 作出决定（accept / ${cause === 'check_failures' ? '' : 'demote / '}${reopensLeft > 0 ? `reopen（剩 ${reopensLeft} 次）/ ` : ''}reassign / escalate），必须写明理由。本回合结束仍未处理会再提醒一次，第二次将转交用户。`,
  ].join('\n');
  const ev = store.board.appendEvent({
    taskId: a.taskId,
    kind: 'system',
    from: { kind: 'kernel' },
    body,
    refs,
    payload: {
      type: 'arbitration_pending',
      assignmentId: a.id,
      authorSeatId: a.seatId,
      round: a.reviewRound,
      reviewedSha: a.deliverySha,
      cause,
      blockers,
      suggestions,
    },
    createdAt: ctx.now(),
  });
  store.board.insertDelivery(a.taskId, ev.seq, task.leadSeatId, 'lead');
  return store.board.getEvent(a.taskId, ev.seq)!;
}

/** Moves the assignment to `needs_user` and opens the user's decision card. Call inside a transaction. */
function escalateToUser(ctx: OrchestratorContext, a: Assignment, why: string): BoardRecord {
  const { store } = ctx;
  const author = store.tasks.getSeat(a.taskId, a.seatId);
  const { blockers, suggestions } = currentBlockers(ctx, a);
  const checkers = a.checkerSeatIds.map((id) => store.tasks.getSeat(a.taskId, id)?.handle ?? '已离岗审查人').join('、');
  store.workflow.updateAssignment(a.taskId, a.id, { state: 'needs_user' }, ctx.now());
  const gate = store.gates.appendGate({
    taskId: a.taskId,
    from: { kind: 'kernel' },
    body: `派工单 ${a.id}（${a.title}）需要你决定：${why}`,
    refs: store.board.assignmentEventRefs(a.taskId, a.id, a.reviewRound),
    payload: {
      type: 'review_escalation',
      status: 'pending',
      assignmentId: a.id,
      authorHandle: author?.handle ?? '已离岗成员',
      checkerHandle: checkers,
      round: a.reviewRound,
      reviewedSha: a.deliverySha ?? '',
      blockers,
      suggestions,
    },
    createdAt: ctx.now(),
  });
  return store.gates.getGateEvent(a.taskId, gate.seq)!;
}

/**
 * Lead turn ended: every assignment that was already arbitrating when the turn started and is still arbitrating
 * counts one overdue turn. The first produces a reminder for the lead, the second hands the decision to the user.
 * Runs inside the turn-end transaction; returns the events to broadcast after commit.
 */
export function countArbitrationOverdue(ctx: OrchestratorContext, taskId: TaskId, turnStartedAt: number): BoardRecord[] {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId);
  if (!task || task.status !== 'active') return [];
  const out: BoardRecord[] = [];
  for (const a of store.workflow.assignmentsOf(taskId)) {
    if (a.state !== 'arbitrating' || a.updatedAt > turnStartedAt) continue;
    const nudge = store.workflow.bumpArbitrationNudges(taskId, a.id);
    if (nudge >= 2) {
      const gate = escalateToUser(ctx, a, '主控连续两个回合未作出仲裁，按规则转交你决定。');
      const fact = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        refs: [gate.seq],
        body: `主控连续两个回合未仲裁派工单 ${a.id}，已转交用户决定。`,
        payload: { type: 'arbitration_overdue', assignmentId: a.id, nudge, nextState: 'needs_user' },
        createdAt: ctx.now(),
      });
      store.board.insertDelivery(taskId, fact.seq, task.leadSeatId, 'lead');
      out.push(gate, store.board.getEvent(taskId, fact.seq)!);
    } else {
      const fact = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        refs: store.board.assignmentEventRefs(taskId, a.id, a.reviewRound),
        body: `[仲裁提醒] 派工单 ${a.id}（${a.title}）仍在等待你仲裁。请调用 arbitrate；下一个回合结束仍未处理将转交用户。`,
        payload: { type: 'arbitration_overdue', assignmentId: a.id, nudge, nextState: 'arbitrating' },
        createdAt: ctx.now(),
      });
      store.board.insertDelivery(taskId, fact.seq, task.leadSeatId, 'lead');
      out.push(store.board.getEvent(taskId, fact.seq)!);
    }
  }
  return out;
}

export async function arbitrate(
  ctx: OrchestratorContext,
  deps: ArbitrationDeps,
  taskId: TaskId,
  leadSeat: Seat,
  args: McpArgs<'arbitrate'>,
) {
  const { store } = ctx;
  requireTask(store, taskId);
  const { assignmentId, decision } = args;
  const rationale = args.rationale.trim();
  if (rationale.length < 4) throw new KernelError('bad_request', '仲裁必须写明理由（rationale，至少 4 个字）');
  const a = store.workflow.getAssignment(taskId, assignmentId);
  if (!a) throw new KernelError('not_found', `派工单 ${assignmentId} 不存在`);
  if (a.seatId === leadSeat.id) throw new KernelError('conflict', '主控不可仲裁自己的交付');
  if (a.state !== 'arbitrating') throw new KernelError('conflict', `派工单 ${a.id} 当前为 ${a.state}，只有 arbitrating 状态可以仲裁`);
  if (decision === 'reopen' && a.reopenCount >= MAX_REOPENS) {
    throw new KernelError(
      'conflict',
      `派工单 ${a.id} 已退回 ${a.reopenCount} 次，达到 reopen 上限；请选择 accept、demote、reassign 或 escalate`,
    );
  }
  const author = store.tasks.getSeat(taskId, a.seatId);
  if (decision === 'reopen' && author?.lifecycle !== 'active')
    throw new KernelError('conflict', `作者已不在岗，无法退回；请选择 reassign 或 escalate`);

  let target: Seat | null = null;
  if (decision === 'reassign') {
    const handle = args.seatHandle?.trim() ? args.seatHandle.trim().replace(/^@/, '') : (author?.handle ?? '');
    target = store.tasks.seatByHandle(taskId, handle);
    if (!target || target.lifecycle !== 'active' || target.role !== 'member')
      throw new KernelError('not_found', `没有在岗成员 @${handle} 可以改派`);
    if (target.access !== 'write' && author?.access === 'write')
      throw new KernelError('bad_request', `@${handle} 是只读成员，不能接手写交付`);
  }

  deps.turns.flushSegment(taskId, leadSeat.id);
  const now = ctx.now();
  const refs = store.board.assignmentEventRefs(taskId, a.id, a.reviewRound);
  let next: Assignment['state'] = a.state,
    demotedCount: number | undefined,
    remaining: number | undefined;
  const events: BoardRecord[] = [];
  const record = (extra: { newAssignmentId?: AssignmentId } = {}, waitingForReview = false) => {
    const body = [
      `主控仲裁派工单 ${a.id}（第 ${a.reviewRound} 轮）：${LABEL[decision]}${extra.newAssignmentId ? `，新派工单 ${extra.newAssignmentId}` : ''}。`,
      `理由：${rationale}`,
      ...(waitingForReview ? ['本轮提前结束，仍有指定审查人未提交结论。请显式接受交付、退回或上交仲裁。'] : []),
    ].join('\n');
    const ev = store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'seat', seatId: leadSeat.id },
      fromSnapshot: fromSnapshotOf(leadSeat),
      body,
      refs,
      payload: {
        type: 'arbitration_decision',
        assignmentId: a.id,
        round: a.reviewRound,
        reviewedSha: a.deliverySha,
        decision,
        rationale,
        nextState: next,
        reopenCount: decision === 'reopen' ? a.reopenCount + 1 : a.reopenCount,
        ...(demotedCount !== undefined ? { demotedCount, remainingBlockers: remaining } : {}),
        ...extra,
      },
      createdAt: now,
    });
    if (author?.lifecycle === 'active' && (next === 'changes_requested' || next === 'accepted' || next === 'cancelled'))
      store.board.insertDelivery(taskId, ev.seq, author.id, 'handoff');
    events.push(store.board.getEvent(taskId, ev.seq)!);
  };

  if (decision === 'demote') {
    const verdicts = a.deliverySha
      ? store.workflow
          .verdicts(taskId, a.id, a.reviewRound)
          .filter((v) => v.reviewedSha === a.deliverySha && a.checkerSeatIds.includes(v.checkerSeatId))
      : [];
    const blockers = collectReviewBlockers(verdicts);
    if (!blockers.length) throw new KernelError('conflict', '本轮没有可降级的阻断项');
    const disputeSeq = args.disputeSeq ?? null;
    const disputeEvent = disputeSeq !== null ? store.board.getEvent(taskId, disputeSeq) : null;
    if (disputeSeq !== null && !disputeEvent) throw new KernelError('not_found', `申诉记录 #${disputeSeq} 不存在`);
    const resolved = resolveArbitrationTargets({
      currentBlockers: blockers,
      demoteAll: args.demoteAll === true,
      rawIds: args.demoteIds ?? [],
      disputeEvent,
      assignmentId: a.id,
      round: a.reviewRound,
      hasPriorArbitration: a.deliverySha ? hasPriorDemotion(store, taskId, a.id, a.reviewRound, a.deliverySha) : false,
    });
    if ('error' in resolved) throw new KernelError(resolved.code, resolved.error);
    const keys = new Set(resolved.targets.map(blockerIdentityKey));
    const updated = verdicts.map((v) => {
      const dropped = v.blockers.filter((b) => keys.has(blockerIdentityKey(b)));
      if (!dropped.length) return null;
      const kept = v.blockers.filter((b) => !keys.has(blockerIdentityKey(b)));
      return {
        ...v,
        verdict: (kept.length ? 'changes_requested' : 'approve') as 'approve' | 'changes_requested',
        blockers: kept,
        suggestions: [...v.suggestions, ...dropped.map((b) => `[主控仲裁降级] ${b.file}:${b.line} | ${b.why}（理由：${rationale}）`)],
      };
    });
    const after = verdicts.map((v, i) => updated[i] ?? v);
    demotedCount = resolved.targets.length;
    remaining = collectReviewBlockers(after).length;
    const allReported = a.checkerSeatIds.every((id) => after.some((v) => v.checkerSeatId === id));
    next = remaining === 0 && allReported ? 'accepted' : 'arbitrating';
    store.tx(() => {
      for (const v of updated)
        if (v)
          store.workflow.updateVerdictFindings(
            taskId,
            a.id,
            v.checkerSeatId,
            a.reviewRound,
            v.reviewedSha,
            v.verdict,
            v.blockers,
            v.suggestions,
          );
      if (next !== a.state) store.workflow.updateAssignment(taskId, a.id, { state: next }, now);
      record({}, remaining === 0 && !allReported);
    });
  } else if (decision === 'reassign') {
    next = 'cancelled';
    if (target!.runtime === 'failed') await deps.reviveSeat(taskId, target!.id);
    const { blockers } = currentBlockers(ctx, a);
    const brief = [
      a.brief,
      '',
      `[改派说明] 原派工单 ${a.id} 经主控仲裁改派：${rationale}`,
      ...(blockers.length ? ['未解决的审查阻断项：', ...blockers.map((b) => `- ${b.file}:${b.line} | ${b.why} | 复现: ${b.repro}`)] : []),
    ].join('\n');
    const checkers = a.checkerSeatIds
      .map((id) => store.tasks.getSeat(taskId, id))
      .filter((s): s is Seat => !!s && s.lifecycle === 'active' && s.id !== target!.id)
      .map((s) => s.handle);
    const created = await deps.assign(taskId, leadSeat, { title: a.title, seatHandle: target!.handle, brief, checkers }, (replacement) => {
      const current = store.workflow.getAssignment(taskId, a.id);
      if (current?.state !== 'arbitrating' || current.reviewRound !== a.reviewRound || current.deliverySha !== a.deliverySha) {
        throw new KernelError('conflict', '派工单仲裁状态已变化，请重新核对');
      }
      store.workflow.updateAssignment(taskId, a.id, { state: 'cancelled' }, now);
      record({ newAssignmentId: replacement.id });
    });
    for (const ev of events) ctx.emit('board/appended', { event: ev });
    ctx.drainQueue();
    return { assignmentId: created.assignmentId, cancelledAssignmentId: a.id, state: 'working' as const };
  } else {
    let gate: BoardRecord | null = null;
    store.tx(() => {
      if (decision === 'accept') {
        next = 'accepted';
        store.workflow.updateAssignment(taskId, a.id, { state: next }, now);
      } else if (decision === 'reopen') {
        next = 'changes_requested';
        store.workflow.updateAssignment(taskId, a.id, { state: next }, now);
        store.workflow.recordReopen(taskId, a.id, a.reviewRound + 1, ctx.maxReviewRounds);
      } else {
        gate = escalateToUser(ctx, a, `主控上交：${rationale}`);
        next = 'needs_user';
      }
      record();
    });
    if (gate) events.push(gate);
  }
  for (const ev of events) ctx.emit('board/appended', { event: ev });
  ctx.drainQueue();
  return {
    assignmentId: a.id,
    decision,
    state: next,
    ...(demotedCount !== undefined ? { demotedCount, remainingBlockers: remaining } : {}),
  };
}

const LABEL: Record<ArbitrationDecision, string> = {
  accept: '豁免剩余阻断项并接受交付',
  demote: '将指定阻断项降为建议',
  reopen: '退回作者再修一轮（只增加 1 轮）',
  reassign: '取消本单并改派',
  escalate: '上交用户决定',
};
