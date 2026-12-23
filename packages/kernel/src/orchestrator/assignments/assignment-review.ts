import type {
  AssignmentId,
  BoardRecord,
  BoardSeq,
  ReviewEscalationDecision,
  ReviewEscalationDecisionPayload,
  ReviewEscalationResolution,
  ReviewVerdict,
  Seat,
  SeatId,
  TaskId,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { McpArgs } from '../../mcp/schemas';
import type { ExperienceService } from '../../experience/service';
import { newId } from '../../util/ids';
import { fromSnapshotOf, requireTask, type OrchestratorContext } from '../context';
import type { DecisionGates } from '../gates';
import { blockerShortId, selectDisputedBlockers } from '../blocker-targets';
import { collectReviewBlockers, evaluateVerdictTransition } from './review';
import { appendArbitrationPending, hasPriorDemotion } from './arbitration';
import type { TurnStream } from '../turns/turn-stream';

export interface AssignmentReviewDeps {
  readonly turns: TurnStream;
  readonly gates: DecisionGates;
  readonly experience: ExperienceService;
}

export function reconcileEscalations(ctx: OrchestratorContext, gates: DecisionGates, taskId: TaskId, seatId?: SeatId): BoardSeq[] {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId);
  if (!task || task.status === 'archived') return [];
  const pending = store.gates.pendingGates(taskId, ['review_escalation']);
  if (!pending.length) return [];

  const now = ctx.now(),
    updatedSeqs: BoardSeq[] = [];
  store.tx(() => {
    for (const ev of pending) {
      const gp = ev.payload as (Record<string, unknown> & { assignmentId?: AssignmentId }) | null;
      const a = gp?.assignmentId ? store.workflow.getAssignment(taskId, gp.assignmentId) : null;
      if (seatId && a && a.seatId !== seatId) continue;
      // A user card stands only while its assignment waits in needs_user for that same round.
      if (task.status !== 'completed' && a?.state === 'needs_user' && gp?.round === a.reviewRound) continue;
      const resolved: ReviewEscalationResolution = {
        status: 'resolved',
        decision: 'superseded',
        decidedAt: now,
        resolution:
          task.status === 'completed' ? '任务已合入完成，历史决策卡已自动收口。' : '对应派工单已不再等待你决定，该决策卡已自动收口。',
      };
      store.gates.updatePayload(taskId, ev.seq, 'pending', { ...gp, ...resolved });
      updatedSeqs.push(ev.seq);
    }
  });
  for (const seq of updatedSeqs) gates.emitGateUpdated(taskId, seq);
  return updatedSeqs;
}

