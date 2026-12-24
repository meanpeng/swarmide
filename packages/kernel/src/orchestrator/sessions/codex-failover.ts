import { formatLocalDateTime, type EngineSessionId, type Seat, type SeatId, type Task, type TaskId } from '@swarmide/shared';
import { KeyedMutex } from '../../util/emitter';
import { emitSeat, summarizeSeatWorktree, type OrchestratorContext, type SeatWorktreeSummary } from '../context';
import type { DecisionGates } from '../gates';
import { currentOf, resetsWithin, type BlockedSeat, type StoredCodexAccount } from './codex-account-state';
import type { CodexAccounts } from './codex-accounts';

interface CodexFailoverDeps {
  readonly accounts: CodexAccounts;
  readonly gates: DecisionGates;
  retrySeat(taskId: TaskId, seatId: SeatId, opts: { mode: 'auto'; drain: false }): Promise<unknown>;
}

/**
 * Moves seats that ran out of Codex quota to another account and lets them go on in their own session.
 *
 * A stopped seat is stored as blocked in the transaction that ends its turn, and stays stored until it was retried or
 * got a decision card. `process` is the only consumer and runs one at a time, so however many seats stop together the
 * account changes once: whoever stopped on an account that is no longer current is simply retried. Every change marks
 * the account left behind as spent, so a round of changes ends when no account is left.
 */
export class CodexFailover {
  private readonly lock = new KeyedMutex();

  constructor(
    private readonly ctx: OrchestratorContext,
    private readonly deps: CodexFailoverDeps,
  ) {
    deps.accounts.onAvailable = (reason) => this.retryBlocked(reason === 'chosen');
  }

  /**
   * Called inside the transaction that blocks the seat. Returns the seat's status reason when an account switch takes
   * over, or null when the ordinary quota decision applies.
   */
  hold(taskId: TaskId, seat: Seat, sessionId: EngineSessionId | null): string | null {
    const { accounts } = this.deps;
    const task = this.ctx.store.tasks.getTask(taskId);
    if (seat.model.backend !== 'codex' || (task?.status !== 'active' && task?.status !== 'paused')) return null;
    const home = accounts.homeOf(sessionId);
    if (!accounts.canSwitchFrom(home)) return null;
    this.enqueue([{ taskId, seatId: seat.id, home }]);
    const number = accounts.accountOn(home)?.number;
    const next = task.status === 'paused' ? '任务恢复后自动换账号继续。' : '正在换到其他账号，稍后自动继续。';
    return `Codex ${number ? `账号 ${number} ` : ''}额度用完，${next}`;
  }

  private enqueue(seats: BlockedSeat[]): void {
    this.deps.accounts.changeQuietly((s) => {
      s.blocked = [...s.blocked.filter((b) => !seats.some((x) => x.seatId === b.seatId)), ...seats];
    });
  }
  private forget(seatIds: readonly SeatId[]): void {
    if (seatIds.length)
      this.deps.accounts.changeQuietly((s) => {
        s.blocked = s.blocked.filter((b) => !seatIds.includes(b.seatId));
      });
  }

  /** A task that is active again may hold seats waiting for an account, or for a reset that passed while it was paused. */
  onTaskUpdated({ id, status }: Pick<Task, 'id' | 'status'>): void {
    if (status !== 'active' || this.ctx.isClosed()) return;
    this.deps.gates.restoreQuotaRetries(id);
    this.kick();
  }

  /** Works off the blocked seats. Safe to call at any time; does nothing when there are none. */
  kick(): void {
    if (this.ctx.isClosed() || !this.deps.accounts.state().blocked.length) return;
    void this.lock.run('codex', () => this.process()).catch((err: unknown) => console.error('Codex 账号切换失败', err));
  }

  /** The seat still waits for this and may go on now. Seats that were dismissed, retried or moved to another model do not. */
  private due(): BlockedSeat[] {
    const { store } = this.ctx;
    const gone: SeatId[] = [];
    const due = this.deps.accounts.state().blocked.filter(({ taskId, seatId }) => {
      const task = store.tasks.getTask(taskId);
      const seat = store.tasks.getSeat(taskId, seatId);
      const waits = seat?.lifecycle === 'active' && seat.runtime === 'quota_blocked' && seat.model.backend === 'codex';
      if (!waits || (task?.status !== 'active' && task?.status !== 'paused')) gone.push(seatId);
      else return task.status === 'active';
      return false;
    });
    this.forget(gone);
    return due;
  }

  private async process(): Promise<void> {
    const { accounts } = this.deps;
    let from: StoredCodexAccount | null = null;
    while (!this.ctx.isClosed()) {
      const due = this.due();
      if (!due.length) return;
      const state = accounts.state();
      const current = currentOf(state);
      const elsewhere = due.filter((b) => b.home !== current.home);
      if (elsewhere.length) {
        await this.resume(elsewhere, current, from);
        continue;
      }
      const startedAt = this.ctx.now();
      let next: StoredCodexAccount | null = null;
      if (state.autoSwitch) {
        await accounts.markCurrentSpent();
        next = await accounts.findNext();
      }
      const worktrees = new Map<SeatId, SeatWorktreeSummary | null>();
      if (!next) for (const b of due) worktrees.set(b.seatId, await summarizeSeatWorktree(this.ctx.store, b.taskId, b.seatId));
      if (this.ctx.isClosed()) return;
      if (next) {
        // Not switched: the user changed the setting or the accounts meanwhile, so look again.
        if (accounts.switchFrom(current.id, next.id)) from = current;
        continue;
      }
      if (currentOf(accounts.state()).home !== current.home) continue;
      // An account may have recovered while the others were read, even one whose reset was only learned meanwhile. A
      // card would not count it any more, so look again; each reset passes once, so this ends.
      const now = this.ctx.now();
      const recovered = state.autoSwitch ? resetsWithin(accounts.state(), startedAt, now).map((r) => r.id) : [];
      if (recovered.includes(current.id)) await this.resume(due, current, null);
      else if (!recovered.length) this.giveUp(due, worktrees, now);
    }
  }

