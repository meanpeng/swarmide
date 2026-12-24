import { rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { EngineSessionId } from '@swarmide/shared';
import { childEnv } from '../util/bins';
import { KeyedMutex } from '../util/emitter';
import { JsonRpcPeer, type IncomingNotification, type IncomingRequest } from '../util/jsonrpc';
import { CodexHome } from './codex-home';
import type { CodexServer } from './codex-protocol';
import { AdapterError, LOCAL_ACCOUNT_HOME, type AdapterDeps } from './types';

type ExitInfo = { code: number | null; signal: string | null; error: string | null };

export interface CodexServerHooks {
  requireBin(): string;
  started(srv: CodexServer): void;
  notification(srv: CodexServer, n: IncomingNotification): void;
  request(srv: CodexServer, r: IncomingRequest): void;
  exited(srv: CodexServer, info: ExitInfo): void;
  /** The session has a turn, a compaction or unmatched leftover commands on its server. */
  isBusy(id: EngineSessionId): boolean;
}

const HOME_ID = /^[a-f0-9]{16}$/;

/**
 * The app-server processes. A process belongs to one account home from start to exit, so it can only ever refresh and
 * write that home's login; switching accounts starts new processes and lets the old ones go once they are idle.
 */
export class CodexServers {
  readonly locks = new KeyedMutex();
  readonly local: CodexHome | undefined;
  private active = LOCAL_ACCOUNT_HOME;
  private readonly live = new Set<CodexServer>();
  /** Short-lived processes for reading or signing in an account nothing runs on. */
  private readonly temporary = new Set<CodexServer>();
  private readonly closing = new Map<CodexServer, Promise<void>>();
  /** Homes given up: no process may start on them any more, except the one that signs out. */
  private readonly closed = new Set<string>();
  /** Homes whose login is deleted when their last process exits. */
  private readonly discarded = new Set<string>();

  constructor(
    private readonly deps: AdapterDeps,
    private readonly hooks: CodexServerHooks,
    homeDirectory: string | undefined,
    readonly accountsDirectory: string | undefined,
  ) {
    this.local = homeDirectory ? new CodexHome(homeDirectory, deps.env) : undefined;
  }

  get activeHome(): string {
    return this.active;
  }

  homeFor(home: string): CodexHome | undefined {
    if (home === LOCAL_ACCOUNT_HOME) return this.local;
    if (!this.accountsDirectory || !this.local || !HOME_ID.test(home)) throw new AdapterError('unavailable', 'unknown Codex account home');
    return new CodexHome(path.join(this.accountsDirectory, home), this.deps.env, this.local.directory);
  }

  // stat follows the login symlink, including atomic replacements; the content is never read.
  // An added account signs in to a new home, so the login of its processes never changes under them.
  private authStamp(home: string): string {
    if (home !== LOCAL_ACCOUNT_HOME) return '';
    const env = this.deps.env;
    const dir = this.local?.directory ?? env.CODEX_HOME ?? (env.HOME && path.join(env.HOME, '.codex'));
    if (!dir) return '';
    try {
      const stat = statSync(path.join(dir, 'auth.json'), { bigint: true });
      return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join('/');
    } catch {
      return '';
    }
  }

  private find(home: string, key: string): CodexServer | undefined {
    return [...this.live].find((s) => s.home === home && s.key === key && !s.peer.isClosed);
  }
  shared(): CodexServer | undefined {
    return this.find(this.active, 'shared');
  }
  private anyBusy(srv: CodexServer): boolean {
    return [...srv.sessions].some((id) => this.hooks.isBusy(id));
  }
  /** Also while a turn is being started: it is only known as running once the engine answered. */
  isHomeBusy(home: string): boolean {
    return [...this.live].some((s) => s.home === home && (this.anyBusy(s) || this.locks.busy(s.key)));
  }

  /** The server for new work under `key` on the active account. Call with the key's lock held. */
  async acquire(key: string, cwd: string): Promise<CodexServer> {
    const home = this.active;
    const existing = this.find(home, key);
    if (existing) {
      await existing.ready;
      if (existing.authStamp === this.authStamp(home) || this.anyBusy(existing)) return existing;
      await this.retire(existing);
    }
    const srv = await this.start(home, key, cwd, 60000);
    if (home !== this.active) this.reap(); // the account changed while it started; runs once this caller is done
    return srv;
  }

  /** Detached before exit so it cannot report a crash. Its threads reattach lazily, each on its own. */
  private async retire(srv: CodexServer): Promise<void> {
    srv.sessions.clear();
    this.live.delete(srv);
    const closed = srv.proc.close().finally(() => this.closing.delete(srv));
    this.closing.set(srv, closed);
    await closed;
    this.dropDiscarded(srv.home);
  }

  activate(home: string): void {
    this.homeFor(home);
    this.active = home;
    this.reap();
  }

  /** Ends the processes of other accounts that have no turn left. Also called whenever a turn ends. */
  reap(): void {
    for (const srv of this.live) {
      if (!this.superseded(srv)) continue;
      void this.locks
        .run(srv.key, async () => {
          if (this.live.has(srv) && this.superseded(srv)) await this.retire(srv);
        })
        .catch((err: unknown) => console.error('无法结束旧账号的 Codex 进程', err));
    }
  }
  private superseded(srv: CodexServer): boolean {
    return srv.home !== this.active && !this.anyBusy(srv);
  }

  /** `key` null: a temporary process outside the pool. */
  async start(home: string, key: string | null, cwd: string, timeoutMs: number, signOut = false): Promise<CodexServer> {
    if (this.closed.has(home) && !signOut) throw new AdapterError('unavailable', 'the account was removed');
    const env = childEnv(this.deps.env);
    const dir = this.homeFor(home);
    if (dir) {
      dir.prepare();
      env.CODEX_HOME = dir.directory;
      env.CODEX_SQLITE_HOME = this.local!.directory;
    }
    const authStamp = this.authStamp(home);
    const proc = this.deps.spawn(this.hooks.requireBin(), ['app-server', '--listen', 'stdio://'], { cwd, env });
    const peer = new JsonRpcPeer(proc);
    const srv: CodexServer = {
      key: key ?? 'temporary',
      home,
      authStamp,
      proc,
      peer,
      ready: Promise.resolve(),
      userMcpServers: null,
      sessions: new Set(),
      unsubscribing: new Map(),
    };
    const group = key === null ? this.temporary : this.live;
    this.hooks.started(srv);
    peer.notifications.on((n) => this.hooks.notification(srv, n));
    peer.requests.on((r) => this.hooks.request(srv, r));
    proc.onExit((info) => {
      group.delete(srv);
      this.hooks.exited(srv, info);
    });
    srv.ready = (async () => {
      await peer.request(
        'initialize',
        {
          clientInfo: { name: 'swarmide', title: 'SwarmIDE', version: this.deps.clientVersion },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        timeoutMs,
      );
      peer.notify('initialized');
    })();
    group.add(srv);
    try {
      await srv.ready;
    } catch (err) {
      group.delete(srv);
      await proc.close(500);
      throw new AdapterError('protocol', `codex app-server initialize failed: ${(err as Error).message}`);
    }
    return srv;
  }

  /**
   * Runs a read against `home`. A process already running on that home is used when there is one, so two processes do
   * not compete to refresh the same login; an account nothing runs on gets a temporary process.
   */
  async withServer<T>(home: string, timeoutMs: number, run: (srv: CodexServer) => Promise<T>): Promise<T> {
    const stamp = this.authStamp(home);
    // A login file that changed usually means a renewed token. The process is replaced when its lock is free; while a
    // slow start holds the lock, the running process still answers for this account.
    const current = (s: CodexServer) => s.authStamp === stamp || (s.key === 'shared' && this.locks.busy('shared'));
    const usable = [...this.live].filter((s) => s.home === home && !s.peer.isClosed && current(s));
    const running = usable.find((s) => s.key === 'shared') ?? usable[0];
    if (running) {
      await running.ready;
      return run(running);
    }
    const deadline = Date.now() + timeoutMs;
    if (home === this.active) {
      // The lock can be held by a slow turn start. By then the account may have changed (never answer for one account
      // from another's process) or the caller given up (never start a process nobody waits for).
      const shared = await this.locks.run('shared', async () => {
        if (Date.now() >= deadline) throw new AdapterError('unavailable', 'timed out waiting for the Codex process');
        return home === this.active ? this.acquire('shared', os.homedir()) : null;
      });
      if (shared?.home === home) return run(shared);
    }
    return this.withTemporary(home, Math.max(1, deadline - Date.now()), run);
  }

  private async withTemporary<T>(home: string, timeoutMs: number, run: (srv: CodexServer) => Promise<T>, signOut = false): Promise<T> {
    const srv = await this.start(home, null, os.homedir(), timeoutMs, signOut);
    try {
      return await run(srv);
    } finally {
      await srv.proc.close(1000);
    }
  }

  /** Ends every process kept under a seat's key, including one left over from a failed resume. */
  async closeKey(key: string): Promise<void> {
    const own = [...this.live].filter((s) => s.key === key);
    await Promise.all(own.map((s) => s.proc.close()));
    for (const s of own) this.dropDiscarded(s.home);
  }

  /** Deletes the login of `home` now, or when the turns still running on it have ended. */
  async discard(home: string, signOut: ((srv: CodexServer) => Promise<unknown>) | null): Promise<void> {
    if (home === LOCAL_ACCOUNT_HOME || home === this.active) throw new AdapterError('busy', 'the account is in use');
    // First of all: a read still waiting for its turn must not start a process that writes the login again.
    this.closed.add(home);
    await Promise.all([...this.temporary].filter((s) => s.home === home).map((s) => s.proc.close(1000)));
    for (const srv of [...this.live].filter((s) => s.home === home))
      await this.locks.run(srv.key, async () => {
        if (this.live.has(srv) && !this.anyBusy(srv)) await this.retire(srv);
      });
    // A process still on its way out could write the login once more.
    await Promise.all([...this.closing].filter(([s]) => s.home === home).map(([, closed]) => closed));
    if (signOut && ![...this.live].some((s) => s.home === home))
      await this.withTemporary(home, 15000, signOut, true).catch(() => undefined);
    this.discarded.add(home);
    this.dropDiscarded(home);
  }
  private dropDiscarded(home: string): void {
    if (!this.discarded.has(home) || [...this.live].some((s) => s.home === home)) return;
    this.discarded.delete(home);
    this.homeFor(home)?.removeLogin();
  }

  /** Only for a home whose sign-in never succeeded: no session can refer to it. */
  deleteHome(home: string): void {
    if (home !== LOCAL_ACCOUNT_HOME) rmSync(this.homeFor(home)!.directory, { recursive: true, force: true });
  }

  sweep(abandoned: readonly string[]): void {
    for (const home of abandoned) if (home !== LOCAL_ACCOUNT_HOME) this.homeFor(home)?.removeLogin();
  }

  async shutdown(): Promise<void> {
    await Promise.all([...[...this.live, ...this.temporary].map((srv) => srv.proc.close()), ...this.closing.values()]);
  }
}
