import { LOCAL_CODEX_ACCOUNT, type CodexAccountsView, type EngineSessionId, type QuotaSnapshot } from '@swarmide/shared';
import {
  LOCAL_ACCOUNT_HOME,
  type AccountLogin,
  type AccountLoginResult,
  type AccountReading,
  type EngineAccounts,
} from '../../adapters/types';
import { KernelError } from '../../errors';
import { mergeQuota } from '../../metrics/context';
import { newId } from '../../util/ids';
import type { OrchestratorContext } from '../context';
import { classifyFailure } from '../turns/failures';
import {
  candidatesOf,
  currentOf,
  earliestReset,
  quotaKey,
  readAccountState,
  resetsWithin,
  setSpent,
  spentMark,
  writeAccountState,
  type CodexAccountState,
  type StoredCodexAccount,
} from './codex-account-state';

const READ_TIMEOUT_MS = 15_000;
/** Accounts nothing runs on are not asked again within this time; each read starts a process. */
const IDLE_READ_AGE_MS = 60_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;

const exhausted = (q: QuotaSnapshot) => q.windows.filter((w) => w.status === 'exhausted' || (w.usedFraction ?? 0) >= 1);
const hasRoom = (r: AccountReading): boolean =>
  r.status === 'ok' &&
  r.usageAllowed !== false &&
  !!r.quota?.windows.length &&
  r.quota.windows.every((w) => w.usedFraction !== null) &&
  !exhausted(r.quota).length;

/** The latest reset among the used-up windows, or null when none is used up or one does not say when it resets. */
function resetOf(r: AccountReading): number | null {
  const full = r.status === 'ok' && r.quota ? exhausted(r.quota) : [];
  return full.length && full.every((w) => w.resetsAt !== null) ? Math.max(...full.map((w) => w.resetsAt!)) : null;
}

/** The Codex accounts: which exist, which one new turns use, and what is known about their usage. */
export class CodexAccounts {
  private readonly port: EngineAccounts | undefined;
  /** In memory only: readings carry the e-mail address. */
  private readonly readings = new Map<string, { reading: AccountReading; at: number }>();
  private readonly inFlight = new Map<string, Promise<AccountReading>>();
  private login: { accountId: string | null; expiresAt: number; flow: AccountLogin | null; cancelled: boolean } | null = null;
  private loginResult: CodexAccountsView['loginResult'] = null;
  /** An account that may have room was added, enabled, signed in or chosen; blocked seats can try again. */
  onAvailable: (reason: 'chosen' | 'available') => void = () => {};

  constructor(private readonly ctx: OrchestratorContext) {
    this.port = ctx.adapters.codex.accounts;
  }

  state(): CodexAccountState {
    return readAccountState(this.ctx.store);
  }

  /** Applies one change; the engine and the views follow once it is committed. */
  change(apply: (s: CodexAccountState) => void): CodexAccountState {
    return this.ctx.store.tx(() => {
      const state = this.state();
      const before = currentOf(state).home;
      apply(state);
      writeAccountState(this.ctx.store, state);
      const home = currentOf(state).home;
      this.ctx.store.afterCommit(() => {
        if (home !== before) this.port?.activate(home);
        this.ctx.emit('codexAccounts/updated', {});
        if (state.accounts.length > 1) for (const snapshot of this.snapshots()) this.ctx.emit('quota/updated', { snapshot });
      });
      return state;
    });
  }

  /** For what no view shows (stopped seats, owned homes): stored without telling the views. */
  changeQuietly(apply: (s: CodexAccountState) => void): void {
    this.ctx.store.tx(() => {
      const state = this.state();
      apply(state);
      writeAccountState(this.ctx.store, state);
    });
  }

  /** Before any session opens: use the stored account and clear what a crash left behind. */
  restore(): void {
    const state = this.state();
    const inUse = new Set(state.accounts.map((a) => a.home));
    const abandoned = state.ownedHomes.filter((home) => !inUse.has(home));
    if (this.port && abandoned.length) {
      this.port.sweep(abandoned);
      this.changeQuietly((s) => {
        s.ownedHomes = s.ownedHomes.filter((home) => inUse.has(home));
      });
    }
    const { home } = currentOf(state);
    if (home !== LOCAL_ACCOUNT_HOME) this.port?.activate(home);
  }