export async function reviewVerdict(
  ctx: OrchestratorContext,
  deps: AssignmentReviewDeps,
  taskId: TaskId,
  checkerSeat: Seat,
  args: McpArgs<'review_verdict'>,
) {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId)!;
  const { verdict: reqVerdict, findings: sanitized } = args;
  if (!args.assignmentId) throw new KernelError('bad_request', '请按提审记录提供 assignmentId');
  const a = store.workflow.getAssignment(taskId, args.assignmentId);
  if (!a) throw new KernelError('not_found', 'no matching in-review assignment found');
  // A review-style task assigned to the reviewer itself is ordinary work: its conclusion goes through report_done.
  if (a.seatId === checkerSeat.id && a.state === 'working') {
    throw new KernelError(
      'conflict',
      a.checkerSeatIds.length === 0
        ? `${a.id} 是派给你本人的普通派工单，不是提审交付；请把审查结论写进 report_done（assignmentId=${a.id}）`
        : `${a.id} 是你本人的派工单，已绑定审查人；完成后请用 submit_for_review 提审，不能自己出具审查结论`,
    );
  }
  if (a.state !== 'in_review') {
    const next =
      a.state === 'working' || a.state === 'changes_requested' || a.state === 'verifying'
        ? '作者本轮还没提审成功，收到提审消息后再出具结论，现在不用重试'
        : a.state === 'arbitrating' || a.state === 'needs_user'
          ? '已转交裁决，不需要再出具结论'
          : '这张派工单已结束，不需要再出具结论';
    throw new KernelError('conflict', `交付 ${a.id} 当前状态为 ${a.state}（非 in_review），不可出具审查结论：${next}`);
  }
  if (checkerSeat.id === a.seatId) throw new KernelError('bad_request', '作者本人无权对自己的交付出具审查结论（禁止自审自批）');
  if (!a.checkerSeatIds.includes(checkerSeat.id))
    throw new KernelError('bad_request', `成员 @${checkerSeat.handle} 不是交付 ${a.id} 的指定审查人，无权出具审查结论`);
  if (!args.reviewedSha) throw new KernelError('bad_request', '请按提审记录提供 round 和 reviewedSha');
  const reviewedSha = a.deliverySha;
  if (!reviewedSha || args.round !== a.reviewRound || args.reviewedSha !== reviewedSha)
    throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
  const previous = store.workflow.verdicts(taskId, a.id, a.reviewRound);
  if (previous.some((v) => v.checkerSeatId === checkerSeat.id && v.reviewedSha === reviewedSha))
    throw new KernelError('conflict', '你已对本轮提交出具审查结论');

  const author = store.tasks.getSeat(taskId, a.seatId)!;
  const roundLimit = store.workflow.assignmentRoundLimit(taskId, a.id, ctx.maxReviewRounds);
  const transition = evaluateVerdictTransition(a.reviewRound, reqVerdict, sanitized.blockers, roundLimit);
  const now = ctx.now();
  deps.turns.flushSegment(taskId, checkerSeat.id);

  const verdictRecord: ReviewVerdict = {
    assignmentId: a.id,
    taskId,
    checkerSeatId: checkerSeat.id,
    round: a.reviewRound,
    reviewedSha,
    verdict: transition.effectiveVerdict,
    blockers: sanitized.blockers,
    suggestions: sanitized.suggestions,
    createdAt: now,
  };
  const roundEvents = store.board.reviewRoundEvents(taskId, a.id, a.reviewRound);
  const checkRefs = roundEvents
    .filter((e) => e.kind === 'review_request' && (e.payload as { deliverySha?: string } | null)?.deliverySha === reviewedSha)
    .map((e) => e.seq);
  const verdicts = [...previous, verdictRecord].filter((v) => v.reviewedSha === reviewedSha && a.checkerSeatIds.includes(v.checkerSeatId));
  const blockers = collectReviewBlockers(verdicts);
  const suggestions = [...new Set(verdicts.flatMap((v) => v.suggestions))];
  const allReported = a.checkerSeatIds.every((id) => verdicts.some((v) => v.checkerSeatId === id));
  const stopReview = args.stopReview === true && verdictRecord.verdict === 'changes_requested';
  const nextState =
    allReported || stopReview
      ? evaluateVerdictTransition(a.reviewRound, blockers.length ? 'changes_requested' : 'approve', blockers, roundLimit).nextState
      : 'in_review';
  const verdictLabel = nextState === 'accepted' ? '全部通过' : verdictRecord.verdict === 'approve' ? '本审查人通过' : '本审查人要求修改';

  let verdictEv!: BoardRecord,
    escalationEv: BoardRecord | null = null,
    feedbackEv: BoardRecord | null = null;
  store.tx(() => {
    store.workflow.insertVerdict(newId('rv'), verdictRecord, {
      raw: sanitized.blockers.length + sanitized.demotedCount,
      autoDemoted: sanitized.demotedCount,
    });
    store.workflow.updateAssignment(taskId, a.id, { state: nextState }, now);
    if (stopReview && !allReported) {
      const req = roundEvents.find((e) => e.kind === 'review_request');
      for (const id of a.checkerSeatIds) {
        if (req && store.board.deliveriesFor(taskId, id, ['pending']).some((d) => d.seq === req.seq))
          store.board.setDeliveryState(taskId, id, [req.seq], 'failed', now);
      }
    }
    const formatFindings = (bs: ReviewVerdict['blockers'], ss: string[]) => [
      ...bs.map((b, i) => `- [BLOCKER #${i} | id=${blockerShortId(b)}] ${b.file}:${b.line} | ${b.why} | 复现: ${b.repro}`),
      ...ss.map((s) => `- [建议] ${s}`),
    ];
    const lines = [
      `第 ${a.reviewRound} 轮审查结论：${verdictLabel}${nextState === 'in_review' ? '，等待其余审查人' : ''}（有效阻断 ${sanitized.blockers.length} 条${sanitized.demotedCount > 0 ? `，已自动降级 ${sanitized.demotedCount} 条缺项阻断为建议` : ''}）`,
      ...formatFindings(sanitized.blockers, sanitized.suggestions),
    ];
    verdictEv = store.board.appendEvent({
      taskId,
      kind: 'review_verdict',
      from: { kind: 'seat', seatId: checkerSeat.id },
      fromSnapshot: fromSnapshotOf(checkerSeat),
      body: lines.join('\n'),
      refs: checkRefs,
      payload: {
        ...verdictRecord,
        autoDemotedCount: sanitized.demotedCount,
        type: 'review_verdict',
        title: a.title,
      },
      createdAt: now,
    });
    if (nextState === 'accepted') store.board.insertDelivery(taskId, verdictEv.seq, task.leadSeatId, 'lead');
    else if (nextState === 'changes_requested') {
      if (verdicts.length > 1) {
        feedbackEv = store.board.appendEvent({
          taskId,
          kind: 'handoff',
          from: { kind: 'kernel' },
          body: [`第 ${a.reviewRound} 轮审查退回。请一次处理以下阻断项再重新提审。`, ...formatFindings(blockers, suggestions)].join('\n'),
          refs: store.board.assignmentEventRefs(taskId, a.id, a.reviewRound),
          payload: {
            type: 'review_round_feedback',
            assignmentId: a.id,
            title: a.title,
            round: a.reviewRound,
            deliverySha: reviewedSha,
            blockers,
            suggestions,
          },
          createdAt: now,
        });
      }
      if (author.lifecycle === 'active') store.board.insertDelivery(taskId, feedbackEv?.seq ?? verdictEv.seq, author.id, 'handoff');
    } else if (nextState === 'arbitrating') {
      escalationEv = appendArbitrationPending(
        ctx,
        store.workflow.getAssignment(taskId, a.id)!,
        'round_limit',
        store.board.assignmentEventRefs(taskId, a.id, a.reviewRound),
      );
    }
  });

  ctx.emit('board/appended', { event: store.board.getEvent(taskId, verdictEv.seq)! });
  if (feedbackEv) ctx.emit('board/appended', { event: store.board.getEvent(taskId, (feedbackEv as BoardRecord).seq)! });
  if (nextState === 'accepted') reconcileEscalations(ctx, deps.gates, taskId, a.seatId);
  if (escalationEv) ctx.emit('board/appended', { event: escalationEv });
  ctx.drainQueue();
  const experienceHint =
    !checkerSeat.ephemeral && nextState === 'accepted' && a.reviewRound >= 2 && !deps.experience.hasTaskSeatRecorded(task.id, author.handle)
      ? deps.experience.reflectionHintIfNeeded(task, checkerSeat.handle, '本次多轮审查已全部通过')
      : null;
  return {
    assignmentId: a.id,
    round: a.reviewRound,
    effectiveVerdict: transition.effectiveVerdict,
    state: nextState,
    validBlockers: sanitized.blockers.length,
    demotedBlockers: sanitized.demotedCount,
    arbitrating: nextState === 'arbitrating',
    ...(experienceHint ? { experienceHint } : {}),
  };
}

