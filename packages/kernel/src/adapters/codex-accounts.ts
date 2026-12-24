import { createHash, randomBytes } from 'node:crypto';
import os from 'node:os';
import type { EngineSessionId, QuotaSnapshot } from '@swarmide/shared';
import type { v2 } from '@swarmide/shared/codex';
import { asRecord } from '../util/json';
import type { JsonRpcPeer } from '../util/jsonrpc';
import { codexQuota } from './codex-protocol';
import type { CodexServers } from './codex-servers';
import {
  AdapterError,
  LOCAL_ACCOUNT_HOME,
  type AccountLogin,
  type AccountLoginResult,
  type AccountReading,
  type EngineAccounts,
} from './types';

/** Plans of a person rather than a workspace, so upgrading one does not look like another account. */
const PERSONAL_PLANS = new Set(['free', 'go', 'plus', 'pro', 'prolite', 'promax', 'unknown']);
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One id per user and workspace. Hashed: it is stored, and e-mail addresses stay out of storage. */
function identityOf(res: Record<string, unknown>, account: Record<string, unknown>): string | null {
  const user = str(res.userId) ?? str(account.email)?.toLowerCase();
  if (!user) return null;
  const plan = str(account.planType) ?? 'unknown';
  const workspace = PERSONAL_PLANS.has(plan) ? 'personal' : `workspace:${str(account.workspaceName) ?? ''}`;
  return createHash('sha256').update(`${user}\n${workspace}`).digest('hex');
}

function trustedLoginUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !URL.canParse(raw)) return null;
  const url = new URL(raw);
  const openai = url.hostname === 'openai.com' || url.hostname.endsWith('.openai.com');
  return url.protocol === 'https:' && openai && !url.username && !url.password ? url.href : null;
}

async function readAccount(peer: JsonRpcPeer, now: () => number, timeoutMs: number): Promise<AccountReading> {
  const res = asRecord(await peer.request<unknown>('account/read', { refreshToken: false }, timeoutMs));
  if (!res.account) return res.requiresOpenaiAuth === false ? { status: 'failed', error: 'no ChatGPT account' } : { status: 'signed_out' };
  const account = asRecord(res.account);
  const reading: Extract<AccountReading, { status: 'ok' }> = {
    status: 'ok',
    identity: identityOf(res, account),
    email: str(account.email),
    plan: str(account.planType),
    quota: null,
    usageAllowed: null,
    error: null,
  };
  try {
    const usage = asRecord(await peer.request<unknown>('account/rateLimits/read', undefined, timeoutMs));
    const limits = asRecord(usage.rateLimits);
    const refused = usage.ordinaryUsageAllowed === false || limits.spendControlReached === true || !!limits.rateLimitReachedType;
    reading.quota = codexQuota(usage.rateLimits, now());
    reading.usageAllowed = refused ? false : usage.ordinaryUsageAllowed === true ? true : null;
  } catch (err) {
    reading.error = messageOf(err);
  }
  return reading;
}

/** Sign-in, usage and removal of Codex accounts, all through the app-server of the account's own home. */
export class CodexAccountHomes implements EngineAccounts {
  constructor(
    private readonly servers: CodexServers,
    private readonly now: () => number,
    readonly homeOf: (sessionId: EngineSessionId) => string | null,
    /** A full reading: later live updates of that home only fill in what changed. */
    private readonly quotaRead: (home: string, quota: QuotaSnapshot) => void,
  ) {}

  activate(home: string): void {
    this.servers.activate(home);
  }
  isBusy(home: string): boolean {
    return this.servers.isHomeBusy(home);
  }
  sweep(abandoned: readonly string[]): void {
    this.servers.sweep(abandoned);
  }

  async read(home: string, timeoutMs: number): Promise<AccountReading> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<AccountReading>((resolve) => {
      timer = setTimeout(() => resolve({ status: 'failed', error: 'timeout' }), timeoutMs);
    });
    try {
      const read = this.servers.withServer(home, timeoutMs, async (srv) => {
        const reading = await readAccount(srv.peer, this.now, timeoutMs);
        if (reading.status === 'ok' && reading.quota) this.quotaRead(home, reading.quota);
        return reading;
      });
      return await Promise.race([read.catch((err: unknown) => ({ status: 'failed' as const, error: messageOf(err) })), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  newHome(): string {
    return randomBytes(8).toString('hex');
  }

  async startLogin(home: string, timeoutMs: number): Promise<AccountLogin> {
    let srv: Awaited<ReturnType<CodexServers['start']>>;
    try {
      srv = await this.servers.start(home, null, os.homedir(), 30000);
    } catch (err) {
      this.servers.deleteHome(home);
      throw err;
    }
    let settle!: (r: 'done' | 'cancelled' | 'timeout' | 'failed') => void;
    const outcome = new Promise<'done' | 'cancelled' | 'timeout' | 'failed'>((resolve) => {
      settle = resolve;
    });
    let loginId: string | null = null;
    // Subscribed before the request: the browser may finish before the response is handled.
    const early: v2.AccountLoginCompletedNotification[] = [];
    const completed = (n: v2.AccountLoginCompletedNotification) => {
      if (loginId === null) early.push(n);
      else if (n.loginId === loginId) settle(n.success ? 'done' : 'failed');
    };
    srv.peer.notifications.on((n) => {
      if (n.method === 'account/login/completed') completed(n.params as v2.AccountLoginCompletedNotification);
    });
    srv.proc.onExit(() => settle('failed'));

    let authUrl: string | null = null;
    try {
      const res = await srv.peer.request<v2.LoginAccountResponse>('account/login/start', { type: 'chatgpt' }, 30000);
      if (res?.type === 'chatgpt' && str(res.loginId)) {
        loginId = res.loginId;
        authUrl = trustedLoginUrl(res.authUrl);
      }
      if (!authUrl) throw new AdapterError('protocol', '登录地址不是 OpenAI 的 https 页面，已停止登录');
    } catch (err) {
      await srv.proc.close(500);
      this.servers.deleteHome(home);
      throw err;
    }
    for (const n of early) completed(n);
    const timer = setTimeout(() => settle('timeout'), timeoutMs);

    const finish = async (): Promise<AccountLoginResult> => {
      const how = await outcome;
      clearTimeout(timer);
      let reading: AccountReading | null = null;
      if (how === 'done') reading = await readAccount(srv.peer, this.now, 15000).catch(() => null);
      else if (!srv.peer.isClosed) await srv.peer.request('account/login/cancel', { loginId }, 3000).catch(() => undefined);
      await srv.proc.close(1000);
      if (reading?.status === 'ok') return { ok: true, reading };
      this.servers.deleteHome(home);
      return { ok: false, reason: how === 'done' ? 'failed' : how };
    };
    return { home, authUrl, completed: finish(), cancel: () => settle('cancelled') };
  }

  async discard(home: string, opts: { signOut: boolean }): Promise<void> {
    if (home === LOCAL_ACCOUNT_HOME) throw new AdapterError('unsupported', 'the local Codex login is not managed by the app');
    await this.servers.discard(home, opts.signOut ? (srv) => srv.peer.request('account/logout', undefined, 15000) : null);
  }
}
