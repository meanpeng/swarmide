import type { SteerRequests } from '../mailbox/steer-requests';
import { recordTurnRecall } from './turn-recall';
import {
  clipPayloadText,
  formatLocalDateTime,
  type AutoApprovalSummaryPayload,
  type BoardRecord,
  type BoardSeq,
  type EngineSession,
  type EngineSessionId,
  type NormEvent,
  type Seat,
  type SeatId,
  type TaskId,
  type TurnFiles,
  type TurnSummary,
} from '@swarmide/shared';
import { payloadBudgetViolation, withPlacement } from '../../util/placement';
import { turnMetricsFor } from '../../adapters/types';
import type { RecallTurnResult } from '../../experience/service';
import { inputCacheUsage } from '../../metrics/context';
import { AutoApprovalLedger } from '../auto-approval-ledger';
import { emitSeat, emitSession, type ActiveTurnState, type OrchestratorContext, type SeatWorktreeSummary } from '../context';
import { classifyFailure, permanentFailureReason, transientReason } from './failures';
import type { DecisionGates } from '../gates';
import type { CodexFailover } from '../sessions/codex-failover';
import type { CodexAccounts } from '../sessions/codex-accounts';
import type { TurnStream } from './turn-stream';
import { buildTurnSummary } from './turn-summaries';
import { memberStoppedReminder } from './state-reminders';
import { countArbitrationOverdue } from '../assignments/arbitration';

export type TurnEnd = Extract<NormEvent, { type: 'turn_end' }> & { sessionExited?: true };

export interface TurnFinalizeDeps {
  readonly ctx: OrchestratorContext;
  readonly turns: TurnStream;
  readonly gates: DecisionGates;
  readonly codexAccounts: CodexAccounts;
  readonly codexFailover: CodexFailover;
  readonly ledger: AutoApprovalLedger;
  readonly maxCrashRestarts: number;
  readonly steer: SteerRequests;
  checkStall(taskId: TaskId): void;
  takePendingRecall(turn: ActiveTurnState): RecallTurnResult | undefined;
  hasLiveHandle(sessionId: EngineSessionId): boolean;
  dropSeatSession(seat: Seat): Promise<void>;
  checkForeignCommit(taskId: TaskId, seat: Seat, kernelTurnId: string | null): Promise<void>;
}

/** Retains the most recent samples from both sources within the placed payload's byte budget. */
function fitApprovalSummary(payload: AutoApprovalSummaryPayload, kernelTurnId: string): void {
  while (payloadBudgetViolation('system', withPlacement('system', payload, kernelTurnId, []))) {
    const samples = payload.policy.length >= payload.sandbox.length ? payload.policy : payload.sandbox;
    if (samples.length === 0) throw new Error('审批摘要元数据超过看板载荷预算');
    samples.shift();
  }
}

/** Persists the turn summary inside the caller's transaction, isolating the optional audit event. */
export function persistTurnSummary(
  ctx: OrchestratorContext,
  ledger: AutoApprovalLedger,
  turn: ActiveTurnState,
  seat: Seat,
  end: Extract<NormEvent, { type: 'turn_end' }>,
  files: TurnFiles,
): { approvalSummary: BoardRecord | null; approvalWriteFailed: boolean; summary: TurnSummary } {
  const payload = ledger.take(turn, seat.handle);
  let approvalSummary: BoardRecord | null = null;
  let approvalWriteFailed = false;
  if (payload) {
    try {
      fitApprovalSummary(payload, turn.kernelTurnId);
      approvalSummary = ctx.store.tx(() =>
        ctx.store.board.appendEvent({
          taskId: seat.taskId,
          kind: 'system',
          from: { kind: 'kernel' },
          body: AutoApprovalLedger.bodyOf(payload),
          payload,
          turnId: turn.turnId ?? end.turnId,
          kernelTurnId: turn.kernelTurnId,
          createdAt: ctx.now(),
        }),
      );
    } catch (error) {
      approvalWriteFailed = true;
      console.error('无法写入自动审批摘要', error);
    }
  }
  const summary = buildTurnSummary(ctx.store, turn, end, files, ctx.now());
  if (approvalWriteFailed && payload) summary.autoApprovals += payload.sandboxTotal + payload.policyTotal;
  ctx.store.turnSummaries.upsert(summary);
  return { approvalSummary, approvalWriteFailed, summary };
}

