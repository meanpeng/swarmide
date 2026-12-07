import { recordTurnRecall } from './turn-recall';
import {
  formatLocalDateTime,
  type BoardRecord, type BoardSeq, type EngineSession, type EngineSessionId,
  type NormEvent, type Seat, type SeatId, type TaskId,
} from '@swarmide/shared';
import { turnMetricsFor } from '../adapters/types';
import type { RecallTurnResult } from '../experience/service';
import { inputCacheUsage } from '../metrics/context';
import { AutoApprovalLedger } from './auto-approval-ledger';
import {
  emitSeat, emitSession, isLeadFullAccess, type ActiveTurnState, type OrchestratorContext, type SeatWorktreeSummary,
} from './context';
import { classifyFailure, contentPolicyReason, transientReason } from './failures';
import type { DecisionGates } from './gates';
import type { TurnFiles, TurnSummary } from '@swarmide/shared/v5';
import type { TurnStream } from './turn-stream';
import { buildTurnSummary } from './turn-summaries';

export type TurnEnd = Extract<NormEvent, { type: 'turn_end' }> & { sessionExited?: true };

export interface TurnFinalizeDeps {
  readonly ctx: OrchestratorContext;
  readonly turns: TurnStream;
  readonly gates: DecisionGates;
  readonly ledger: AutoApprovalLedger;
  readonly maxCrashRestarts: number;
  clearSteerLock(seatId: SeatId): void;
  checkStall(taskId: TaskId): void;
  touchSeatPlans?(taskId: TaskId): void;
  takePendingRecall(turn: ActiveTurnState): RecallTurnResult | undefined;
  hasLiveHandle(sessionId: EngineSessionId): boolean;
  checkForeignCommit(taskId: TaskId, seat: Seat): Promise<void>;
}