  private require(s: CodexAccountState, id: string): StoredCodexAccount {
    const account = s.accounts.find((a) => a.id === id);
    if (!account) throw new KernelError('not_found', '没有这个 Codex 账号，可能已被移除');
    return account;
  }

  /** Whether another account could take over from the one on `home`. */
  canSwitchFrom(home: string | null): boolean {
    const s = this.state();
    if (!this.port || !s.autoSwitch) return false;
    const from = quotaKey(s.accounts.find((a) => a.home === home) ?? currentOf(s));
    return s.accounts.some((a) => a.enabled && quotaKey(a) !== from);
  }

  homeOf(sessionId: EngineSessionId | null): string {
    return (sessionId && this.port?.homeOf(sessionId)) || currentOf(this.state()).home;
  }
  accountOn(home: string): StoredCodexAccount | null {
    return this.state().accounts.find((a) => a.home === home) ?? null;
  }

  // ---- usage ----

  /** Quota pools are grouped by account only once there is more than one. */
  private groupOf(s: CodexAccountState, a: StoredCodexAccount): string | null {
    if (s.accounts.length < 2) return null;
    return `账号 ${a.number}${a.plan ? ` · ${a.plan.charAt(0).toUpperCase()}${a.plan.slice(1)}` : ''}`;
  }
  groupOfSession(sessionId: EngineSessionId | null): string | null | undefined {
    const s = this.state();
    const account = s.accounts.find((a) => a.home === this.homeOf(sessionId));
    return this.port && account ? this.groupOf(s, account) : undefined;
  }

  groupOfAccount(account: StoredCodexAccount): string | null {
    return this.groupOf(this.state(), account);
  }

  /** Marks which pool is in use; other backends' pools pass through. */
  decorate(quotas: readonly QuotaSnapshot[]): QuotaSnapshot[] {
    const s = this.state();
    if (s.accounts.length < 2) return [...quotas];
    const current = this.groupOf(s, currentOf(s));
    return quotas.map((q) => (q.backend === 'codex' ? { ...q, current: q.group === current } : q));
  }
  private snapshots(): QuotaSnapshot[] {
    return this.decorate(this.ctx.store.runtime.latestQuotas().filter((q) => q.backend === 'codex'));
  }

  /** `sparse`: a live update, which leaves out what did not change. */
  private storeQuota(accountId: string, quota: QuotaSnapshot, sparse = false): void {
    const s = this.state();
    const account = s.accounts.find((a) => a.id === accountId);
    if (!account?.enabled) return;
    const group = this.groupOf(s, account);
    const known = new Set(s.accounts.filter((a) => a.enabled).map((a) => this.groupOf(s, a)));
    const { runtime } = this.ctx.store;
    const others = runtime.latestQuotas().filter((q) => q.backend === 'codex' && q.group !== group && known.has(q.group));
    const last = sparse ? runtime.latestQuotas().find((q) => q.backend === 'codex' && q.group === group) : undefined;
    const merged = mergeQuota(last, quota);
    const snapshot = { ...merged, group, plan: merged.plan ?? account.plan };
    runtime.replaceBackendQuotas('codex', [...others, snapshot]);
    this.ctx.emit('quota/updated', { snapshot: this.decorate([snapshot])[0]! });
  }

  /** A usage push from a running session, filed under the account that session runs on. False: not a managed backend. */
  acceptQuota(sessionId: EngineSessionId, snapshot: QuotaSnapshot): boolean {
    if (!this.port || snapshot.backend !== 'codex') return false;
    const account = this.accountOn(this.homeOf(sessionId));
    if (account) this.storeQuota(account.id, snapshot, true);
    return true;
  }

