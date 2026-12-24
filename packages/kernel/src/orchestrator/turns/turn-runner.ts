import type { SteerRequests } from '../mailbox/steer-requests';
import { recordTurnRecall } from './turn-recall';
import {
  clipPayloadText,
  type ContextPaths,
  type EngineSession,
  type EngineSessionId,
  type NormEvent,
  type Seat,
  type SeatId,
  type TaskId,
  type TurnFiles,
} from '@swarmide/shared';
import type { ExperienceService, RecallTurnResult } from '../../experience/service';
import type { AutoApprovalLedger } from '../auto-approval-ledger';
import type { TurnCheckpoints } from './checkpoints';
import {
  emitSeat,
  hasSeatWorktreeDir,
  notifyLeadSystem,
  summarizeSeatWorktree,
  type ActiveTurnState,
  type OrchestratorContext,
  type SeatWorktreeSummary,
} from '../context';
import { classifyFailure, permanentFailureReason, transientReason } from './failures';
import { recordHostInterruptBarrier } from '../sessions/host-interrupt-barriers';
import type { DecisionGates } from '../gates';
import type { CodexAccounts } from '../sessions/codex-accounts';
import type { CodexFailover } from '../sessions/codex-failover';
import { contractUpdate, formatMailboxBatch } from '../prompts';
import type { SessionLifecycle } from '../sessions/session-lifecycle';
import { finalizeTurnEndAtomic, persistTurnSummary, type TurnEnd } from './turn-finalizer';
import { TurnFileObserver } from './turn-files';
import type { TurnStream } from './turn-stream';
import type { WorktreeFlow } from '../worktree-flow';

interface TurnRunnerDeps {
  readonly turns: TurnStream;
  readonly checkpoints: TurnCheckpoints;
  readonly gates: DecisionGates;
  readonly codexAccounts: CodexAccounts;
  readonly codexFailover: CodexFailover;
  readonly wtFlow: WorktreeFlow;
  readonly ledger: AutoApprovalLedger;
  readonly experience: ExperienceService;
  readonly maxCrashRestarts: number;
  readonly steer: SteerRequests;
  checkStall(taskId: TaskId): void;
}

const NO_FILES: TurnFiles = { status: 'unavailable', reason: 'no_checkpoint' };

