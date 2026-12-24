import os from 'node:os';
import type {
  ApprovalDecision,
  BackendModelList,
  Effort,
  EngineCapabilities,
  EngineSessionId,
  QuotaSnapshot,
  SessionHandle,
  SessionOpenOptions,
  TurnId,
  UserTurnInput,
} from '@swarmide/shared';
import type { v2 } from '@swarmide/shared/codex';
import { num } from '../metrics/context';
import { DisposableStore } from '../util/disposable';
import { asArray, asRecord } from '../util/json';
import { JsonRpcError } from '../util/jsonrpc';
import { CodexAccountHomes } from './codex-accounts';
import { listUserSkillPaths } from './codex-home';
import { CodexEventMapper } from './codex-events';
import { buildCodexThreadConfig, CODEX_EFFORTS, codexPermission } from './codex-launch';
import { codexQuota, type CodexServer, type CodexSession } from './codex-protocol';
import { CodexServers } from './codex-servers';
import { AdapterError, type AdapterDeps, type EngineAccounts, type KernelAdapter } from './types';

export const CODEX_CAPABILITIES: Omit<EngineCapabilities, 'cliVersion'> = {
  backend: 'codex',
  protocolVersion: 'app-server-v2',
  streaming: true,
  steer: 'native',
  interrupt: true,
  interruptKillsTools: false,
  compact: 'native',
  resume: true,
  hostApprovals: true,
  mcpInjection: true,
  contextUsage: 'reported',
  contextWindow: 'reported',
  quota: 'poll',
  liveModelSwitch: true,
  readOnlyEnforcement: 'cli',
  backgroundTasks: 'unknown',
  sandbox: 'cli',
};

export interface CodexAdapterOptions {
  keepMcpServers?: string[];
  homeDirectory?: string;
  /** Homes of the accounts added in the app; without it the adapter only knows the local login. */
  accountsDirectory?: string;
}

/** Codex app-server adapter: process and thread lifecycle plus the outbound API; inbound mapping lives in `CodexEventMapper`. */
export class CodexAdapter extends CodexEventMapper implements KernelAdapter {
  readonly backend = 'codex' as const;
  readonly sandboxFallback = false;
  readonly accounts?: EngineAccounts;
  private readonly servers: CodexServers;
  private readonly keepMcp: string[];
  /** Home of each session's latest turn, kept when its process is gone. */
  private readonly homes = new Map<EngineSessionId, string>();

  constructor(deps: AdapterDeps, opts: CodexAdapterOptions = {}) {
    super(deps);
    this.keepMcp = opts.keepMcpServers ?? [];
    this.servers = new CodexServers(
      deps,
      {
        requireBin: () => this.requireBin(),
        started: (srv) => this.trackPid(srv.proc.pid, 'app-server'),
        notification: (srv, n) => this.onNotification(srv, n),
        request: (srv, r) => this.onServerRequest(srv, r),
        exited: (srv, info) => this.onServerExit(srv, info),
        isBusy: (id) => {
          const s = this.sessions.get(id);
          return !!(s?.turn || s?.compactRequested || s?.frozen.size);
        },
      },
      opts.homeDirectory,
      opts.accountsDirectory,
    );
    if (opts.homeDirectory && opts.accountsDirectory)
      this.accounts = new CodexAccountHomes(
        this.servers,
        deps.now,
        (id) => this.homes.get(id) ?? null,
        (home, quota) => {
          this.lastQuota.set(home, quota);
        },
      );
  }

  get capabilities(): EngineCapabilities {
    return { ...CODEX_CAPABILITIES, cliVersion: this.version };
  }
  async probe(): Promise<EngineCapabilities> {
    this.version = await this.cliVersion();
    return this.capabilities;
  }

  protected sessionSettled(): void {
    this.servers.reap();
  }

  private async userMcpServers(srv: CodexServer, cwd: string): Promise<string[]> {
    if (srv.userMcpServers) return srv.userMcpServers;
    try {
      const res = await srv.peer.request<{ config?: { mcp_servers?: unknown } }>('config/read', { includeLayers: false, cwd }, 30000);
      const m = res?.config?.mcp_servers;
      srv.userMcpServers = Array.isArray(m) ? m.map(String) : m && typeof m === 'object' ? Object.keys(m) : [];
    } catch {
      srv.userMcpServers = [];
    }
    return srv.userMcpServers;
  }

  private onServerExit(srv: CodexServer, info: { code: number | null; signal: string | null; error: string | null }): void {
    this.untrackPid(srv.proc.pid);
    for (const sid of srv.sessions) {
      const s = this.sessions.get(sid);
      if (!s) continue;
      if (s.frozen.size > 0)
        this.control.emit({ type: 'write_lock', sessionId: sid, frozen: false, reason: 'app-server 已退出，其子进程随进程组结束' });
      this.emitCrash(sid, s.turn, s.closing, info, `codex app-server exited (code=${info.code}, signal=${info.signal})`);
      this.sessions.delete(sid);
      this.byThread.delete(s.threadId);
    }
  }