  private async resume(seats: BlockedSeat[], to: StoredCodexAccount, from: StoredCodexAccount | null): Promise<void> {
    const { accounts } = this.deps;
    const resumed = new Map<TaskId, SeatId[]>();
    for (const blocked of seats) {
      const { taskId, seatId } = blocked;
      if (this.ctx.isClosed()) return;
      if (!this.due().some((b) => b.seatId === seatId)) continue; // paused, dismissed or moved on while others were retried
      try {
        await this.deps.retrySeat(taskId, seatId, { mode: 'auto', drain: false });
      } catch (err) {
        console.error('换账号后重试成员失败', seatId, err);
        this.giveUp([blocked], new Map(), this.ctx.now());
        continue;
      }
      this.forget([seatId]);
      resumed.set(taskId, [...(resumed.get(taskId) ?? []), seatId]);
      const left = accounts.accountOn(blocked.home) ?? from;
      if (left && left.id !== to.id) from = left;
    }
    for (const [taskId, seatIds] of resumed) this.announce(taskId, seatIds, from, to);
    this.ctx.drainQueue();
  }

  private announce(taskId: TaskId, seatIds: SeatId[], from: StoredCodexAccount | null, to: StoredCodexAccount): void {
    const { store } = this.ctx;
    const handles = seatIds.map((id) => `@${store.tasks.getSeat(taskId, id)?.handle ?? id}`).join('、');
    const changed = from ? `Codex 账号 ${from.number} 额度用完，已换到账号 ${to.number}` : `Codex 使用账号 ${to.number}`;
    const event = store.board.appendEvent({
      taskId,
      kind: 'system',
      from: { kind: 'kernel' },
      body: `${changed}，继续 ${handles}`,
      payload: { type: 'account_switched', backend: 'codex', fromAccount: from?.number ?? null, toAccount: to.number, seatIds },
      createdAt: this.ctx.now(),
    });
    this.ctx.emit('board/appended', { event });
  }

  /** No account is left: the ordinary decision card, due when the first account is known to recover. */
  private giveUp(seats: BlockedSeat[], worktrees: ReadonlyMap<SeatId, SeatWorktreeSummary | null>, now: number): void {
    const { store } = this.ctx;
    const { accounts, gates } = this.deps;
    for (const { taskId, seatId, home } of seats) {
      if (!this.due().some((b) => b.seatId === seatId)) continue;
      const seat = store.tasks.getSeat(taskId, seatId)!;
      const { autoSwitch } = accounts.state();
      const own = accounts.accountOn(home);
      const resetsAt = accounts.cardReset(now) ?? (autoSwitch || !own ? null : gates.quotaResetsAt('codex', accounts.groupOfAccount(own)));
      const worktree = worktrees.get(seatId) ?? null;
      const when =
        resetsAt === null ? '恢复时间未知' : `${autoSwitch ? '最早' : '预计'} ${formatLocalDateTime(resetsAt, now)} 恢复，到时自动继续`;
      const reason = `Codex ${autoSwitch ? '没有可用账号' : '额度用完'}（${when}）。可以等待，或手动换模型。`;
      store.tx(() => {
        store.tasks.updateSeat(taskId, seatId, { statusReason: reason });
        if (!gates.moveQuotaBlocked(taskId, seat, resetsAt, now, worktree)) gates.raiseQuotaBlocked(taskId, seat, resetsAt, now, worktree);
        this.forget([seatId]);
      });
      emitSeat(this.ctx, taskId, seatId);
      if (seat.role === 'lead') this.ctx.emit('kernel/notice', { level: 'warn', message: `@${seat.handle}：${reason}`, taskId });
    }
  }

  /**
   * Before a seat is retried at its reset time: the account that recovered need not be the current one. Returns the
   * row to post once the seat really goes on, when the account changed.
   */
  prepareRetry(taskId: TaskId, seatId: SeatId, backend: Seat['model']['backend']): Promise<(() => void) | null> {
    const { accounts } = this.deps;
    if (backend !== 'codex' || !accounts.canSwitchFrom(null)) return Promise.resolve(null);
    return this.lock.run('codex', async () => {
      if (!accounts.isCurrentSpent()) return null;
      const from = currentOf(accounts.state());
      const next = await accounts.findNext();
      if (!next || this.ctx.isClosed() || !accounts.switchFrom(from.id, next.id)) return null;
      return () => this.announce(taskId, [seatId], from, next);
    });
  }

  /** Seats already waiting on a card go on when the user picks an account or a usable one appears. */
  private retryBlocked(chosen: boolean): void {
    const { store } = this.ctx;
    const { accounts } = this.deps;
    if (this.ctx.isClosed() || (!chosen && !accounts.state().autoSwitch)) return;
    const queued = new Set(accounts.state().blocked.map((b) => b.seatId));
    const home = !chosen && accounts.isCurrentSpent() ? currentOf(accounts.state()).home : '';
    const seats = store.tasks
      .listTasks(false)
      .filter((t) => t.status === 'active')
      .flatMap((t) => store.tasks.listSeats(t.id))
      .filter((s) => s.lifecycle === 'active' && s.runtime === 'quota_blocked' && s.model.backend === 'codex' && !queued.has(s.id));
    if (seats.length) this.enqueue(seats.map((s) => ({ taskId: s.taskId, seatId: s.id, home })));
    this.kick();
  }
}