/**
 * Commit all turn-end database mutations in a SINGLE synchronous SQLite transaction,
 * then emit all board/seat/session/notice events strictly AFTER the transaction commits.
 * All async work (steer wait, checkpoint capture, worktree summary) MUST complete before calling this.
 */
export function finalizeTurnEndAtomic(
  deps: TurnFinalizeDeps,
  taskId: TaskId,
  seatId: SeatId,
  ev: TurnEnd,
  worktreeSummary: SeatWorktreeSummary | null = null,
  rate: EngineSession['rate'] = null,
  allowDuringShutdown = false,
  files: TurnFiles = { status: 'unavailable', reason: 'no_checkpoint' },
): void {
  const { ctx } = deps;
  if (ctx.isClosed() && !allowDuringShutdown) return;
  const { store } = ctx;
  const turn = deps.turns.take(seatId, { closeSpan: false });
  deps.steer.clear(seatId);
  const seat = store.tasks.getSeat(taskId, seatId);
  if (!seat) {
    if (turn) deps.turns.closeDetachedSpan(turn);
    return;
  }

  const pendingRecall = turn ? deps.takePendingRecall(turn) : undefined;

  const appendedEvents: BoardRecord[] = [];
  const notices: Array<{ level: 'info' | 'warn' | 'error'; message: string; taskId: TaskId }> = [];
  let emitSessionUpdate = false;
  let scheduleErrorDrain = false;
  let turnSummary: TurnSummary | null = null;

  store.tx(() => {
    if (turn) deps.turns.closeDetachedSpan(turn);
    if (rate) {
      store.runtime.updateSession(ev.sessionId, { rate });
      emitSessionUpdate = true;
    }

    if (ev.totals) {
      const cache =
        turn && turnMetricsFor(ctx.adapters[ev.backend]).inputCacheSource === 'turn_end' ? inputCacheUsage(ev.backend, ev.totals) : null;
      store.runtime.addSessionStats(ev.sessionId, ev.totals.inputTokens, ev.totals.outputTokens, cache);
      store.execution.addSegmentOutputTokens(taskId, seatId, turn?.segmentId ?? null, ev.totals.outputTokens);
      if (cache) emitSessionUpdate = true;
    }

    const permanentReason = permanentFailureReason(seat.model.backend, turn?.lastError);
    const unknownDelivery = ev.sessionExited && !permanentReason;
    const willRetry =
      ev.stopReason === 'error' &&
      !unknownDelivery &&
      !permanentReason &&
      store.tasks.seatExt(taskId, seatId).crashCount + 1 < deps.maxCrashRestarts;

    if (turn) {
      const st = unknownDelivery
        ? 'unknown_outcome'
        : ev.stopReason === 'quota_exhausted'
          ? 'failed'
          : ev.stopReason === 'error'
            ? willRetry
              ? 'pending'
              : 'failed'
            : 'consumed';
      store.board.setDeliveryState(taskId, seatId, turn.deliveredSeqs, st, ev.at);
      if (st === 'consumed') {
        if (turn.contractUpdate) store.afterCommit(turn.contractUpdate.commit);
        store.tasks.updateSeat(taskId, seatId, { lastReadSeq: Math.max(...turn.deliveredSeqs, seat.lastReadSeq ?? 0) as BoardSeq });
        if (pendingRecall) {
          try {
            const event = recordTurnRecall(ctx, turn, pendingRecall, deps.hasLiveHandle(ev.sessionId));
            if (event) appendedEvents.push(event);
          } catch {
            notices.push({ level: 'warn', message: '经验召回记录写入失败，已继续完成回合。', taskId });
          }
        }
      }
      appendedEvents.push(...deps.turns.appendFinalRecords(turn, seat, ev));
    }

    if (!turn && seat.runtime === 'quota_blocked') {
      // Not the seat's own turn: a compaction runs in one the kernel never opened. However it ends, the seat still waits
      // for its quota, and the card or account switch that wakes it goes by this state.
    } else if (ev.stopReason === 'quota_exhausted') {
      const held = deps.codexFailover.hold(taskId, seat, ev.sessionId);
      const group = seat.model.backend === 'codex' ? deps.codexAccounts.groupOfSession(ev.sessionId) : undefined;
      const resetsAt = deps.gates.quotaResetsAt(seat.model.backend, group);
      const reason =
        held ??
        `${seat.model.backend} 额度已耗尽${resetsAt !== null ? `（预计 ${formatLocalDateTime(resetsAt, ev.at)} 恢复）` : ''}；不做跨后端自动回退，请等待重置或手动换人。`;
      store.tasks.updateSeat(taskId, seatId, { runtime: 'quota_blocked', statusReason: reason });
      const gateEv = held ? null : deps.gates.raiseQuotaBlockedInTx(taskId, seat, resetsAt, ev.at, worktreeSummary);
      if (gateEv) appendedEvents.push(gateEv);
      if (seat.role === 'lead' && !held) {
        notices.push({ level: 'warn', message: `@${seat.handle}：${reason}`, taskId });
      }
    } else if (ev.stopReason === 'interrupted') {
      store.tasks.updateSeat(taskId, seatId, { runtime: 'idle' });
    } else if (ev.stopReason === 'error') {
      const crashes = store.tasks.seatExt(taskId, seatId).crashCount + 1;
      store.tasks.updateSeatExt(taskId, seatId, { crashCount: crashes });
      const tr =
        turn?.lastError && classifyFailure(turn.lastError) === 'transient'
          ? transientReason(seat.model.backend, seat.model.modelId, turn.lastError)
          : null;
      if (!willRetry) {
        const reason = unknownDelivery
          ? '会话意外退出，消息处理结果未知，请重试。'
          : permanentReason
            ? permanentReason
            : tr
              ? `${tr}（已自动重试 ${crashes} 次）`
              : `连续失败 ${crashes} 次，已停止自动重试${turn?.lastError ? `：${turn.lastError.slice(0, 200)}` : ''}`;
        store.tasks.updateSeat(taskId, seatId, { runtime: 'failed', statusReason: reason });
        const reminder =
          turn && seat.role === 'member' ? memberStoppedReminder(ctx, seat, turn.startedAt, 'error', clipPayloadText(reason, 1024)) : null;
        if (reminder) appendedEvents.push(reminder);
        else notices.push({ level: tr || permanentReason ? 'warn' : 'error', message: `@${seat.handle} ${reason}`, taskId });
      } else {
        store.tasks.updateSeat(taskId, seatId, {
          runtime: 'idle',
          statusReason: tr
            ? `${tr}（自动重试第 ${crashes}/${deps.maxCrashRestarts} 次）`
            : `回合异常结束（第 ${crashes}/${deps.maxCrashRestarts} 次）`,
        });
      }
      scheduleErrorDrain = true;
    } else {
      store.tasks.updateSeatExt(taskId, seatId, { crashCount: 0 });
      store.tasks.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: null });
      if (turn && seat.role === 'member') {
        const reminder = memberStoppedReminder(ctx, seat, turn.startedAt, ev.stopReason, null);
        if (reminder) appendedEvents.push(reminder);
      }
      // A self-started turn was not woken by the arbitration, so it is not an ignored reminder.
      if (turn?.triggerSeqs.length && seat.role === 'lead') appendedEvents.push(...countArbitrationOverdue(ctx, taskId, turn.startedAt));
    }

    if (turn) {
      const { approvalSummary, approvalWriteFailed, summary } = persistTurnSummary(ctx, deps.ledger, turn, seat, ev, files);
      if (approvalSummary) appendedEvents.push(approvalSummary);
      if (approvalWriteFailed) notices.push({ level: 'warn', taskId, message: '自动审批摘要写入失败，回合结果已保存。' });
      turnSummary = summary;
    }
  });

  // Post-commit broadcasts (strictly outside SQLite transaction)
  if (emitSessionUpdate) emitSession(ctx, ev.sessionId);
  for (const event of appendedEvents) ctx.emit('board/appended', { event });
  if (ev.stopReason === 'quota_exhausted' && !ctx.isClosed()) {
    deps.gates.restoreQuotaRetries(taskId);
    deps.codexFailover.kick();
  }
  if (turnSummary) ctx.emit('turn/summary', { taskId, summary: turnSummary });
  emitSeat(ctx, taskId, seatId);
  for (const n of notices) ctx.emit('kernel/notice', n);
  if (ctx.isClosed()) return;

  if (scheduleErrorDrain) {
    queueMicrotask(() => {
      if (!ctx.isClosed()) {
        ctx.drainQueue();
        deps.checkStall(taskId);
      }
    });
    return;
  }
  void deps.checkForeignCommit(taskId, seat, turn?.kernelTurnId ?? null);
  ctx.drainQueue();
  deps.checkStall(taskId);
}