/** The user's decision on an assignment in `needs_user` (docs/ORCHESTRATION_REBUILD.md §3). */
export async function decideEscalation(
  ctx: OrchestratorContext,
  gates: DecisionGates,
  params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision },
) {
  const { store } = ctx;
  const { taskId, gateSeq, decision } = params;
  if (decision !== 'reopen' && decision !== 'waive' && decision !== 'cancel')
    throw new KernelError('bad_request', `invalid decision: ${String(decision)}`);
  const task = requireTask(store, taskId);
  const gate = store.gates.getGateEvent(taskId, gateSeq);
  const gp = gate?.payload as (Record<string, unknown> & { type?: string; status?: string; assignmentId?: AssignmentId }) | null;
  if (!gate || gate.kind !== 'gate' || gp?.type !== 'review_escalation' || !gp.assignmentId)
    throw new KernelError('not_found', `review escalation gate #${gateSeq} not found`);
  const a = store.workflow.getAssignment(taskId, gp.assignmentId);
  if (!a) throw new KernelError('not_found', `assignment ${gp.assignmentId} not found`);
  if (gp.status !== 'pending') {
    const prev = gp as Partial<ReviewEscalationResolution>;
    if (prev.status === 'resolved' && prev.decision === decision && typeof prev.receiptSeq === 'number')
      return { gateSeq, decision, assignment: a, receiptSeq: prev.receiptSeq };
    throw new KernelError('conflict', `决策卡 #${gateSeq} 已处理（${String(prev.decision ?? gp.status)}），不可更改`);
  }
  if (a.state !== 'needs_user' || gp.round !== a.reviewRound)
    throw new KernelError('conflict', `派工单 ${a.id} 当前为 ${a.state}，这张决策卡已失效`);
  const author = store.tasks.getSeat(taskId, a.seatId)!;
  if (decision === 'reopen' && author.lifecycle !== 'active')
    throw new KernelError('conflict', `作者 @${author.handle} 已不在岗，无法退回修复；可选择接受或取消`);

  const now = ctx.now();
  const resolution =
    decision === 'reopen'
      ? `用户决定：退回 @${author.handle} 再修一轮（阻断项见 #${gateSeq}）。`
      : decision === 'waive'
        ? `用户决定：豁免剩余阻断项，接受 @${author.handle} 的交付；请主控验收合入。`
        : `用户决定：取消派工单 ${a.id}。请主控安排后续。`;
  let receipt!: BoardRecord;
  store.tx(() => {
    if (decision === 'reopen') {
      store.workflow.updateAssignment(taskId, a.id, { state: 'changes_requested' }, now);
      store.workflow.recordReopen(taskId, a.id, a.reviewRound + 1, ctx.maxReviewRounds);
    } else store.workflow.updateAssignment(taskId, a.id, { state: decision === 'waive' ? 'accepted' : 'cancelled' }, now);
    const payload: ReviewEscalationDecisionPayload = {
      type: 'review_escalation_decision',
      gateSeq,
      assignmentId: a.id,
      decision,
      resolution,
    };
    receipt = store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: resolution,
      refs: [gateSeq],
      payload,
      createdAt: now,
    });
    store.board.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
    if (decision === 'reopen' && author.id !== task.leadSeatId && author.lifecycle === 'active')
      store.board.insertDelivery(taskId, receipt.seq, author.id, 'handoff');
    store.gates.updatePayload(taskId, gateSeq, 'pending', {
      ...gp,
      status: 'resolved',
      decision,
      resolution,
      receiptSeq: receipt.seq,
      decidedAt: now,
    } satisfies Record<string, unknown>);
    store.tasks.touchTask(taskId, now);
  });
  gates.emitGateUpdated(taskId, gateSeq);
  ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
  ctx.drainQueue();
  return { gateSeq, decision, assignment: store.workflow.getAssignment(taskId, a.id)!, receiptSeq: receipt.seq };
}

