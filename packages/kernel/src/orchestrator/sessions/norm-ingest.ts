import { isEngineEvent, type BoardSeq, type NormEvent, type TaskId } from '@swarmide/shared';
import type { AdapterControl } from '../../adapters/types';
import { contextUsage, inputCacheUsage } from '../../metrics/context';
import type { ApprovalDesk } from '../approvals';
import type { AutoApprovalLedger } from '../auto-approval-ledger';
import { deriveTitle, emitSession, emitTask, type OrchestratorContext } from '../context';
import { classifyFailure } from '../turns/failures';
import type { SeatPlans } from '../seat-plans';
import type { SessionLifecycle } from './session-lifecycle';
import type { TurnRunner } from '../turns/turn-runner';
import type { TurnStream } from '../turns/turn-stream';

interface NormIngestDeps {
  readonly turns: TurnStream;
  readonly ledger: AutoApprovalLedger;
  readonly approvals: ApprovalDesk;
  readonly seatPlans?: SeatPlans;
  checkStall(taskId: TaskId): void;
}

export class NormIngest {
  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: NormIngestDeps,
    private readonly sessions: SessionLifecycle,
    private readonly runner: TurnRunner,
  ) {}

  onAdapterControl(ctrl: AdapterControl): void {
    const ref = this.sessions.seatRef(ctrl.sessionId);
    if (!ref) return;
    if (ctrl.type === 'write_lock') {
      this.ctx.store.tasks.updateSeatExt(ref.taskId, ref.seatId, { frozenReason: ctrl.frozen ? ctrl.reason : null });
      if (ctrl.frozen)
        this.ctx.emit('kernel/notice', {
          level: 'warn',
          message: `@${this.ctx.store.tasks.getSeat(ref.taskId, ref.seatId)?.handle ?? ref.seatId} 工作树写锁已冻结（${ctrl.reason}）。`,
          taskId: ref.taskId,
        });
      else this.ctx.drainQueue();
    } else if (ctrl.type === 'background') {
      this.sessions.setBackgroundTasks(ctrl.sessionId, ctrl.running);
      if (ctrl.running === 0) this.deps.checkStall(ref.taskId);
    }
  }

  onNormEvent(ev: NormEvent): void {
    if (this.ctx.isClosed() || this.sessions.hasClosingSession(ev.sessionId)) return;
    const ref = this.sessions.seatRef(ev.sessionId);
    if (!ref) return;
    const { store } = this.ctx;
    if (ev.type === 'turn_started') {
      this.deps.turns.bindTurnId(ref.seatId, ev.sessionId, ev.turnId);
    }
    if (ev.type === 'turn_end') {
      if (this.deps.turns.isStaleTurnEvent(ref.seatId, ev)) {
        this.runner.notifyCancelledTurnEnded(ref.seatId, ev);
        return;
      }
      this.deps.turns.closeOpenItemsForSession(ref.seatId, ev.sessionId, ev.at, ev.turnId);
      this.deps.turns.markTurnEnded(ev.sessionId, ev.turnId);
    } else if (ev.type === 'session_closed') {
      this.deps.turns.closeOpenItemsForSession(ref.seatId, ev.sessionId, ev.at);
    }
    if (isEngineEvent(ev)) {
      this.ctx.emit('engine/event', { taskId: ref.taskId, seatId: ref.seatId, event: ev });
    }
    const rate = this.sessions.updateRate(ev);
    if (rate && ev.type !== 'turn_end') {
      store.runtime.updateSession(ev.sessionId, { rate });
      emitSession(this.ctx, ev.sessionId);
    }
    const turn = this.deps.turns.get(ref.seatId);
    const matchesActive =
      turn !== undefined &&
      (ev.type === 'turn_end' ? this.deps.turns.matchesTurnIdentity(turn, ev) : this.deps.turns.matchesTurn(turn, ev));
    const contentBlocked = matchesActive && classifyFailure(turn.lastError) === 'content_policy';
    // Some adapters follow a policy error with a generic "turn failed" event.
    if (ev.type !== 'error' || !contentBlocked) this.deps.turns.applyEvent(ref.seatId, ev);
    if (
      ev.type === 'text_delta' ||
      ev.type === 'thought_delta' ||
      ev.type === 'message' ||
      ev.type === 'tool_call' ||
      ev.type === 'approval_request'
    ) {
      const activeTurn = this.deps.turns.get(ref.seatId);
      if (activeTurn && this.deps.turns.matchesTurn(activeTurn, ev)) this.runner.commitPendingRecall(activeTurn, ev.sessionId);
    }

    switch (ev.type) {
      case 'session_ready':
        store.runtime.transferNativeId(ev.backend, ev.nativeId, ev.sessionId);
        store.runtime.updateSession(ev.sessionId, { state: 'ready' });
        emitSession(this.ctx, ev.sessionId);
        break;
      case 'usage': {
        const sess = store.runtime.getSession(ev.sessionId);
        if (!sess) break;
        const modelId = ev.modelId ?? sess.model.modelId,
          inc = ev.context;
        if (inc.windowTokens !== null && inc.windowProvenance === 'reported')
          store.runtime.recordModelContextWindow(sess.backend, modelId, inc.windowTokens, 'usage', ev.at);
        const inputCache = ev.sessionTotals ? inputCacheUsage(ev.backend, ev.sessionTotals) : null;
        if (modelId !== sess.model.modelId) {
          if (inputCache) {
            store.runtime.updateSession(ev.sessionId, { inputCache });
            this.ctx.emit('session/updated', { session: { ...sess, inputCache } });
          }
          break;
        }
        const prev = sess.context;
        const cached = inc.windowTokens === null && !prev?.windowTokens ? store.runtime.modelContextWindow(sess.backend, modelId) : null;
        const context = contextUsage(
          inc.usedTokens,
          inc.windowTokens ?? prev?.windowTokens ?? cached,
          inc.usedProvenance,
          inc.windowTokens !== null ? inc.windowProvenance : prev?.windowTokens ? prev.windowProvenance : 'estimated',
          inc.updatedAt,
        );
        const patch = { context, ...(inputCache ? { inputCache } : {}) };
        store.runtime.updateSession(ev.sessionId, patch);
        this.ctx.emit('session/updated', { session: { ...sess, ...patch } });
        break;
      }
      case 'quota':
        store.runtime.insertQuota(ev.snapshot);
        this.ctx.emit('quota/updated', { snapshot: ev.snapshot });
        break;
      case 'title': {
        const task = store.tasks.getTask(ref.taskId),
          seat = store.tasks.getSeat(ref.taskId, ref.seatId);
        const nextTitle = ev.title.replace(/\s+/g, ' ').trim().slice(0, 60);
        if (!task || !seat || seat.role !== 'lead' || !nextTitle) break;
        const firstUser = store.board.getEvent(ref.taskId, 1 as BoardSeq);
        const fallbackTitle = firstUser?.kind === 'user_message' ? deriveTitle(firstUser.body) : null;
        if (task.title === '新任务' || (fallbackTitle !== null && task.title === fallbackTitle)) {
          store.tasks.updateTask(ref.taskId, { title: nextTitle }, ev.at);
          emitTask(this.ctx, ref.taskId);
        }
        break;
      }
      case 'tool_call':
        if (matchesActive && ev.kind === 'execute') {
          const cmd = (ev.input as { command?: unknown } | null)?.command;
          this.deps.ledger.onShellCall(turn, ev.toolCallId, typeof cmd === 'string' ? cmd : null);
        }
        break;
      case 'tool_update':
        if (matchesActive) this.deps.ledger.onToolFinished(turn, ev.toolCallId, ev.status, ev.error);
        break;
      case 'plan':
        this.deps.seatPlans?.onPlanEvent(ref.taskId, ref.seatId, ev.entries, ev.clear);
        break;
      case 'approval_request':
        if (matchesActive) this.deps.ledger.onApprovalRequest(turn, ev.toolCallId);
        this.deps.approvals.handleRequest(ref.taskId, ref.seatId, ev, matchesActive ? turn : undefined);
        break;
      case 'turn_end':
        this.runner.handleTurnEnd(ref.taskId, ref.seatId, contentBlocked ? { ...ev, stopReason: 'error' } : ev, rate);
        break;
      case 'session_closed':
        this.sessions.markExited(ev);
        this.runner.handleSessionExit(ref.taskId, ref.seatId, ev);
        break;
    }
  }
}
