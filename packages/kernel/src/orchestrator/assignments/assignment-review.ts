import type { BackgroundChecks } from '../checks/background-checks';
import type {
  Assignment, AssignmentId, BoardRecord, BoardSeq, ReviewCheckResultPayload, ReviewEscalationDecision,
  ReviewEscalationDecisionPayload, ReviewEscalationResolution, ReviewVerdict, Seat, SeatId, TaskId,
} from '@swarmide/shared';
import { KernelError } from '../../errors';
import type { ExperienceService } from '../../experience/service';
import { newId } from '../../util/ids';
import { nextHigherEffort } from '../../util/model-cost';
import { fromSnapshotOf, isLeadFullAccess, requireTask, type OrchestratorContext } from '../context';
import type { DecisionGates } from '../gates';
import { blockerIdentityKey, blockerShortId, resolveArbitrationTargets, selectDisputedBlockers } from '../mcp-compact';
import { collectReviewBlockers, evaluateVerdictTransition, hasApprovalQuorum, sanitizeReviewFindings, type RawBlockerInput } from './review';
import { REVIEW_CHECK_WAIT_NOTE } from '../checks/review-checks';
import type { TurnStream } from '../turns/turn-stream';

export interface AssignmentReviewDeps {
  readonly turns: TurnStream;
  readonly gates: DecisionGates;
  readonly checks: BackgroundChecks;
  readonly experience: ExperienceService;
}