export function dispute(
  ctx: OrchestratorContext,
  turns: TurnStream,
  taskId: TaskId,
  fromSeat: Seat,
  args: McpArgs<'dispute'>,
): { seq: BoardSeq; assignmentId?: AssignmentId; round?: number } {
  const { store } = ctx,
    task = store.tasks.getTask(taskId)!;
  const item = args.item.trim(),
    reason = args.reason.trim();
  if (!item || !reason) throw new KernelError('bad_request', 'item and reason are required');
  const rawAid = args.assignmentId || null;
  const a = rawAid ? store.workflow.getAssignment(taskId, rawAid) : null;
  const round = args.round ?? (a && a.reviewRound > 0 ? a.reviewRound : null);
  const refs = a && round ? store.board.assignmentEventRefs(taskId, a.id, round) : [];
  const currentBlockers =
    a && round && a.deliverySha
      ? collectReviewBlockers(
          store.workflow
            .verdicts(taskId, a.id, round)
            .filter((v) => v.reviewedSha === a.deliverySha && a.checkerSeatIds.includes(v.checkerSeatId)),
        )
      : [];
  const originalBlockers =
    a && round && a.deliverySha
      ? collectReviewBlockers(
          store.board
            .eventsBySeqs(taskId, refs)
            .flatMap((e) => (e.kind === 'review_verdict' ? [e.payload as ReviewVerdict] : []))
            .filter((v) => v?.reviewedSha === a.deliverySha && a.checkerSeatIds.includes(v.checkerSeatId)),
        )
      : [];
  const hasPriorArbitration = Boolean(a && round && a.deliverySha && hasPriorDemotion(store, taskId, a.id, round, a.deliverySha));
  const sel = selectDisputedBlockers({
    currentBlockers,
    originalBlockers,
    ids: args.blockerIds,
    indices: args.blockerIndices,
    hasPriorArbitration,
  });
  if ('error' in sel) throw new KernelError(sel.code, sel.error);
  turns.flushSegment(taskId, fromSeat.id);
  // The author disputing its own open round moves the assignment to the lead's arbitration (§3 `dispute`).
  const toArbitration =
    a !== null && a.seatId === fromSeat.id && (a.state === 'in_review' || a.state === 'changes_requested') && a.reviewRound > 0;
  let pending: BoardRecord | null = null;
  const ev = store.tx(() => {
    const e = store.gates.appendGate({
      taskId,
      from: { kind: 'seat', seatId: fromSeat.id },
      fromSnapshot: fromSnapshotOf(fromSeat),
      refs,
      body: `争议上报（${item}）：${reason}`,
      payload: {
        type: 'dispute',
        item,
        reason,
        assignmentId: a?.id ?? rawAid,
        ...(round ? { round } : {}),
        ...(sel.indices.length ? { blockerIndices: sel.indices } : {}),
        ...(sel.blockers.length ? { disputedBlockers: sel.blockers } : {}),
      },
      createdAt: ctx.now(),
    });
    if (toArbitration) {
      const now = ctx.now();
      if (a.state === 'in_review') {
        const req = store.board.reviewRoundEvents(taskId, a.id, a.reviewRound).find((x) => x.kind === 'review_request');
        for (const id of a.checkerSeatIds) {
          if (req && store.board.deliveriesFor(taskId, id, ['pending']).some((d) => d.seq === req.seq))
            store.board.setDeliveryState(taskId, id, [req.seq], 'failed', now);
        }
      }
      store.workflow.updateAssignment(taskId, a.id, { state: 'arbitrating' }, now);
      pending = appendArbitrationPending(ctx, store.workflow.getAssignment(taskId, a.id)!, 'dispute', [e.seq, ...refs]);
    } else {
      store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
    }
    return store.gates.getGateEvent(taskId, e.seq)!;
  });
  ctx.emit('board/appended', { event: ev });
  if (pending) ctx.emit('board/appended', { event: pending });
  ctx.drainQueue();
  return {
    seq: ev.seq,
    ...(a ? { assignmentId: a.id } : {}),
    ...(round ? { round } : {}),
    ...(toArbitration ? { state: 'arbitrating' as const } : {}),
  };
}