  private record(accountId: string, reading: AccountReading): void {
    if (this.ctx.isClosed()) return;
    this.readings.set(accountId, { reading, at: this.ctx.now() });
    const account = this.state().accounts.find((a) => a.id === accountId);
    if (!account) return;
    const authFailed = reading.status !== 'signed_out' && classifyFailure(reading.error) === 'auth';
    const needsLogin = reading.status === 'signed_out' || authFailed || (reading.status === 'failed' && account.needsLogin);
    const plan = reading.status === 'ok' ? (reading.plan ?? account.plan) : account.plan;
    const identity = reading.status === 'ok' ? (reading.identity ?? account.identity) : account.identity;
    if (needsLogin !== account.needsLogin || plan !== account.plan || identity !== account.identity)
      this.change((s) => {
        const a = this.require(s, accountId);
        const mark = a.identity === null ? s.spent[a.id] : undefined;
        Object.assign(a, { needsLogin, plan, identity });
        if (mark && identity !== null) {
          delete s.spent[a.id];
          s.spent[identity] ??= mark;
        }
      });
    else this.ctx.emit('codexAccounts/updated', {});
    if (reading.status === 'ok' && reading.quota) this.storeQuota(accountId, reading.quota);
  }

  private read(accountId: string, maxAgeMs: number): Promise<AccountReading> {
    const cached = this.readings.get(accountId);
    if (cached && this.ctx.now() - cached.at < maxAgeMs) return Promise.resolve(cached.reading);
    const running = this.inFlight.get(accountId);
    if (running) return running;
    const { home } = this.require(this.state(), accountId);
    const run = this.port!.read(home, READ_TIMEOUT_MS)
      .catch((err: unknown): AccountReading => ({ status: 'failed', error: err instanceof Error ? err.message : String(err) }))
      .then((reading) => {
        if (this.ctx.isClosed()) return reading;
        // Signed in again meanwhile: this reading belongs to the replaced login.
        if (this.accountOn(home)?.id === accountId) this.record(accountId, reading);
        return reading;
      })
      .finally(() => {
        if (this.inFlight.get(accountId) === run) this.inFlight.delete(accountId);
      });
    this.inFlight.set(accountId, run);
    return run;
  }

  /** Null when accounts are not managed here (another adapter): the caller reads the backend directly. */
  async refreshQuota(): Promise<QuotaSnapshot[] | null> {
    if (!this.port) return null;
    const s = this.state();
    await Promise.all(s.accounts.filter((a) => a.enabled).map((a) => this.read(a.id, a.id === s.currentId ? 0 : IDLE_READ_AGE_MS)));
    return this.snapshots();
  }

  // ---- choosing the account ----

  /** Takes the current account out of the running until it resets. */
  async markCurrentSpent(): Promise<void> {
    const { currentId } = this.state();
    if (this.isCurrentSpent()) return;
    const resetsAt = resetOf(await this.read(currentId, 0));
    if (this.ctx.isClosed()) return;
    this.change((s) => {
      const account = s.accounts.find((a) => a.id === currentId);
      if (account) setSpent(s, account, resetsAt, this.ctx.now());
    });
  }
  isCurrentSpent(): boolean {
    const s = this.state();
    return spentMark(s, currentOf(s), this.ctx.now()) !== null;
  }

  /** The first account after the current one that was just read and has room. An account that cannot be read is skipped. */
  async findNext(): Promise<StoredCodexAccount | null> {
    const candidates = candidatesOf(this.state(), this.ctx.now()).map((a) => ({ id: a.id, reading: this.read(a.id, 0) }));
    for (const { id, reading } of candidates) {
      const r = await reading;
      if (this.ctx.isClosed()) return null;
      // Read again: the user may have changed the list, and a first reading may reveal an account already known as spent.
      const account = candidatesOf(this.state(), this.ctx.now()).find((a) => a.id === id);
      if (!account) continue;
      if (hasRoom(r)) return account;
      const resetsAt = resetOf(r);
      if (resetsAt !== null)
        this.change((s) => {
          const a = s.accounts.find((x) => x.id === id);
          if (a) setSpent(s, a, resetsAt, this.ctx.now());
        });
    }
    return null;
  }

  /** Commits an automatic switch, unless the user changed the setting or the accounts while the usage was read. */
  switchFrom(currentId: string, nextId: string): boolean {
    const s = this.state();
    if (!s.autoSwitch || s.currentId !== currentId || !candidatesOf(s, this.ctx.now()).some((a) => a.id === nextId)) return false;
    this.change((state) => {
      state.currentId = nextId;
    });
    return true;
  }

  /** The reset time for a decision card: the first account to recover, or this account alone when nothing switches. */
  cardReset(now: number): number | null {
    const s = this.state();
    if (s.autoSwitch) return earliestReset(s, now);
    return resetsWithin(s, now).find((r) => r.id === s.currentId)?.until ?? null;
  }