export function reconcileEscalations(
  ctx: OrchestratorContext,
  gates: DecisionGates,
  taskId: TaskId,
  seatId?: SeatId,
): BoardSeq[] {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId);
  if (!task || task.status === 'archived') return [];
  const pending = store.gates.pendingGates(taskId, ['review_escalation']);
  if (!pending.length) return [];

  const now = ctx.now(), updatedSeqs: BoardSeq[] = [];
  store.tx(() => {
    for (const ev of pending) {
      const gp = ev.payload as (Record<string, unknown> & { assignmentId?: AssignmentId }) | null;
      const a = gp?.assignmentId ? store.workflow.getAssignment(taskId, gp.assignmentId) : null;
      if (seatId && a && a.seatId !== seatId) continue;
      const ofSeat = a ? store.workflow.assignmentsOf(taskId, a.seatId) : [];
      const idx = a ? ofSeat.findIndex((x) => x.id === a.id) : -1;
      const laterAccepted = idx >= 0 && ofSeat.slice(idx + 1).some((x) => x.state === 'accepted');
      const alreadyCleared = a !== null && a.state !== 'escalated' && (a.state !== 'accepted' || hasApprovalQuorum(a, store.workflow.verdicts(taskId, a.id, a.reviewRound)) || store.workflow.hasReviewWaiver(a));
      if (!(task.status === 'completed' || !a || a.state === 'cancelled' || alreadyCleared || laterAccepted)) continue;
      if (a?.state === 'escalated') store.workflow.updateAssignment(taskId, a.id, { state: 'cancelled' }, now);
      const resolved: ReviewEscalationResolution = {
        status: 'resolved', decision: 'superseded', decidedAt: now,
        resolution: task.status === 'completed' ? '任务已合入完成，历史升级决策卡已自动收口。' : '已有后续交付通过审查，该旧升级决策卡已自动收口。',
      };
      store.gates.updatePayload(taskId, ev.seq, { ...gp, ...resolved });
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
  args: Record<string, unknown>,
) {
  const { store } = ctx;
  const task = store.tasks.getTask(taskId)!;
  const reqVerdict = args.verdict;
  if (reqVerdict !== 'approve' && reqVerdict !== 'changes_requested') throw new KernelError('bad_request', 'verdict 必须为 approve 或 changes_requested');
  if (typeof args.assignmentId !== 'string' || !args.assignmentId.trim()) throw new KernelError('bad_request', '请按提审记录提供 assignmentId');
  const a = store.workflow.getAssignment(taskId, args.assignmentId as AssignmentId);
  if (!a) throw new KernelError('not_found', 'no matching in-review assignment found');
  if (a.state !== 'in_review') throw new KernelError('conflict', `交付 ${a.id} 当前状态为 ${a.state}（非 in_review），不可出具审查结论`);
  if (checkerSeat.id === a.seatId) throw new KernelError('bad_request', '作者本人无权对自己的交付出具审查结论（禁止自审自批）');
  if (!a.checkerSeatIds.includes(checkerSeat.id)) throw new KernelError('bad_request', `成员 @${checkerSeat.handle} 不是交付 ${a.id} 的指定审查人，无权出具审查结论`);
  if (!Number.isSafeInteger(args.round) || typeof args.reviewedSha !== 'string' || !args.reviewedSha) throw new KernelError('bad_request', '请按提审记录提供 round 和 reviewedSha');
  const reviewedSha = a.deliverySha;
  if (!reviewedSha || args.round !== a.reviewRound || args.reviewedSha !== reviewedSha) throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
  const previous = store.workflow.verdicts(taskId, a.id, a.reviewRound);
  if (previous.some((v) => v.checkerSeatId === checkerSeat.id && v.reviewedSha === reviewedSha)) throw new KernelError('conflict', '你已对本轮提交出具审查结论');
  if (deps.checks.review(a.id, checkerSeat.id, a.reviewRound)) {
    throw new KernelError('conflict', `本轮补测仍在运行。${REVIEW_CHECK_WAIT_NOTE}收到结果后再提交审查结论。`);
  }

  const author = store.tasks.getSeat(taskId, a.seatId)!;
  const sanitized = sanitizeReviewFindings(Array.isArray(args.blockers) ? (args.blockers as RawBlockerInput[]) : [], Array.isArray(args.suggestions) ? args.suggestions : []);
  const roundLimit = store.workflow.assignmentRoundLimit(taskId, a.id, ctx.maxReviewRounds);
  const transition = evaluateVerdictTransition(a.reviewRound, reqVerdict, sanitized.blockers, roundLimit);
  const now = ctx.now();
  deps.turns.flushSegment(taskId, checkerSeat.id);

  const verdictRecord: ReviewVerdict = {
    assignmentId: a.id, taskId, checkerSeatId: checkerSeat.id, round: a.reviewRound, reviewedSha,
    verdict: transition.effectiveVerdict, blockers: sanitized.blockers, suggestions: sanitized.suggestions, createdAt: now,
  };
  const roundEvents = store.board.reviewRoundEvents(taskId, a.id, a.reviewRound);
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

  let verdictEv!: BoardRecord, escalationEv: BoardRecord | null = null, feedbackEv: BoardRecord | null = null;
  store.tx(() => {
    store.workflow.insertVerdict(newId('rv'), verdictRecord, { raw: sanitized.blockers.length + sanitized.demotedCount, autoDemoted: sanitized.demotedCount });
    store.workflow.updateAssignment(taskId, a.id, { state: nextState }, now);
    if (stopReview && !allReported) {
      const req = roundEvents.find((e) => e.kind === 'review_request');
      for (const id of a.checkerSeatIds) {
        if (req && store.board.deliveriesFor(taskId, id, ['pending']).some((d) => d.seq === req.seq)) store.board.setDeliveryState(taskId, id, [req.seq], 'failed', now);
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
      taskId, kind: 'review_verdict', from: { kind: 'seat', seatId: checkerSeat.id }, fromSnapshot: fromSnapshotOf(checkerSeat),
      body: lines.join('\n'), refs: checkRefs, payload: { ...verdictRecord, type: 'review_verdict', title: a.title }, createdAt: now,
    });
    if (nextState === 'accepted') store.board.insertDelivery(taskId, verdictEv.seq, task.leadSeatId, 'lead');
    else if (nextState === 'changes_requested') {
      if (verdicts.length > 1) {
        feedbackEv = store.board.appendEvent({
          taskId, kind: 'handoff', from: { kind: 'kernel' },
          body: [`第 ${a.reviewRound} 轮审查退回。请一次处理以下阻断项再重新提审。`, ...formatFindings(blockers, suggestions)].join('\n'),
          refs: store.board.assignmentEventRefs(taskId, a.id, a.reviewRound),
          payload: { type: 'review_round_feedback', assignmentId: a.id, title: a.title, round: a.reviewRound, deliverySha: reviewedSha, blockers, suggestions }, createdAt: now,
        });
      }
      if (author.lifecycle === 'active') store.board.insertDelivery(taskId, feedbackEv?.seq ?? verdictEv.seq, author.id, 'handoff');
    } else if (nextState === 'escalated') {
      const nextEffort = nextHigherEffort(author.model.effort);
      const escalateHint = nextEffort ? `当前作者为 ${author.model.effort} 档，如需深修可 switch_model 升至 ${nextEffort}。` : '';
      escalationEv = store.gates.appendGate({
        taskId, from: { kind: 'kernel' }, body: `审查已达第 ${a.reviewRound} 轮仍有 ${blockers.length} 条阻断项，已交给${toLead ? '主控' : '用户'}裁决。${escalateHint}`,
        refs: store.board.assignmentEventRefs(taskId, a.id, a.reviewRound),
        payload: {
          type: 'review_escalation', status: 'pending', ...(toLead ? { decisionOwner: 'lead' } : {}), assignmentId: a.id, authorHandle: author.handle,
          checkerHandle: verdicts.filter((v) => v.verdict === 'changes_requested').map((v) => store.tasks.getSeat(taskId, v.checkerSeatId)?.handle ?? '已离岗审查人').join('、'),
          round: a.reviewRound, reviewedSha, blockers, suggestions,
        },
        createdAt: now,
      });
      store.board.insertDelivery(taskId, escalationEv.seq, task.leadSeatId, 'lead');
    }
    store.tasks.updateTaskExt(taskId, { stallStage: 0 });
  });

  ctx.emit('board/appended', { event: store.board.getEvent(taskId, verdictEv.seq)! });
  if (feedbackEv) ctx.emit('board/appended', { event: store.board.getEvent(taskId, (feedbackEv as BoardRecord).seq)! });
  if (nextState === 'accepted') reconcileEscalations(ctx, deps.gates, taskId, a.seatId);
  if (escalationEv) {
    ctx.emit('board/appended', { event: store.gates.getGateEvent(taskId, (escalationEv as BoardRecord).seq)! });
    if (!toLead) ctx.emit('kernel/notice', { level: 'warn', message: `@${author.handle} 的交付经 ${a.reviewRound} 轮审查仍有阻断项，已生成用户决策卡。`, taskId });
  }
  ctx.drainQueue();
  const experienceHint = !checkerSeat.ephemeral && nextState === 'accepted' && a.reviewRound >= 2 && !deps.experience.hasTaskSeatRecorded(task.id, author.handle)
    ? deps.experience.reflectionHintIfNeeded(task, checkerSeat.handle, '本次多轮审查已全部通过')
    : null;
  return {
    assignmentId: a.id, round: a.reviewRound, effectiveVerdict: transition.effectiveVerdict, state: nextState,
    validBlockers: sanitized.blockers.length, demotedBlockers: sanitized.demotedCount, escalated: nextState === 'escalated',
    ...(experienceHint ? { experienceHint } : {}),
  };
}

export async function decideEscalation(
  ctx: OrchestratorContext,
  gates: DecisionGates,
  params: { taskId: TaskId; gateSeq: BoardSeq; decision: ReviewEscalationDecision },
  leadRationale?: string,
) {
  const { store } = ctx;
  const { taskId, gateSeq, decision } = params;
  if (decision !== 'reopen' && decision !== 'waive') throw new KernelError('bad_request', `invalid decision: ${String(decision)}`);
  const task = requireTask(store, taskId);
  const gate = store.gates.getGateEvent(taskId, gateSeq);
  const gp = gate?.payload as (Record<string, unknown> & { type?: string; status?: string; assignmentId?: AssignmentId }) | null;
  if (!gate || gate.kind !== 'gate' || gp?.type !== 'review_escalation' || !gp.assignmentId) throw new KernelError('not_found', `review escalation gate #${gateSeq} not found`);
  const a = store.workflow.getAssignment(taskId, gp.assignmentId);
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
  const author = store.tasks.getSeat(taskId, a.seatId)!;
  if (decision === 'reopen' && author.lifecycle !== 'active') throw new KernelError('conflict', `作者 @${author.handle} 已不在岗（${author.lifecycle}），无法退回修复；可选择「豁免并接受」，或重新招聘后另行指派`);

  const now = ctx.now(), newLimit = a.reviewRound + ctx.maxReviewRounds, ruling = leadRationale ? '主控裁决' : '用户裁决';
  const resolution = (decision === 'reopen' ? `${ruling}：退回 @${author.handle} 继续修复（阻断项见 #${gateSeq}），修复后请重新提交审查（审查轮次上限放宽至 ${newLimit} 轮）。` : `${ruling}：豁免剩余阻断项，接受 @${author.handle} 的交付；请主控验收合入。`) + (leadRationale ? ` 理由：${leadRationale}` : '');
  let receipt!: BoardRecord;
  store.tx(() => {
    if (decision === 'reopen') { store.workflow.updateAssignment(taskId, a.id, { state: 'changes_requested' }, now); store.workflow.setAssignmentRoundLimit(taskId, a.id, newLimit); }
    else if (!alreadyAccepted) store.workflow.updateAssignment(taskId, a.id, { state: 'accepted' }, now);
    const payload: ReviewEscalationDecisionPayload = { type: 'review_escalation_decision', gateSeq, assignmentId: a.id, decision, resolution };
    receipt = store.board.appendEvent({ taskId, kind: 'system', from: { kind: 'kernel' }, body: resolution, refs: [gateSeq], payload, createdAt: now });
    store.board.insertDelivery(taskId, receipt.seq, task.leadSeatId, 'lead');
    if (decision === 'reopen' && author.id !== task.leadSeatId && author.lifecycle === 'active') store.board.insertDelivery(taskId, receipt.seq, author.id, 'handoff');
    store.gates.updatePayload(taskId, gateSeq, { ...gp, status: 'resolved', decision, resolution, receiptSeq: receipt.seq, decidedAt: now } satisfies Record<string, unknown>);
    store.tasks.updateTaskExt(taskId, { stallStage: 0 });
    store.tasks.touchTask(taskId, now);
  });
  gates.emitGateUpdated(taskId, gateSeq);
  ctx.emit('board/appended', { event: store.board.getEvent(taskId, receipt.seq)! });
  ctx.drainQueue();
  return { gateSeq, decision, assignment: store.workflow.getAssignment(taskId, a.id)!, receiptSeq: receipt.seq };
}

export function arbitrateReview(
  ctx: OrchestratorContext,
  deps: Pick<AssignmentReviewDeps, 'turns' | 'gates'>,
  taskId: TaskId,
  leadSeat: Seat,
  args: Record<string, unknown>,
) {
  const { store } = ctx;
  requireTask(store, taskId);
  const assignmentId = typeof args.assignmentId === 'string' ? (args.assignmentId.trim() as AssignmentId) : ('' as AssignmentId);
  const round = typeof args.round === 'number' ? args.round : NaN;
  const rationale = typeof args.rationale === 'string' ? args.rationale.trim() : '';
  const demoteAll = args.demoteAll === true;
  const rawIndices = Array.isArray(args.demoteIndices) ? args.demoteIndices : [];
  const rawIds = Array.isArray(args.demoteIds) ? args.demoteIds : [];
  const disputeSeq = args.disputeSeq !== undefined ? Number(args.disputeSeq) : null;
  if (!assignmentId || !Number.isSafeInteger(round) || round < 1) throw new KernelError('bad_request', '请提供有效的 assignmentId 和 round');
  if (disputeSeq !== null && (!Number.isSafeInteger(disputeSeq) || disputeSeq < 1)) throw new KernelError('bad_request', '请提供有效的 disputeSeq');
  if (rationale.length < 6) throw new KernelError('bad_request', '主控仲裁降级必须提供至少 6 字的明确理由（rationale）');
  if (!demoteAll && !rawIndices.length && !rawIds.length && disputeSeq === null) throw new KernelError('bad_request', '请指定 demoteIds、disputeSeq、demoteIndices 或 demoteAll: true');

  const a = store.workflow.getAssignment(taskId, assignmentId);
  if (!a) throw new KernelError('not_found', `assignment ${assignmentId} not found`);
  if (a.seatId === leadSeat.id) throw new KernelError('conflict', '主控不可仲裁自己的交付');
  if (a.reviewRound !== round || !a.deliverySha) throw new KernelError('conflict', '审查轮次或提交已变化，请核对当前提审记录');
  if (a.state !== 'changes_requested' && a.state !== 'escalated' && a.state !== 'in_review') throw new KernelError('conflict', `交付当前状态为 ${a.state}，无法进行阻断仲裁`);

  const reviewedSha = a.deliverySha;
  const verdicts = store.workflow.verdicts(taskId, a.id, round).filter((v) => v.reviewedSha === reviewedSha && a.checkerSeatIds.includes(v.checkerSeatId));
  const currentBlockers = collectReviewBlockers(verdicts);
  if (!currentBlockers.length) throw new KernelError('conflict', '本轮当前没有可降级的阻断项');

  const disputeEvent = disputeSeq !== null ? store.board.getEvent(taskId, disputeSeq as BoardSeq) : null;
  if (disputeSeq !== null && !disputeEvent) throw new KernelError('not_found', `申诉记录 #${disputeSeq} 不存在`);
  const hasPriorArbitration = store.execution.kernelEventsOfType(taskId, 'review_arbitration').some((e) => e.payload.assignmentId === a.id && e.payload.round === round && e.payload.reviewedSha === reviewedSha);
  const resolved = resolveArbitrationTargets({ currentBlockers, demoteAll, rawIndices, rawIds, disputeEvent, assignmentId: a.id, round, hasPriorArbitration });
  if ('error' in resolved) throw new KernelError(resolved.code, resolved.error);
  const demotedList = resolved.targets, demoteKeys = new Set(demotedList.map(blockerIdentityKey));
  const now = ctx.now();
  deps.turns.flushSegment(taskId, leadSeat.id);

  const affected = new Set<SeatId>();
  const updatedVerdicts = verdicts.map((v) => {
    const kept = v.blockers.filter((b) => !demoteKeys.has(blockerIdentityKey(b)));
    const dropped = v.blockers.filter((b) => demoteKeys.has(blockerIdentityKey(b)));
    if (!dropped.length) return v;
    affected.add(v.checkerSeatId);
    return { ...v, verdict: (kept.length ? 'changes_requested' : 'approve') as 'approve' | 'changes_requested', blockers: kept, suggestions: [...v.suggestions, ...dropped.map((b) => `[主控仲裁降级] ${b.file}:${b.line} | ${b.why}（仲裁理由：${rationale}）`)] };
  });

  const remaining = collectReviewBlockers(updatedVerdicts);
  const allReported = a.checkerSeatIds.every((id) => updatedVerdicts.some((v) => v.checkerSeatId === id));
  const nextState: Assignment['state'] = allReported && !remaining.length ? 'accepted' : !allReported ? 'in_review' : a.state === 'escalated' ? 'escalated' : 'changes_requested';
  const author = store.tasks.getSeat(taskId, a.seatId);
  const body = [
    `主控仲裁（第 ${round} 轮）：已将 ${demotedList.length} 条阻断项降级为建议，剩余有效阻断 ${remaining.length} 条；当前交付状态：${nextState === 'accepted' ? '已通过（可验收合入）' : nextState === 'in_review' ? '等待其余审查人' : '仍需处理剩余阻断'}。`,
    `仲裁理由：${rationale}`,
    ...demotedList.map((b) => `- [已降级为建议] ${b.file}:${b.line} | ${b.why}`),
    ...remaining.map((b) => `- [保留阻断 | id=${blockerShortId(b)}] ${b.file}:${b.line} | ${b.why}`),
  ].join('\n');

  let ev!: BoardRecord;
  store.tx(() => {
    for (const v of updatedVerdicts) if (affected.has(v.checkerSeatId)) store.workflow.updateVerdictFindings(taskId, a.id, v.checkerSeatId, round, reviewedSha, v.verdict, v.blockers, v.suggestions);
    store.workflow.updateAssignment(taskId, a.id, { state: nextState }, now);
    ev = store.board.appendEvent({
      taskId, kind: 'system', from: { kind: 'seat', seatId: leadSeat.id }, fromSnapshot: fromSnapshotOf(leadSeat), body,
      refs: store.board.assignmentEventRefs(taskId, a.id, round),
      payload: { type: 'review_arbitration', assignmentId: a.id, round, reviewedSha, demotedCount: demotedList.length, remainingBlockers: remaining.length, nextState, rationale },
      createdAt: now,
    });
    if (author?.lifecycle === 'active' && nextState === 'changes_requested') store.board.insertDelivery(taskId, ev.seq, author.id, 'handoff');
    store.tasks.updateTaskExt(taskId, { stallStage: 0 });
    store.tasks.touchTask(taskId, now);
  });
  ctx.emit('board/appended', { event: store.board.getEvent(taskId, ev.seq)! });
  if (nextState === 'accepted') reconcileEscalations(ctx, deps.gates, taskId, a.seatId);
  ctx.drainQueue();
  return { assignmentId: a.id, round, demotedCount: demotedList.length, remainingBlockers: remaining.length, state: nextState, seq: ev.seq };
}

export function dispute(
  ctx: OrchestratorContext,
  turns: TurnStream,
  taskId: TaskId,
  fromSeat: Seat,
  args: Record<string, unknown>,
): { seq: BoardSeq; assignmentId?: AssignmentId; round?: number } {
  const { store } = ctx, task = store.tasks.getTask(taskId)!;
  const item = String(args.item ?? '').trim(), reason = String(args.reason ?? '').trim();
  if (!item || !reason) throw new KernelError('bad_request', 'item and reason are required');
  const rawAid = typeof args.assignmentId === 'string' && args.assignmentId.trim() ? (args.assignmentId.trim() as AssignmentId) : null;
  if (args.round !== undefined && (!Number.isSafeInteger(args.round) || (args.round as number) < 1)) throw new KernelError('bad_request', 'round 必须是正整数');
  const a = rawAid ? store.workflow.getAssignment(taskId, rawAid) : null;
  const round = typeof args.round === 'number' ? args.round : a && a.reviewRound > 0 ? a.reviewRound : null;
  const refs = a && round ? store.board.assignmentEventRefs(taskId, a.id, round) : [];
  const currentBlockers = a && round && a.deliverySha ? collectReviewBlockers(store.workflow.verdicts(taskId, a.id, round).filter((v) => v.reviewedSha === a.deliverySha && a.checkerSeatIds.includes(v.checkerSeatId))) : [];
  const originalBlockers = a && round && a.deliverySha ? collectReviewBlockers(store.board.eventsBySeqs(taskId, refs).flatMap((e) => (e.kind === 'review_verdict' ? [e.payload as ReviewVerdict] : [])).filter((v) => v?.reviewedSha === a.deliverySha && a.checkerSeatIds.includes(v.checkerSeatId))) : [];
  const hasPriorArbitration = Boolean(a && round && a.deliverySha && store.execution.kernelEventsOfType(taskId, 'review_arbitration').some((e) => e.payload.assignmentId === a.id && e.payload.round === round && e.payload.reviewedSha === a.deliverySha));
  const sel = selectDisputedBlockers({ currentBlockers, originalBlockers, rawIds: args.blockerIds, rawIndices: args.blockerIndices, hasPriorArbitration });
  if ('error' in sel) throw new KernelError(sel.code, sel.error);
  turns.flushSegment(taskId, fromSeat.id);
  const ev = store.tx(() => {
    const e = store.gates.appendGate({
      taskId, from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat), refs,
      body: `争议上报（${item}）：${reason}`,
      payload: { type: 'dispute', item, reason, assignmentId: a?.id ?? rawAid, ...(round ? { round } : {}), ...(sel.indices.length ? { blockerIndices: sel.indices } : {}), ...(sel.blockers.length ? { disputedBlockers: sel.blockers } : {}) },
      createdAt: ctx.now(),
    });
    store.board.insertDelivery(taskId, e.seq, task.leadSeatId, 'lead');
    return store.gates.getGateEvent(taskId, e.seq)!;
  });
  ctx.emit('board/appended', { event: ev });
  ctx.drainQueue();
  return { seq: ev.seq, ...(a ? { assignmentId: a.id } : {}), ...(round ? { round } : {}) };
}