export class TurnRunner {
  private readonly turnFinishes = new Map<SeatId, Promise<void>>();
  /** 被取消但 adapter.send 尚未确认/中断收口的回合：收口前该岗位不得重用同一会话开新回合。 */
  private readonly cancelledLaunches = new Map<SeatId, { turn: ActiveTurnState; ended: boolean; onEnded?: () => void }>();
  /** Seats explicitly stopped by the user (`session/interrupt`); prevents an immediate shutdown from marking them `host_shutdown`. */
  private readonly userInterrupted = new Set<SeatId>();
  private readonly pendingRecalls = new WeakMap<ActiveTurnState, RecallTurnResult>();
  private readonly turnFiles: TurnFileObserver;

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: TurnRunnerDeps,
    private readonly sessions: SessionLifecycle,
  ) {
    this.turnFiles = new TurnFileObserver(ctx);
  }

  finishing(seatId: SeatId): Promise<void> | undefined {
    return this.turnFinishes.get(seatId);
  }
  async settleFinishes(): Promise<void> {
    await Promise.allSettled(this.turnFinishes.values());
  }

  private notifyLeadOfMemberFailure(seat: Seat, reason: string): boolean {
    const task = this.ctx.store.tasks.getTask(seat.taskId);
    if (!task || seat.id === task.leadSeatId) return false;
    const open = this.ctx.store.workflow
      .assignmentsOf(task.id, seat.id)
      .filter((a) => a.state === 'working' || a.state === 'changes_requested');
    notifyLeadSystem(
      this.ctx,
      task.id,
      task.leadSeatId,
      `@${seat.handle} 回合未能启动：${reason}。${open.length ? `名下派工单 ${open.map((a) => a.id).join('、')} 仍未交付。` : ''}请主控决定换模型（switch_model）或改派。`,
      {
        payload: {
          type: 'member_stopped',
          seatId: seat.id,
          assignmentIds: open.map((a) => a.id),
          stopReason: 'launch_failed',
          reason: clipPayloadText(reason, 1024),
          pendingCommandRequests: 0,
        },
      },
    );
    return true;
  }

  markUserInterrupted(seatId: SeatId): void {
    this.userInterrupted.add(seatId);
  }

  markHostShutdown(turn: ActiveTurnState): void {
    const { store } = this.ctx;
    const { taskId, seatId, deliveredSeqs } = turn;
    this.pendingRecalls.delete(turn);
    const stoppedByUser = this.userInterrupted.delete(seatId);
    store.tx(() => {
      store.board.setDeliveryState(taskId, seatId, deliveredSeqs, 'unknown_outcome', this.ctx.now());
      store.tasks.updateSeat(taskId, seatId, { runtime: 'idle', statusReason: stoppedByUser ? null : 'host_shutdown' });
      if (!stoppedByUser) recordHostInterruptBarrier(store, taskId, seatId);
    });
    emitSeat(this.ctx, taskId, seatId);
  }

  private async buildTurnExperienceRecall(
    seat: Seat,
    sessionId: EngineSessionId,
    deliveredSeqs: readonly number[],
  ): Promise<RecallTurnResult | null> {
    const task = this.ctx.store.tasks.getTask(seat.taskId);
    if (!task?.projectDir) return null;
    const triggerEvents = this.ctx.store.board
      .eventsBySeqs(seat.taskId, [...deliveredSeqs])
      .filter(
        (e) =>
          e.kind === 'user_message' ||
          e.kind === 'review_request' ||
          (e.kind === 'handoff' && (e.payload as { type?: string } | null)?.type === 'assign'),
      );
    if (!triggerEvents.length) return null;
    const textParts: string[] = [],
      extraPaths: string[] = [];
    for (const ev of triggerEvents) {
      if (ev.body) textParts.push(ev.body);
      const payload = ev.payload as {
        ownedPaths?: ContextPaths;
        changedPaths?: ContextPaths;
        attachments?: Array<{ relativePath?: unknown }>;
      } | null;
      extraPaths.push(...(payload?.changedPaths?.paths ?? payload?.ownedPaths?.paths ?? []));
      for (const att of Array.isArray(payload?.attachments) ? payload.attachments : []) {
        if (typeof att?.relativePath === 'string' && att.relativePath.trim()) extraPaths.push(att.relativePath.trim());
      }
    }
    return this.deps.experience.recallForTurn({
      task,
      seat: this.ctx.store.tasks.getSeat(seat.taskId, seat.id) ?? seat,
      sessionId,
      text: textParts.join('\n'),
      paths: extraPaths,
      autoCommit: false,
    });
  }

  hasCancelledLaunch(seatId: SeatId): boolean {
    return this.cancelledLaunches.has(seatId);
  }

  /** 取消了 launchState 为 sending 的回合后调用：阻止同一岗位在旧 send 收口前重用该会话。 */
  holdCancelledLaunch(turn: ActiveTurnState): void {
    if (turn.launchState === 'sending') this.cancelledLaunches.set(turn.seatId, { turn, ended: false });
  }

  private releaseCancelledLaunch(turn: ActiveTurnState): void {
    if (this.cancelledLaunches.get(turn.seatId)?.turn !== turn) return;
    this.cancelledLaunches.delete(turn.seatId);
    if (!this.ctx.isClosed()) this.ctx.drainQueue();
  }

  async executeTurn(seat: Seat, turnState: ActiveTurnState): Promise<void> {
    const { store } = this.ctx;
    this.userInterrupted.delete(seat.id);
    try {
      if (this.deps.wtFlow.needsLeadWorktree(seat) && seat.currentSessionId) {
        await this.sessions.dropSeatSession(seat, turnState);
        if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState)) return;
      }
      const ready = this.deps.wtFlow.needsPreparation(seat) ? await this.deps.wtFlow.prepareSeat(seat) : seat;
      if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState)) return;
      let { handle, relayContext } = await this.sessions.ensureHandle(ready, turnState);
      while (this.deps.turns.isCurrent(seat.id, turnState)) {
        const current = store.tasks.getSeat(seat.taskId, seat.id);
        if (!current || this.sessions.sessionPermissionsMatch(current, handle.sessionId)) break;
        ({ handle, relayContext } = await this.sessions.ensureHandle(current, turnState));
      }
      if (this.ctx.isClosed()) return;
      if (!this.deps.turns.isCurrent(seat.id, turnState)) {
        if (store.tasks.getTask(seat.taskId)?.status === 'archived')
          await this.sessions.dropSeatSession(store.tasks.getSeat(seat.taskId, seat.id)!);
        return;
      }
      turnState.sessionId = handle.sessionId;
      const capture = this.deps.checkpoints.captureBefore(turnState, ready);
      if (capture) {
        await capture;
        if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState)) return;
      }
      if (turnState.checkpoint) {
        await this.turnFiles.recordBaseline(turnState, ready);
        if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState)) return;
      }
      const batch = formatMailboxBatch(store, seat.taskId, turnState.deliveredSeqs, seat.role === 'lead');
      const recall = await this.buildTurnExperienceRecall(ready, handle.sessionId, turnState.deliveredSeqs);
      if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState)) return;
      const update = contractUpdate(handle, store.tasks.getTask(seat.taskId)?.contract ?? null);
      if (update) turnState.contractUpdate = update;
      const worktreeNotice = this.deps.wtFlow.leadWorktreeNotice(ready);
      const environment = this.deps.wtFlow.environments.notice(ready);
      const interruptedNotice = turnState.interruptedUnknownSeqs?.length
        ? `[上次中断提示] 此前消息（${turnState.interruptedUnknownSeqs.map((s) => `#${s}`).join('、')}）因应用重启中断、执行结果未知，本次不会自动重跑；请先按需核对当前状态，再处理下方新消息。`
        : null;
      const turnText = [relayContext, update?.text, worktreeNotice?.text, environment?.text, interruptedNotice, batch.text, recall?.text]
        .filter(Boolean)
        .join('\n\n');
      if (recall) this.pendingRecalls.set(turnState, recall);
      turnState.launchState = 'sending';
      const turnId = await this.ctx.adapters[seat.model.backend].send(handle, {
        text: turnText,
        images: batch.images.length ? batch.images : undefined,
      });
      turnState.launchState = 'sent';
      turnState.turnId = turnId;
      worktreeNotice?.delivered();
      environment?.delivered();
      // 发送期间回合被取消（用户关闭提问暂停任务）：确认启动后补发中断，避免模型在暂停状态继续执行。
      if (turnState.cancelled) {
        await this.sessions.interruptHandle(handle.sessionId).catch(() => false);
        // 等旧回合的 turn_end 收口（带超时兜底），再放开该岗位，避免旧结束事件误伤新回合。
        const held = this.cancelledLaunches.get(seat.id);
        if (held?.turn === turnState && !held.ended) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5_000).unref();
            held.onEnded = () => {
              clearTimeout(timer);
              resolve();
            };
          });
        }
      }
    } catch (err) {
      this.pendingRecalls.delete(turnState);
      if (this.ctx.isClosed() || !this.deps.turns.isCurrent(seat.id, turnState) || this.turnFinishes.has(seat.id)) return;
      if (turnState.checkpoint || turnState.launchState === 'sending') {
        try {
          await this.finishClosedTurn(turnState, seat, 'error');
        } catch (error) {
          console.error('回合启动失败后的收口写入失败', error);
          this.ctx.emit('kernel/notice', { taskId: seat.taskId, level: 'error', message: '无法保存回合结束记录。' });
        }
      }
      if (this.ctx.isClosed() || !this.deps.turns.cancelIfCurrent(seat.id, turnState)) return;
      const msg =
        classifyFailure(turnState.lastError) === 'content_policy' ? turnState.lastError! : err instanceof Error ? err.message : String(err);
      const cls = classifyFailure(msg);
      const statusReason =
        permanentFailureReason(seat.model.backend, msg) ??
        (cls === 'transient' ? transientReason(seat.model.backend, seat.model.modelId, msg) : msg);
      store.board.setDeliveryState(seat.taskId, seat.id, turnState.deliveredSeqs, 'failed', this.ctx.now());
      if (store.tasks.getSeat(seat.taskId, seat.id)?.lifecycle === 'failed_provisioning') {
        this.notifyLeadOfMemberFailure(seat, statusReason);
        this.ctx.drainQueue();
        return;
      }
      const held = store.tx(() => {
        const switching = cls === 'quota' ? this.deps.codexFailover.hold(seat.taskId, seat, turnState.sessionId) : null;
        store.tasks.updateSeat(seat.taskId, seat.id, {
          runtime: cls === 'quota' ? 'quota_blocked' : 'failed',
          statusReason: switching ?? statusReason,
        });
        return switching !== null;
      });
      this.ctx.emit('seat/updated', { seat: store.tasks.getSeat(seat.taskId, seat.id)! });
      if (held) {
        this.deps.codexFailover.kick();
        this.ctx.drainQueue();
        return;
      }
      if (cls === 'quota')
        this.deps.gates.raiseQuotaBlocked(
          seat.taskId,
          seat,
          this.deps.gates.quotaResetsAt(
            seat.model.backend,
            seat.model.backend === 'codex' ? this.deps.codexAccounts.groupOfSession(turnState.sessionId) : undefined,
          ),
          this.ctx.now(),
          await summarizeSeatWorktree(store, seat.taskId, seat.id),
        );
      const delegated = cls === 'quota' ? seat.role === 'member' : this.notifyLeadOfMemberFailure(seat, statusReason);
      if (!delegated)
        this.ctx.emit('kernel/notice', {
          level: cls === 'other' ? 'error' : 'warn',
          taskId: seat.taskId,
          message:
            cls === 'quota'
              ? `@${seat.handle}（${seat.model.backend}）额度耗尽：${msg}（不做跨后端回退，请等待重置或手动换人）`
              : `@${seat.handle} 回合启动失败：${statusReason}`,
        });
      this.ctx.drainQueue();
    } finally {
      this.releaseCancelledLaunch(turnState);
    }
  }

  commitPendingRecall(turn: ActiveTurnState, sessionId: EngineSessionId): void {
    const pendingRecall = this.pendingRecalls.get(turn);
    if (!pendingRecall) return;
    this.pendingRecalls.delete(turn);
    try {
      const event = recordTurnRecall(this.ctx, turn, pendingRecall, this.sessions.hasHandle(sessionId));
      if (event) this.ctx.emit('board/appended', { event });
    } catch {
      this.ctx.emit('kernel/notice', { level: 'warn', message: '经验召回记录写入失败，已继续执行回合。', taskId: turn.taskId });
    }
  }

  notifyCancelledTurnEnded(seatId: SeatId, ev: Extract<NormEvent, { type: 'turn_end' }>): void {
    const held = this.cancelledLaunches.get(seatId);
    if (
      held &&
      held.turn.sessionId === ev.sessionId &&
      (held.turn.turnId === null || ev.turnId === null || held.turn.turnId === ev.turnId)
    ) {
      held.ended = true;
      held.onEnded?.();
    }
  }

  handleSessionExit(taskId: TaskId, seatId: SeatId, ev: Extract<NormEvent, { type: 'session_closed' }>): void {
    const turn = this.deps.turns.get(seatId);
    if (!turn || turn.sessionId !== ev.sessionId || turn.launchState === 'preparing') return;
    // The adapter can exit before it has a native turn id and emit no turn_end.
    this.handleTurnEnd(taskId, seatId, {
      ...ev,
      type: 'turn_end',
      turnId: turn.turnId,
      stopReason: 'error',
      totals: null,
      durationMs: null,
      sessionExited: true,
    });
  }

  handleTurnEnd(taskId: TaskId, seatId: SeatId, ev: TurnEnd, rate: EngineSession['rate'] = null): void {
    this.notifyCancelledTurnEnded(seatId, ev);
    const turn = this.deps.turns.get(seatId);
    if (this.turnFinishes.has(seatId) || (turn && !this.deps.turns.matchesTurnIdentity(turn, ev))) return;
    const seat = this.ctx.store.tasks.getSeat(taskId, seatId);
    // No turn of the seat's own (a compaction): settled here and now. Waiting for anything would let the next turn begin,
    // and this end would then take that turn, its mail and the seat's state; its own end would be dropped meanwhile.
    if (!turn) return this.finalizeTurnEnd(taskId, seatId, ev, null, rate);
    const steer = this.deps.steer.get(seatId);
    const capture = () => (seat ? this.deps.checkpoints.captureAfter(turn, seat) : undefined);
    const basePending = steer ? steer.then(capture) : capture();
    const observeFiles = (): TurnFiles | Promise<TurnFiles> => (seat ? this.turnFiles.observe(turn, seat) : NO_FILES);
    const needsWtSummary = ev.stopReason === 'quota_exhausted' && hasSeatWorktreeDir(this.ctx.store, taskId, seatId);
    const files = basePending ? basePending.then(observeFiles) : observeFiles();
    if (!(files instanceof Promise) && !needsWtSummary) {
      this.finalizeTurnEnd(taskId, seatId, ev, null, rate, false, files);
      return;
    }
    const loadSummary = () => (needsWtSummary ? summarizeSeatWorktree(this.ctx.store, taskId, seatId) : Promise.resolve(null));
    const pending = Promise.resolve(files).then(async (observed) => ({ observed, wtSummary: await loadSummary() }));
    const finish = pending.then(({ observed, wtSummary }) => {
      this.turnFinishes.delete(seatId);
      if (this.deps.turns.isCurrent(seatId, turn)) this.finalizeTurnEnd(taskId, seatId, ev, wtSummary, rate, true, observed);
    });
    this.turnFinishes.set(seatId, finish);
    void finish.catch(() => this.ctx.emit('kernel/notice', { taskId, level: 'error', message: '无法保存回合结束记录。' }));
  }

  finishClosedTurn(turn: ActiveTurnState, seat: Seat, stopReason: 'interrupted' | 'error'): Promise<void> {
    const pending = this.turnFinishes.get(seat.id);
    if (pending) return pending;
    const finish = Promise.resolve(this.deps.checkpoints.captureAfter(turn, seat))
      .then(() => this.turnFiles.observe(turn, seat))
      .then((files) => {
        const end = {
          type: 'turn_end' as const,
          sessionId: turn.sessionId,
          backend: turn.backend,
          turnId: turn.turnId,
          stopReason,
          at: this.ctx.now(),
          totals: null,
          durationMs: null,
        };
        const { records, approvalSummary, approvalWriteFailed, summary } = this.ctx.store.tx(() => {
          const records = this.deps.turns.appendFinalRecords(turn, seat, end);
          return { records, ...persistTurnSummary(this.ctx, this.deps.ledger, turn, seat, end, files) };
        });
        for (const event of records) this.ctx.emit('board/appended', { event });
        if (approvalSummary) this.ctx.emit('board/appended', { event: approvalSummary });
        this.ctx.emit('turn/summary', { taskId: turn.taskId, summary });
        if (approvalWriteFailed)
          this.ctx.emit('kernel/notice', {
            taskId: turn.taskId,
            level: 'warn',
            message: '自动审批摘要写入失败，回合结果已保存。',
          });
      })
      .finally(() => this.turnFinishes.delete(seat.id));
    this.turnFinishes.set(seat.id, finish);
    return finish;
  }

  private finalizeTurnEnd(
    taskId: TaskId,
    seatId: SeatId,
    ev: TurnEnd,
    worktreeSummary: SeatWorktreeSummary | null,
    rate: EngineSession['rate'] = null,
    allowDuringShutdown = false,
    files: TurnFiles = NO_FILES,
  ): void {
    this.userInterrupted.delete(seatId);
    finalizeTurnEndAtomic(
      {
        ctx: this.ctx,
        turns: this.deps.turns,
        gates: this.deps.gates,
        codexAccounts: this.deps.codexAccounts,
        codexFailover: this.deps.codexFailover,
        ledger: this.deps.ledger,
        maxCrashRestarts: this.deps.maxCrashRestarts,
        steer: this.deps.steer,
        checkStall: (tid) => this.deps.checkStall(tid),
        takePendingRecall: (t) => {
          const r = this.pendingRecalls.get(t);
          if (r) this.pendingRecalls.delete(t);
          return r;
        },
        hasLiveHandle: (sid) => this.sessions.hasHandle(sid),
        dropSeatSession: (s) => this.sessions.dropSeatSession(s),
        checkForeignCommit: (tid, s, id) => this.checkForeignCommit(tid, s, id),
      },
      taskId,
      seatId,
      ev,
      worktreeSummary,
      rate,
      allowDuringShutdown,
      files,
    );
  }

  private async checkForeignCommit(taskId: TaskId, seat: Seat, kernelTurnId: string | null): Promise<void> {
    try {
      const moved = await this.ctx.worktrees.detectForeignCommit(taskId, seat.id);
      if (!moved) return;
      const message = `@${seat.handle} 私自执行了 git commit（HEAD ${moved.from.slice(0, 7)} → ${moved.to.slice(0, 7)}）。内核会在交付时代提交，不会自动回滚；请检查该提交是否符合预期。`;
      this.ctx.emit('kernel/notice', { level: 'warn', message, taskId });
      this.ctx.emit('board/appended', {
        event: this.ctx.store.board.appendEvent({
          taskId,
          kind: 'system',
          from: { kind: 'kernel' },
          body: message,
          kernelTurnId,
          payload: { type: 'foreign_commit', seatId: seat.id, from: moved.from, to: moved.to },
          createdAt: this.ctx.now(),
        }),
      });
    } catch (error) {
      console.error('无法检查或记录成员私自提交', error);
    }
  }
}