  // ---- settings page ----

  view(): CodexAccountsView {
    const s = this.state();
    const quotas = this.snapshots();
    const now = this.ctx.now();
    return {
      supported: !!this.port,
      autoSwitch: s.autoSwitch,
      accounts: s.accounts.map((a) => {
        const reading = this.readings.get(a.id)?.reading;
        const mark = spentMark(s, a, now);
        return {
          id: a.id,
          number: a.number,
          email: reading?.status === 'ok' ? reading.email : null,
          plan: a.plan,
          enabled: a.enabled,
          current: a.id === s.currentId,
          needsLogin: a.needsLogin,
          spentUntil: mark?.known ? mark.until : null,
          quota: a.enabled ? (quotas.find((q) => q.group === this.groupOf(s, a)) ?? null) : null,
        };
      }),
      login: this.login && { accountId: this.login.accountId, expiresAt: this.login.expiresAt },
      loginResult: this.loginResult,
    };
  }

  /** The view, reading accounts not asked yet in this run in the background. */
  get(): CodexAccountsView {
    if (this.port) for (const a of this.state().accounts) if (a.enabled && !this.readings.has(a.id)) void this.read(a.id, 0);
    return this.view();
  }

  setAutoSwitch(enabled: boolean): CodexAccountsView {
    this.change((s) => {
      s.autoSwitch = enabled;
    });
    if (enabled) this.onAvailable('available');
    return this.view();
  }

  setCurrent(accountId: string): CodexAccountsView {
    this.change((s) => {
      const account = this.require(s, accountId);
      if (!account.enabled) throw new KernelError('conflict', `账号 ${account.number} 已停用，请先启用`);
      s.currentId = account.id;
      delete s.spent[quotaKey(account)]; // the user knows better than an old mark
    });
    this.onAvailable('chosen');
    return this.view();
  }

  update(p: { accountId: string; enabled?: boolean; move?: 'up' | 'down' }): CodexAccountsView {
    let enabledNow = false;
    this.change((s) => {
      const account = this.require(s, p.accountId);
      if (p.enabled !== undefined && p.enabled !== account.enabled) {
        account.enabled = p.enabled;
        enabledNow = p.enabled;
        if (!p.enabled) this.leave(s, account);
      }
      if (p.move) {
        const from = s.accounts.indexOf(account);
        const to = from + (p.move === 'up' ? -1 : 1);
        if (to >= 0 && to < s.accounts.length) s.accounts.splice(to, 0, ...s.accounts.splice(from, 1));
      }
    });
    if (enabledNow) {
      void this.read(p.accountId, 0);
      this.onAvailable('available');
    }
    return this.view();
  }

  /** Moves the current account off `account` before it is disabled or removed. */
  private leave(s: CodexAccountState, account: StoredCodexAccount): void {
    const rest = s.accounts.filter((a) => a.enabled && a.id !== account.id);
    if (!rest.length) throw new KernelError('conflict', '至少要保留一个启用的 Codex 账号');
    if (s.currentId !== account.id) return;
    const now = this.ctx.now();
    const after = [...rest.filter((a) => s.accounts.indexOf(a) > s.accounts.indexOf(account)), ...rest];
    s.currentId = (after.find((a) => !a.needsLogin && !spentMark(s, a, now)) ?? after[0]!).id;
  }

  async remove(accountId: string): Promise<CodexAccountsView> {
    const { home, number } = this.require(this.state(), accountId);
    if (accountId === LOCAL_CODEX_ACCOUNT) throw new KernelError('bad_request', '「本机登录」不能移除，可以停用');
    if (this.login?.accountId === accountId) throw new KernelError('conflict', '该账号正在登录，请先取消登录');
    if (this.port!.isBusy(home)) throw new KernelError('conflict', `账号 ${number} 上还有回合在运行，请等它结束后再移除`);
    this.change((s) => {
      const account = this.require(s, accountId);
      this.leave(s, account);
      s.accounts = s.accounts.filter((a) => a.id !== accountId);
    });
    this.readings.delete(accountId);
    await this.port!.discard(home, { signOut: true });
    return this.view();
  }