/** Persists the last turn fact and its summary inside the caller's transaction. */
export function persistTurnSummary(
  ctx: OrchestratorContext, ledger: AutoApprovalLedger, turn: ActiveTurnState, seat: Seat,
  end: Extract<NormEvent, { type: 'turn_end' }>, files: TurnFiles,
): { approvalSummary: BoardRecord | null; summary: TurnSummary } {
  const payload = ledger.take(turn, seat.handle);
  const approvalSummary = payload ? ctx.store.board.appendEvent({
    taskId: seat.taskId, kind: 'system', from: { kind: 'kernel' },
    body: AutoApprovalLedger.bodyOf(payload), payload, turnId: turn.turnId ?? end.turnId,
    kernelTurnId: turn.kernelTurnId, createdAt: ctx.now(),
  }) : null;
  const summary = buildTurnSummary(ctx.store, turn, end, files, ctx.now());
  ctx.store.turnSummaries.upsert(summary);
  return { approvalSummary, summary };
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
  deps.clearSteerLock(seatId);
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
      const cache = turn && turnMetricsFor(ctx.adapters[ev.backend]).inputCacheSource === 'turn_end' ? inputCacheUsage(ev.backend, ev.totals) : null;
      store.runtime.addSessionStats(ev.sessionId, ev.totals.inputTokens, ev.totals.outputTokens, cache);
      store.talent.addSegmentOutputTokens(taskId, seatId, turn?.segmentId ?? null, ev.totals.outputTokens);
      if (cache) emitSessionUpdate = true;
    }

    const contentBlocked = classifyFailure(turn?.lastError) === 'content_policy';
    const unknownDelivery = ev.sessionExited && !contentBlocked;
    const willRetry = ev.stopReason === 'error' && !unknownDelivery && !contentBlocked && store.tasks.seatExt(taskId, seatId).crashCount + 1 < deps.maxCrashRestarts;

    if (turn) {
      const st = unknownDelivery ? 'unknown_outcome' : ev.stopReason === 'quota_exhausted' ? 'failed' : ev.stopReason === 'error' ? (willRetry ? 'pending' : 'failed') : 'consumed';
      store.board.setDeliveryState(taskId, seatId, turn.deliveredSeqs, st, ev.at);
      if (st === 'consumed') {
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
      const finalMsg = deps.turns.appendFinalRecord(turn, seat, ev);
      if (finalMsg) appendedEvents.push(finalMsg);
    }

    if (ev.stopReason === 'quota_exhausted') {
      const resetsAt = deps.gates.quotaResetsAt(seat.model.backend);
      const reason = `${seat.model.backend} 额度已耗尽${resetsAt !== null ? `（预计 ${formatLocalDateTime(resetsAt, ev.at)} 恢复）` : ''}；不做跨后端自动回退，请等待重置或手动换人。`;
      store.tasks.updateSeat(taskId, seatId, { runtime: 'quota_blocked', statusReason: reason });
      const gateEv = deps.gates.raiseQuotaBlockedInTx(taskId, seat, resetsAt, ev.at, worktreeSummary);
      if (gateEv) appendedEvents.push(gateEv);
      if (seat.role === 'lead' || !isLeadFullAccess(store, taskId)) {
        notices.push({ level: 'warn', message: `@${seat.handle}：${reason}`, taskId });
      }
    } else if (ev.stopReason === 'interrupted') {
      store.tasks.updateSeat(taskId, seatId, { runtime: 'idle' });
    } else if (ev.stopReason === 'error') {
      const crashes = store.tasks.seatExt(taskId, seatId).crashCount + 1;
      store.tasks.updateSeatExt(taskId, seatId, { crashCount: crashes });
      const tr = turn?.lastError && classifyFailure(turn.lastError) === 'transient' ? transientReason(seat.model.backend, seat.model.modelId, turn.lastError) : null;
      if (!willRetry) {
        const reason = unknownDelivery ? '会话意外退出，消息处理结果未知，请重试。'
          : contentBlocked ? contentPolicyReason(turn!.lastError!) : tr ? `${tr}（已自动重试 ${crashes} 次）` : `连续失败 ${crashes} 次，已停止自动重试${turn?.lastError ? `：${turn.lastError.slice(0, 200)}` : ''}`;
        store.tasks.updateSeat(taskId, seatId, { runtime: 'failed', statusReason: reason });
        const task = store.tasks.getTask(taskId);
        if (task && seat.id !== task.leadSeatId && isLeadFullAccess(store, task.id)) {
          const failEv = store.board.appendEvent({
            taskId, kind: 'system', from: { kind: 'kernel' },
            body: `@${seat.handle} 执行失败：${reason}。请主控检查原因，选择 retry_seat、switch_model 或改派。`,
            payload: { type: 'member_failure', seatId: seat.id }, createdAt: ctx.now(),
          });
          store.board.insertDelivery(taskId, failEv.seq, task.leadSeatId, 'lead');
          appendedEvents.push(store.board.getEvent(taskId, failEv.seq)!);
        } else {
          notices.push({ level: tr || contentBlocked ? 'warn' : 'error', message: `@${seat.handle} ${reason}`, taskId });
        }
      } else {
        store.tasks.updateSeat(taskId, seatId, {
          runtime: 'idle',
          statusReason: tr ? `${tr}（自动重试第 ${crashes}/${deps.maxCrashRestarts} 次）` : `回合异常结束（第 ${crashes}/${deps.maxCrashRestarts} 次）`,
        });
      }
      scheduleErrorDrain = true;
    } else {
      store.tasks.updateSeatExt(taskId, seatId, { crashCount: 0 });
      store.tasks.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: null });
    }

    if (turn) {
      const { approvalSummary, summary } = persistTurnSummary(ctx, deps.ledger, turn, seat, ev, files);
      if (approvalSummary) appendedEvents.push(approvalSummary);
      turnSummary = summary;
    }
  });

  // Post-commit broadcasts (strictly outside SQLite transaction)
  if (emitSessionUpdate) emitSession(ctx, ev.sessionId);
  for (const event of appendedEvents) ctx.emit('board/appended', { event });
  if (turnSummary) ctx.emit('turn/summary', { taskId, summary: turnSummary });
  emitSeat(ctx, taskId, seatId);
  deps.touchSeatPlans?.(taskId);
  for (const n of notices) ctx.emit('kernel/notice', n);
  if (ctx.isClosed()) return;

  if (scheduleErrorDrain) {
    queueMicrotask(() => {
      if (!ctx.isClosed()) { ctx.drainQueue(); deps.checkStall(taskId); }
    });
    return;
  }
  void deps.checkForeignCommit(taskId, seat);
  ctx.drainQueue();
  deps.checkStall(taskId);
}