  async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    const key = opts.permission === 'read_only' ? 'shared' : `seat:${opts.sessionId}`;
    return this.servers.locks.run(key, async () => this.openThread(opts, await this.servers.acquire(key, opts.cwd)));
  }

  private async openThread(opts: SessionOpenOptions, srv: CodexServer): Promise<SessionHandle> {
    const perm = codexPermission(opts.permission);
    const profile =
      perm.sandbox === 'workspace-write' ? ('workspace' as const) : perm.sandbox === 'read-only' ? ('read-only' as const) : null;
    const config = buildCodexThreadConfig({
      mcpServers: opts.mcpServers,
      trimUserExtensions: opts.trimUserExtensions,
      userMcpServers: opts.trimUserExtensions ? await this.userMcpServers(srv, opts.cwd) : [],
      userSkillPaths: opts.trimUserExtensions
        ? await listUserSkillPaths((m, p) => srv.peer.request(m, p as object, 30000), opts.cwd).catch(async (err: unknown) => {
            if (srv.key !== 'shared' && srv.sessions.size === 0) await srv.proc.close();
            throw err;
          })
        : [], // close an idle private server; the shared one stays
      keepMcpServers: this.keepMcp,
      addDirs: opts.addDirs,
      profile,
      grants: opts.grants,
      denyRead: [
        ...(this.deps.protectedPaths ?? []),
        ...[this.servers.local?.directory, this.servers.accountsDirectory].filter((d) => d !== undefined),
      ],
    });
    const common = {
      cwd: opts.cwd,
      model: opts.modelId || null,
      approvalPolicy: perm.approvalPolicy,
      ...(profile ? {} : { sandbox: perm.sandbox }),
      config,
      developerInstructions: opts.systemAppend,
    };
    let res: v2.ThreadResumeResponse | v2.ThreadStartResponse;
    if (opts.resumeNativeId) {
      this.servers.local?.importSession(opts.resumeNativeId);
      res = await this.resumeThread(srv, { threadId: opts.resumeNativeId, excludeTurns: true, ...common });
    } else {
      res = await srv.peer.request('thread/start', common as v2.ThreadStartParams, 120000);
    }
    const threadId = res?.thread?.id;
    if (!threadId) throw new AdapterError('protocol', 'codex thread/start returned no thread id');
    const handle: SessionHandle = { sessionId: opts.sessionId, backend: this.backend, nativeId: threadId, pid: srv.proc.pid };
    const s: CodexSession = {
      handle,
      opts,
      server: srv,
      resumeParams: { threadId, excludeTurns: true, ...common },
      threadId,
      modelId: res.model ?? opts.modelId,
      configuredModelId: opts.modelId,
      effort: opts.effort,
      turn: null,
      compactRequested: false,
      items: new Map(),
      approvals: new Map(),
      lastUsed: null,
      lastTotal: null,
      estimateNextUsage: false,
      compacting: false,
      compactPre: null,
      frozen: new Set(),
      empty: !opts.resumeNativeId,
      closing: false,
    };
    this.sessions.set(opts.sessionId, s);
    this.byThread.set(threadId, s);
    srv.sessions.add(opts.sessionId);
    this.emitEv(opts.sessionId, null, { type: 'session_ready', nativeId: threadId, modelId: s.modelId, tools: null, mcpServers: null });
    return handle;
  }

  private async resumeThread(srv: CodexServer, params: v2.ThreadResumeParams): Promise<v2.ThreadResumeResponse> {
    let onClosed!: () => void;
    const closed = new Promise<void>((r) => {
      onClosed = r;
    });
    const resources = new DisposableStore();
    resources.add(
      srv.peer.notifications.on((n) => {
        if (n.method === 'thread/closed' && (n.params as v2.ThreadClosedNotification | null)?.threadId === params.threadId) onClosed();
      }),
    );
    resources.add(srv.proc.onExit(onClosed));
    const resume = () => srv.peer.request<v2.ThreadResumeResponse>('thread/resume', params, 120000);
    try {
      const pending = srv.unsubscribing.get(params.threadId);
      if (pending) await pending;
      try {
        return await resume();
      } catch (err) {
        if (!(err instanceof JsonRpcError) || !/\bthread \S+ is closing\b/i.test(err.message)) throw err;
        const timer = setTimeout(onClosed, 10000).unref();
        resources.add(() => clearTimeout(timer));
        await closed;
        return await resume();
      }
    } finally {
      resources.dispose();
    }
  }

  private get(handle: SessionHandle): CodexSession {
    return this.requireSession(this.sessions, handle);
  }

  private input(input: UserTurnInput): v2.UserInput[] {
    return [
      { type: 'text', text: input.text, text_elements: [] } as v2.UserInput,
      ...(input.images ?? []).map((p) => ({ type: 'localImage', path: p }) as v2.UserInput),
    ];
  }

  private async withCurrentServer<T>(handle: SessionHandle, run: (s: CodexSession) => Promise<T>): Promise<T> {
    const s = this.get(handle);
    return this.servers.locks.run(s.server.key, async () => {
      this.get(handle);
      // Leftover commands belong to the process they started in, whichever account is active.
      const srv = s.frozen.size > 0 && !s.server.peer.isClosed ? s.server : await this.servers.acquire(s.server.key, s.opts.cwd);
      if (srv !== s.server) {
        await this.leaveServer(s);
        const params = { ...s.resumeParams, model: s.configuredModelId || null };
        const res = await this.resumeThread(srv, params).catch((err: unknown) => {
          if (!s.empty) throw err;
          return this.replaceEmptyThread(s, srv, params);
        });
        if (res.thread.id !== s.threadId) throw new AdapterError('protocol', '恢复的会话与原会话不一致');
        s.server = srv;
        srv.sessions.add(handle.sessionId);
        s.handle.pid = srv.proc.pid;
      }
      this.homes.set(handle.sessionId, srv.home);
      return run(s);
    });
  }

  /** Codex stores a thread only once a turn ran in it, so an unused one cannot follow the seat to another process. */
  private async replaceEmptyThread(s: CodexSession, srv: CodexServer, params: v2.ThreadResumeParams): Promise<v2.ThreadStartResponse> {
    const { threadId: _old, excludeTurns: _none, ...start } = params;
    const res = await srv.peer.request<v2.ThreadStartResponse>('thread/start', start, 120000);
    const id = res?.thread?.id;
    if (!id) throw new AdapterError('protocol', 'codex thread/start returned no thread id');
    this.byThread.delete(s.threadId);
    s.threadId = s.handle.nativeId = s.resumeParams.threadId = id;
    this.byThread.set(id, s);
    this.emitEv(s.handle.sessionId, null, { type: 'session_ready', nativeId: id, modelId: s.modelId, tools: null, mcpServers: null });
    return res;
  }

  /** Unloads the thread from the process it ran on, so only one process has it open; others' turns there go on. */
  private async leaveServer(s: CodexSession): Promise<void> {
    const old = s.server;
    old.sessions.delete(s.handle.sessionId);
    if (!old.peer.isClosed) await this.unsubscribeThread(old, s.threadId);
    this.servers.reap();
  }

  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> {
    return this.withCurrentServer(handle, async (s) => {
      if (s.turn) throw new AdapterError('busy', 'a turn is already running; use steer()');
      const params: v2.TurnStartParams = {
        threadId: s.threadId,
        input: this.input(input),
        model: s.modelId || null,
        ...(s.effort && CODEX_EFFORTS.has(s.effort) ? { effort: s.effort } : {}),
      };
      const res = await s.server.peer.request<{ turn?: { id?: string } }>('turn/start', params, 120000);
      const id = String(res?.turn?.id ?? '') as TurnId;
      if (!id) throw new AdapterError('protocol', 'turn/start returned no turn id');
      this.beginTurn(s, id, false);
      return id;
    });
  }

  async steer(handle: SessionHandle, input: UserTurnInput): Promise<void> {
    const s = this.get(handle),
      turn = s.turn;
    if (!turn || turn.compact) throw new AdapterError('not_running', 'no running turn to steer');
    await s.server.peer.request(
      'turn/steer',
      { threadId: s.threadId, expectedTurnId: turn.id, input: this.input(input) } as v2.TurnSteerParams,
      60000,
    );
    if (s.turn === turn) this.emitEv(s.handle.sessionId, turn.id, { type: 'steer_accepted', text: input.text });
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (!s.turn) return;
    s.turn.interrupted = true;
    await s.server.peer.request('turn/interrupt', { threadId: s.threadId, turnId: s.turn.id } as v2.TurnInterruptParams, 30000);
  }

  async respondApproval(handle: SessionHandle, nativeRequestId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.get(handle);
    const a = s.approvals.get(nativeRequestId);
    if (!a || s.server.peer.isClosed) throw new AdapterError('unknown_session', `approval ${nativeRequestId} is no longer pending`);
    s.approvals.delete(nativeRequestId);
    if (a.method === 'item/permissions/requestApproval') {
      const scope: v2.PermissionGrantScope = decision.decision === 'allow' && decision.scope === 'session' ? 'session' : 'turn';
      const permissions: v2.GrantedPermissionProfile = {};
      if (decision.decision === 'allow' && a.requestedPermissions) {
        if (a.requestedPermissions.network) permissions.network = a.requestedPermissions.network;
        if (a.requestedPermissions.fileSystem) permissions.fileSystem = a.requestedPermissions.fileSystem;
      }
      s.server.peer.respond(a.rpcId, { permissions, scope } as v2.PermissionsRequestApprovalResponse);
      return;
    }
    s.server.peer.respond(a.rpcId, {
      decision: decision.decision === 'deny' ? 'decline' : decision.scope === 'session' ? 'acceptForSession' : 'accept',
    });
  }

  async compact(handle: SessionHandle): Promise<void> {
    return this.withCurrentServer(handle, async (s) => {
      if (s.turn) throw new AdapterError('busy', 'cannot compact while a turn is running');
      s.compactRequested = true;
      try {
        await s.server.peer.request('thread/compact/start', { threadId: s.threadId } as v2.ThreadCompactStartParams, 60000);
      } catch (err) {
        s.compactRequested = false;
        throw err;
      }
    });
  }

  compactMode(): 'native' | 'summary_relay' {
    return 'native';
  }
  isTurnActive(handle: SessionHandle): boolean {
    const s = this.sessions.get(handle.sessionId);
    return !!(s?.turn || s?.compactRequested);
  }

  async setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void> {
    const s = this.get(handle);
    s.modelId = s.configuredModelId = modelId;
    s.effort = effort;
  }

  async close(handle: SessionHandle): Promise<void> {
    const s = this.sessions.get(handle.sessionId);
    if (!s) return;
    return this.servers.locks.run(s.server.key, async () => {
      if (!this.sessions.has(handle.sessionId)) return;
      s.closing = true;
      const hadFreeze = s.frozen.size > 0,
        srv = s.server;
      srv.sessions.delete(s.handle.sessionId);
      this.sessions.delete(s.handle.sessionId);
      this.byThread.delete(s.threadId);
      this.homes.delete(s.handle.sessionId);
      if (srv.key === 'shared') {
        if (!srv.peer.isClosed) await this.unsubscribeThread(srv, s.threadId);
        this.servers.reap();
      } else {
        // A failed resume can leave a fresh private server without an attached thread.
        await this.servers.closeKey(srv.key);
        if (hadFreeze) {
          s.frozen.clear();
          this.control.emit({
            type: 'write_lock',
            sessionId: handle.sessionId,
            frozen: false,
            reason: '专属 app-server 已关闭，残留子进程随进程组终止',
          });
        }
      }
      this.emitEv(handle.sessionId, null, { type: 'session_closed', exitCode: null, signal: null });
    });
  }

  private async unsubscribeThread(srv: CodexServer, threadId: string): Promise<void> {
    const pending = srv.peer
      .request<v2.ThreadUnsubscribeResponse>('thread/unsubscribe', { threadId } as v2.ThreadUnsubscribeParams, 10000)
      .then(
        () => undefined,
        () => undefined,
      );
    srv.unsubscribing.set(threadId, pending);
    try {
      await pending;
    } finally {
      if (srv.unsubscribing.get(threadId) === pending) srv.unsubscribing.delete(threadId);
    }
  }

  async shutdown(): Promise<void> {
    for (const s of [...this.sessions.values()]) s.closing = true;
    await this.servers.shutdown();
  }

  async readQuota(): Promise<QuotaSnapshot[]> {
    const home = this.servers.activeHome;
    return this.servers.withServer(home, 60000, async (srv) => {
      const res = await srv.peer.request<unknown>('account/rateLimits/read', undefined, 60000);
      const snap = codexQuota(asRecord(res).rateLimits, this.deps.now());
      if (snap) this.lastQuota.set(home, snap);
      const known = snap ?? this.lastQuota.get(home);
      return known ? [known] : [];
    });
  }

  async listModels(): Promise<BackendModelList> {
    try {
      // Catalog reads must stay independent of pending thread unload/resume.
      const srv = this.servers.shared() ?? (await this.servers.locks.run('shared', () => this.servers.acquire('shared', os.homedir())));
      await srv.ready;
      const res = await srv.peer.request<unknown>('model/list', {}, 60000);
      const data = asRecord(res).data ?? [];
      if (!Array.isArray(data)) throw new Error('model/list returned a non-array data field');
      const models = data
        .map(asRecord)
        .filter((m) => !m.hidden)
        .map((m) => ({
          modelId: String(m.id ?? m.model),
          label: String(m.displayName ?? m.id),
          efforts: asArray(m.supportedReasoningEfforts)
            .map((e) => String(asRecord(e).reasoningEffort))
            .filter((e): e is Effort => CODEX_EFFORTS.has(e)),
          isDefault: m.isDefault === true,
          windowTokens: num(m.contextWindow ?? m.modelContextWindow) ?? undefined,
        }));
      return { backend: this.backend, models, fetchedAt: this.deps.now(), error: null };
    } catch (err) {
      return this.modelListError(err);
    }
  }
}