  async startLogin(accountId: string | null): Promise<{ authUrl: string }> {
    if (!this.port) throw new KernelError('conflict', '当前引擎不支持管理多个账号');
    if (accountId === LOCAL_CODEX_ACCOUNT) throw new KernelError('bad_request', '「本机登录」请在终端运行 codex login');
    if (accountId) this.require(this.state(), accountId);
    if (this.login) throw new KernelError('conflict', '已有一个登录正在进行，请先完成或取消');
    const slot = { accountId, expiresAt: this.ctx.now() + LOGIN_TIMEOUT_MS, flow: null as AccountLogin | null, cancelled: false };
    this.login = slot;
    this.loginResult = null;
    this.ctx.emit('codexAccounts/updated', {});
    try {
      const home = this.port.newHome();
      this.changeQuietly((s) => {
        s.ownedHomes.push(home);
      });
      slot.flow = await this.port.startLogin(home, LOGIN_TIMEOUT_MS);
    } catch (err) {
      this.endLogin({ ok: false, message: '无法开始登录' });
      throw new KernelError('backend_unavailable', `无法开始登录：${err instanceof Error ? err.message : String(err)}`);
    }
    const { flow } = slot;
    void flow.completed
      .then((result) => this.finishLogin(accountId, flow, result))
      .catch(async () => {
        this.endLogin({ ok: false, message: '登录没有保存，请重试' });
        if (!this.accountOn(flow.home)) await this.port!.discard(flow.home, { signOut: false });
      })
      .catch(() => undefined); // the next startup sweeps it
    if (slot.cancelled) {
      flow.cancel();
      throw new KernelError('conflict', '登录已取消');
    }
    return { authUrl: flow.authUrl };
  }

  cancelLogin(): CodexAccountsView {
    if (this.login) {
      this.login.cancelled = true;
      this.login.flow?.cancel();
    }
    return this.view();
  }

  private endLogin(result: NonNullable<CodexAccountsView['loginResult']>): void {
    this.login = null;
    this.loginResult = result;
    if (!this.ctx.isClosed()) this.ctx.emit('codexAccounts/updated', {});
  }

  private async finishLogin(accountId: string | null, flow: AccountLogin, result: AccountLoginResult): Promise<void> {
    if (!result.ok) {
      const message = { cancelled: '登录已取消', timeout: '登录超时，请重试', failed: '登录没有完成，请重试' }[result.reason];
      return this.endLogin({ ok: false, message });
    }
    if (this.ctx.isClosed()) throw new Error('closed');
    const identity = result.reading.status === 'ok' ? result.reading.identity : null;
    let saved!: StoredCodexAccount;
    let replaced: string | null = null;
    let message = '';
    this.change((s) => {
      const asked = s.accounts.find((a) => a.id === accountId);
      const same = identity ? s.accounts.find((a) => a.id !== LOCAL_CODEX_ACCOUNT && a.identity === identity) : undefined;
      const existing = same ?? (asked && (asked.identity === null || identity === null) ? asked : undefined);
      if (existing) {
        replaced = existing.home;
        Object.assign(existing, { home: flow.home, needsLogin: false });
        saved = existing;
        message = `账号 ${existing.number} 已重新登录`;
        if (asked && asked !== existing) message = `登录的是账号 ${existing.number}，已更新它；账号 ${asked.number} 仍需重新登录`;
        else if (!asked) message = `这个账号已经添加过，已更新账号 ${existing.number} 的登录`;
        return;
      }
      saved = { id: newId('ca'), number: s.nextNumber++, home: flow.home, enabled: true, plan: null, needsLogin: false, identity: null };
      s.accounts.push(saved);
      const shared = identity !== null && s.accounts.some((a) => a !== saved && a.identity === identity);
      message = `已添加账号 ${saved.number}`;
      if (shared) message += '。它与「本机登录」是同一个账号，额度共用';
      else if (asked) message = `登录的是另一个账号，已另存为账号 ${saved.number}；账号 ${asked.number} 仍需重新登录`;
    });
    this.inFlight.delete(saved.id);
    this.record(saved.id, result.reading);
    this.endLogin({ ok: true, message });
    this.onAvailable('available'); // before the clean-up, which may have to wait for a slow start on the shared process
    if (replaced) await this.port!.discard(replaced, { signOut: false }).catch(() => undefined);
  }
}
