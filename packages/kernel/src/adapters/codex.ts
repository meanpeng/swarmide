import os from 'node:os';
import type {
  ApprovalDecision, BackendModelList, Effort, EngineCapabilities, EngineSessionId, McpServerSpec, PermissionProfile,
  QuotaSnapshot, SessionHandle, SessionOpenOptions, TokenTotals, ToolStatus, TurnId, UserTurnInput,
} from '@swarmide/shared';
import type { v2 } from '@swarmide/shared/codex';
import { contextUsage, num, quotaStatus } from '../metrics/context';
import { JsonRpcError, JsonRpcPeer, type IncomingNotification, type IncomingRequest, type RpcId } from '../util/jsonrpc';
import { descendantsOf, killTree, matchOrphans, type OrphanItem } from '../util/proc';
import type { LineTransport } from '../util/transport';
import { childEnv } from './bins';
import { CodexHome } from './codex-home';
import type { ApprovalRaw } from './approval-raw';
import { AdapterBase, AdapterError, type AdapterDeps, type KernelAdapter } from './types';

type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

export const CODEX_CAPABILITIES: Omit<EngineCapabilities, 'cliVersion'> = {
  backend: 'codex', protocolVersion: 'app-server-v2', streaming: true, steer: 'native',
  interrupt: true, interruptKillsTools: false, compact: 'native', resume: true,
  hostApprovals: true, mcpInjection: true, contextUsage: 'reported', contextWindow: 'reported',
  quota: 'poll', liveModelSwitch: true, readOnlyEnforcement: 'cli', sandbox: 'cli',
};

const EFFORTS: ReadonlySet<string> = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

export function codexPermission(p: PermissionProfile): { sandbox: v2.SandboxMode; approvalPolicy: v2.AskForApproval } {
  return p === 'read_only' ? { sandbox: 'read-only', approvalPolicy: 'never' }
    : p === 'ask' ? { sandbox: 'workspace-write', approvalPolicy: 'untrusted' }
    : p === 'auto_edit' ? { sandbox: 'workspace-write', approvalPolicy: 'on-request' }
    : { sandbox: 'danger-full-access', approvalPolicy: 'never' };
}

export interface CodexConfigInput {
  mcpServers: McpServerSpec[];
  trimUserExtensions: boolean;
  userMcpServers: string[];
  keepMcpServers: string[];
  addDirs: string[];
}

export function buildCodexThreadConfig(o: CodexConfigInput): Record<string, JsonValue> {
  const cfg: Record<string, JsonValue> = {};
  const injected = new Set(o.mcpServers.map((s) => s.name));
  if (o.trimUserExtensions) {
    cfg['features.apps'] = false;
    cfg['features.plugins'] = false;
    for (const k of o.userMcpServers) if (!injected.has(k) && !o.keepMcpServers.includes(k)) cfg[`mcp_servers.${k}.enabled`] = false;
  }
  for (const s of o.mcpServers) {
    cfg[`mcp_servers.${s.name}.command`] = s.command;
    cfg[`mcp_servers.${s.name}.args`] = s.args;
    if (Object.keys(s.env).length > 0) cfg[`mcp_servers.${s.name}.env`] = s.env;
    cfg[`mcp_servers.${s.name}.startup_timeout_sec`] = 20;
    cfg[`mcp_servers.${s.name}.default_tools_approval_mode`] = 'approve';
  }
  if (o.addDirs.length > 0) cfg['sandbox_workspace_write.writable_roots'] = o.addDirs;
  return cfg;
}

interface CodexServer {
  key: string; proc: LineTransport; peer: JsonRpcPeer; ready: Promise<void>;
  userMcpServers: string[] | null; sessions: Set<EngineSessionId>; unsubscribing: Map<string, Promise<void>>;
}
interface TrackedItem { type: string; command?: string; cwd?: string; paths?: string[]; status: string; }
interface CodexTurn { id: TurnId; modelId: string; startedAt: number; interrupted: boolean; compact: boolean; totalAtStart: TokenTotals | null; }
interface CodexSession {
  handle: SessionHandle; opts: SessionOpenOptions; server: CodexServer; threadId: string;
  modelId: string; configuredModelId: string; effort: Effort | null; turn: CodexTurn | null;
  compactRequested: boolean; items: Map<string, TrackedItem>;
  approvals: Map<string, { rpcId: RpcId; method: string; requestedPermissions?: v2.RequestPermissionProfile }>;
  lastUsed: number | null; lastTotal: TokenTotals | null; estimateNextUsage: boolean;
  compacting: boolean; compactPre: number | null; frozen: Set<string>; closing: boolean;
}

export interface CodexAdapterOptions { keepMcpServers?: string[]; homeDirectory?: string; }

const IGNORED_NOTIFICATIONS = new Set([
  'thread/started', 'thread/status/changed', 'thread/settings/updated', 'thread/readState/changed',
  'thread/goal/cleared', 'thread/goal/updated', 'mcpServer/startupStatus/updated',
  'serverRequest/resolved', 'turn/diff/updated', 'item/fileChange/outputDelta', 'item/fileChange/patchUpdated',
  'item/reasoning/summaryPartAdded', 'item/mcpToolCall/progress', 'rawResponseItem/completed', 'thread/compacted',
]);

export class CodexAdapter extends AdapterBase implements KernelAdapter {
  readonly backend = 'codex' as const;
  private readonly servers = new Map<string, CodexServer>();
  private readonly sessions = new Map<EngineSessionId, CodexSession>();
  private readonly byThread = new Map<string, CodexSession>();
  private version = 'unknown';
  private lastQuota: QuotaSnapshot | null = null;
  private readonly keepMcp: string[];
  private readonly home: CodexHome | undefined;

  constructor(deps: AdapterDeps, opts: CodexAdapterOptions = {}) {
    super(deps);
    this.keepMcp = opts.keepMcpServers ?? ['magpie'];
    this.home = opts.homeDirectory ? new CodexHome(opts.homeDirectory, deps.env) : undefined;
  }

  get capabilities(): EngineCapabilities { return { ...CODEX_CAPABILITIES, cliVersion: this.version }; }
  async probe(): Promise<EngineCapabilities> { this.version = await this.cliVersion(); return this.capabilities; }

  private async server(key: string, cwd: string): Promise<CodexServer> {
    const existing = this.servers.get(key);
    if (existing && !existing.peer.isClosed) { await existing.ready; return existing; }
    const env = childEnv(this.deps.env);
    if (this.home) { this.home.prepare(); env.CODEX_HOME = env.CODEX_SQLITE_HOME = this.home.directory; }
    const proc = this.deps.spawn(this.requireBin(), ['app-server', '--listen', 'stdio://'], { cwd, env });
    const peer = new JsonRpcPeer(proc);
    const srv: CodexServer = { key, proc, peer, ready: Promise.resolve(), userMcpServers: null, sessions: new Set(), unsubscribing: new Map() };
    if (proc.pid) this.deps.pids.add({ pid: proc.pid, backend: this.backend, marker: 'app-server', startedAt: this.deps.now() });
    peer.notifications.on((n) => this.onNotification(srv, n));
    peer.requests.on((r) => this.onServerRequest(srv, r));
    proc.onExit((info) => this.onServerExit(srv, info));
    srv.ready = (async () => {
      await peer.request('initialize', { clientInfo: { name: 'swarmide', title: 'SwarmIDE', version: this.deps.clientVersion }, capabilities: { experimentalApi: true, requestAttestation: false } }, 60000);
      peer.notify('initialized');
    })();
    this.servers.set(key, srv);
    try { await srv.ready; } catch (err) {
      this.servers.delete(key);
      await proc.close(500);
      throw new AdapterError('protocol', `codex app-server initialize failed: ${(err as Error).message}`);
    }
    return srv;
  }

  private async userMcpServers(srv: CodexServer, cwd: string): Promise<string[]> {
    if (srv.userMcpServers) return srv.userMcpServers;
    try {
      const res = await srv.peer.request<{ config?: { mcp_servers?: unknown } }>('config/read', { includeLayers: false, cwd }, 30000);
      const m = res?.config?.mcp_servers;
      srv.userMcpServers = Array.isArray(m) ? m.map(String) : m && typeof m === 'object' ? Object.keys(m) : [];
    } catch { srv.userMcpServers = []; }
    return srv.userMcpServers;
  }

  private onServerExit(srv: CodexServer, info: { code: number | null; signal: string | null; error: string | null }): void {
    if (srv.proc.pid) this.deps.pids.remove(srv.proc.pid);
    if (this.servers.get(srv.key) === srv) this.servers.delete(srv.key);
    for (const sid of srv.sessions) {
      const s = this.sessions.get(sid);
      if (!s) continue;
      if (s.frozen.size > 0) this.control.emit({ type: 'write_lock', sessionId: sid, frozen: false, reason: 'app-server 已退出，其子进程随进程组结束' });
      this.emitCrash(sid, s.turn, s.closing, info, `codex app-server exited (code=${info.code}, signal=${info.signal})`);
      this.sessions.delete(sid);
      this.byThread.delete(s.threadId);
    }
  }

  async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    const srv = await this.server(opts.permission === 'read_only' ? 'shared' : `seat:${opts.sessionId}`, opts.cwd);
    const perm = codexPermission(opts.permission);
    const config = buildCodexThreadConfig({
      mcpServers: opts.mcpServers, trimUserExtensions: opts.trimUserExtensions,
      userMcpServers: opts.trimUserExtensions ? await this.userMcpServers(srv, opts.cwd) : [],
      keepMcpServers: this.keepMcp, addDirs: opts.addDirs,
    });
    const common = { cwd: opts.cwd, model: opts.modelId || null, approvalPolicy: perm.approvalPolicy, sandbox: perm.sandbox, config, developerInstructions: opts.systemAppend };
    let res: v2.ThreadResumeResponse | v2.ThreadStartResponse;
    if (opts.resumeNativeId) {
      this.home?.importSession(opts.resumeNativeId);
      res = await this.resumeThread(srv, { threadId: opts.resumeNativeId, excludeTurns: true, ...common });
    } else {
      res = await srv.peer.request('thread/start', common as v2.ThreadStartParams, 120000);
    }
    const threadId = res?.thread?.id;
    if (!threadId) throw new AdapterError('protocol', 'codex thread/start returned no thread id');
    const handle: SessionHandle = { sessionId: opts.sessionId, backend: this.backend, nativeId: threadId, pid: srv.proc.pid };
    const s: CodexSession = {
      handle, opts, server: srv, threadId, modelId: res.model ?? opts.modelId, configuredModelId: opts.modelId, effort: opts.effort,
      turn: null, compactRequested: false, items: new Map(), approvals: new Map(), lastUsed: null, lastTotal: null,
      estimateNextUsage: false, compacting: false, compactPre: null, frozen: new Set(), closing: false,
    };
    this.sessions.set(opts.sessionId, s);
    this.byThread.set(threadId, s);
    srv.sessions.add(opts.sessionId);
    this.emitEv(opts.sessionId, null, { type: 'session_ready', nativeId: threadId, modelId: s.modelId, tools: null, mcpServers: null });
    return handle;
  }

  private async resumeThread(srv: CodexServer, params: v2.ThreadResumeParams): Promise<v2.ThreadResumeResponse> {
    let onClosed!: () => void;
    const closed = new Promise<void>((r) => { onClosed = r; });
    const unsub = srv.peer.notifications.on((n) => {
      if (n.method === 'thread/closed' && (n.params as v2.ThreadClosedNotification | null)?.threadId === params.threadId) onClosed();
    });
    const unwatch = srv.proc.onExit(onClosed);
    const resume = () => srv.peer.request<v2.ThreadResumeResponse>('thread/resume', params, 120000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = srv.unsubscribing.get(params.threadId);
      if (pending) await pending;
      try { return await resume(); } catch (err) {
        if (!(err instanceof JsonRpcError) || !/\bthread \S+ is closing\b/i.test(err.message)) throw err;
        timer = setTimeout(onClosed, 10000);
        timer.unref();
        await closed;
        return await resume();
      }
    } finally { clearTimeout(timer); unsub(); unwatch(); }
  }

  private get(handle: SessionHandle): CodexSession {
    const s = this.sessions.get(handle.sessionId);
    if (!s) throw new AdapterError('unknown_session', `no codex session ${handle.sessionId}`);
    return s;
  }

  private input(input: UserTurnInput): v2.UserInput[] {
    return [
      { type: 'text', text: input.text, text_elements: [] } as v2.UserInput,
      ...(input.images ?? []).map((p) => ({ type: 'localImage', path: p } as v2.UserInput)),
    ];
  }

  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> {
    const s = this.get(handle);
    if (s.turn) throw new AdapterError('busy', 'a turn is already running; use steer()');
    const params: v2.TurnStartParams = { threadId: s.threadId, input: this.input(input), model: s.modelId || null, ...(s.effort && EFFORTS.has(s.effort) ? { effort: s.effort } : {}) };
    const res = await s.server.peer.request<{ turn?: { id?: string } }>('turn/start', params, 120000);
    const id = String(res?.turn?.id ?? '') as TurnId;
    if (!id) throw new AdapterError('protocol', 'turn/start returned no turn id');
    this.beginTurn(s, id, false);
    return id;
  }

  private beginTurn(s: CodexSession, id: TurnId, compact: boolean): void {
    if (s.turn?.id === id) return;
    s.turn = { id, modelId: s.configuredModelId, startedAt: this.deps.now(), interrupted: false, compact, totalAtStart: s.lastTotal };
    this.emitEv(s.handle.sessionId, id, { type: 'turn_started' });
  }

  async steer(handle: SessionHandle, input: UserTurnInput): Promise<void> {
    const s = this.get(handle), turn = s.turn;
    if (!turn || turn.compact) throw new AdapterError('not_running', 'no running turn to steer');
    await s.server.peer.request('turn/steer', { threadId: s.threadId, expectedTurnId: turn.id, input: this.input(input) } as v2.TurnSteerParams, 60000);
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
    s.server.peer.respond(a.rpcId, { decision: decision.decision === 'deny' ? 'decline' : decision.scope === 'session' ? 'acceptForSession' : 'accept' });
  }

  async compact(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (s.turn) throw new AdapterError('busy', 'cannot compact while a turn is running');
    s.compactRequested = true;
    try { await s.server.peer.request('thread/compact/start', { threadId: s.threadId } as v2.ThreadCompactStartParams, 60000); }
    catch (err) { s.compactRequested = false; throw err; }
  }

  compactMode(): 'native' | 'summary_relay' { return 'native'; }
  isTurnActive(handle: SessionHandle): boolean { const s = this.sessions.get(handle.sessionId); return !!(s?.turn || s?.compactRequested); }

  async setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void> {
    const s = this.get(handle);
    s.modelId = s.configuredModelId = modelId;
    s.effort = effort;
  }

  async close(handle: SessionHandle): Promise<void> {
    const s = this.sessions.get(handle.sessionId);
    if (!s) return;
    s.closing = true;
    const hadFreeze = s.frozen.size > 0, srv = s.server;
    srv.sessions.delete(s.handle.sessionId);
    this.sessions.delete(s.handle.sessionId);
    this.byThread.delete(s.threadId);
    if (srv.key === 'shared') await this.unsubscribeThread(srv, s.threadId);
    else {
      await srv.proc.close();
      if (hadFreeze) {
        s.frozen.clear();
        this.control.emit({ type: 'write_lock', sessionId: handle.sessionId, frozen: false, reason: '专属 app-server 已关闭，残留子进程随进程组终止' });
      }
    }
    this.emitEv(handle.sessionId, null, { type: 'session_closed', exitCode: null, signal: null });
  }

  private async unsubscribeThread(srv: CodexServer, threadId: string): Promise<void> {
    const pending = srv.peer.request<v2.ThreadUnsubscribeResponse>('thread/unsubscribe', { threadId } as v2.ThreadUnsubscribeParams, 10000).then(() => undefined, () => undefined);
    srv.unsubscribing.set(threadId, pending);
    try { await pending; } finally { if (srv.unsubscribing.get(threadId) === pending) srv.unsubscribing.delete(threadId); }
  }

  async shutdown(): Promise<void> {
    for (const s of [...this.sessions.values()]) s.closing = true;
    await Promise.all([...this.servers.values()].map((srv) => srv.proc.close()));
  }

  async readQuota(): Promise<QuotaSnapshot[]> {
    const srv = await this.server('shared', os.homedir());
    const res = await srv.peer.request<Record<string, any>>('account/rateLimits/read', undefined, 60000);
    const snap = codexQuota(res?.rateLimits, this.deps.now());
    if (snap) this.lastQuota = snap;
    return snap ? [snap] : this.lastQuota ? [this.lastQuota] : [];
  }

  async listModels(): Promise<BackendModelList> {
    try {
      const srv = await this.server('shared', os.homedir());
      const res = await srv.peer.request<{ data?: any[] }>('model/list', {}, 60000);
      const models = (res?.data ?? []).filter((m) => !m.hidden).map((m) => ({
        modelId: String(m.id ?? m.model), label: String(m.displayName ?? m.id),
        efforts: (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
          .map((e: any) => String(e.reasoningEffort)).filter((e: string) => EFFORTS.has(e)) as Effort[],
        isDefault: m.isDefault === true,
        windowTokens: num(m.contextWindow ?? m.modelContextWindow) ?? undefined,
      }));
      return { backend: this.backend, models, fetchedAt: this.deps.now(), error: null };
    } catch (err) {
      return { backend: this.backend, models: [], fetchedAt: this.deps.now(), error: (err as Error).message };
    }
  }

  private sessionFor(params: any): CodexSession | undefined {
    return typeof params?.threadId === 'string' ? this.byThread.get(params.threadId) : undefined;
  }

  private onServerRequest(srv: CodexServer, r: IncomingRequest): void {
    const p = (r.params ?? {}) as Record<string, any>;
    const s = this.sessionFor(p);
    const isApproval = r.method === 'item/commandExecution/requestApproval' || r.method === 'item/fileChange/requestApproval' || r.method === 'item/permissions/requestApproval';
    if (!s || !isApproval) {
      srv.peer.respondError(r.id, -32601, `SwarmIDE does not handle ${r.method}`);
      const first = s ?? [...srv.sessions].map((id) => this.sessions.get(id)).find(Boolean);
      if (first) this.emitEv(first.handle.sessionId, first.turn?.id ?? null, { type: 'raw', native: { method: r.method, params: r.params } });
      return;
    }
    const nativeId = String(r.id);
    const requestedPermissions = r.method === 'item/permissions/requestApproval' ? (p.permissions as v2.RequestPermissionProfile | undefined) : undefined;
    s.approvals.set(nativeId, { rpcId: r.id, method: r.method, requestedPermissions });
    const item = typeof p.itemId === 'string' ? s.items.get(p.itemId) : undefined;
    const command = typeof p.command === 'string' ? p.command : item?.command ?? null;
    const kind: ApprovalRaw['kind'] = r.method === 'item/commandExecution/requestApproval' ? 'command' : r.method === 'item/fileChange/requestApproval' ? 'file_change' : 'permission_escalation';
    const permFsPaths = [...(Array.isArray(requestedPermissions?.fileSystem?.read) ? requestedPermissions.fileSystem.read : []), ...(Array.isArray(requestedPermissions?.fileSystem?.write) ? requestedPermissions.fileSystem.write : [])].filter((x): x is string => typeof x === 'string' && x.length > 0);
    const paths = [...new Set([...(item?.paths ?? []), ...(typeof p.grantRoot === 'string' ? [p.grantRoot] : []), ...permFsPaths])];
    const turnId = (typeof p.turnId === 'string' ? p.turnId : s.turn?.id ?? null) as TurnId | null;
    if (typeof p.itemId === 'string') this.emitEv(s.handle.sessionId, turnId, { type: 'tool_update', toolCallId: p.itemId, status: 'awaiting_approval' });
    this.emitEv(s.handle.sessionId, turnId, {
      type: 'approval_request', nativeRequestId: nativeId, toolCallId: typeof p.itemId === 'string' ? p.itemId : null,
      title: String(p.reason ?? (command ? `执行命令: ${command}` : kind === 'file_change' ? '修改文件' : '权限请求')),
      command, paths, rawInput: { tool: r.method, kind, swarmTool: false, input: p } as ApprovalRaw,
      options: [{ id: 'accept', kind: 'allow_once', label: '允许' }, { id: 'acceptForSession', kind: 'allow_always', label: '本会话内允许' }, { id: 'decline', kind: 'reject_once', label: '拒绝' }],
    });
  }

  private onNotification(srv: CodexServer, n: IncomingNotification): void {
    const p = (n.params ?? {}) as Record<string, any>;
    if (n.method === 'thread/closed') return;
    if (n.method === 'account/rateLimits/updated') {
      const snap = codexQuota(p.rateLimits ?? p, this.deps.now());
      if (snap) {
        this.lastQuota = snap;
        const first = [...srv.sessions].map((id) => this.sessions.get(id)).find(Boolean);
        if (first) this.emitEv(first.handle.sessionId, null, { type: 'quota', snapshot: snap });
      }
      return;
    }
    const s = this.sessionFor(p);
    if (!s) return;
    const sid = s.handle.sessionId;
    const turnId = (typeof p.turnId === 'string' ? p.turnId : s.turn?.id ?? null) as TurnId | null;
    if (IGNORED_NOTIFICATIONS.has(n.method)) return;
    switch (n.method) {
      case 'thread/name/updated': {
        const title = String(p.threadName ?? p.name ?? p.title ?? '').trim();
        if (title) this.emitEv(sid, turnId, { type: 'title', title });
        return;
      }
      case 'turn/started': {
        const id = String(p.turn?.id ?? '') as TurnId;
        if (!s.turn && id) this.beginTurn(s, id, s.compactRequested);
        s.compactRequested = false;
        return;
      }
      case 'item/agentMessage/delta':
        if (p.delta) this.emitEv(sid, turnId, { type: 'text_delta', messageId: p.itemId ?? null, text: String(p.delta) });
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (p.delta) this.emitEv(sid, turnId, { type: 'thought_delta', messageId: p.itemId ?? null, text: String(p.delta) });
        return;
      case 'item/commandExecution/outputDelta':
        if (p.itemId) this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: String(p.itemId), status: 'in_progress', outputDelta: String(p.delta ?? '') });
        return;
      case 'item/started': return this.onItem(s, turnId, p.item, false);
      case 'item/completed': return this.onItem(s, turnId, p.item, true);
      case 'turn/plan/updated':
        this.emitEv(sid, turnId, {
          type: 'plan',
          entries: (Array.isArray(p.plan) ? p.plan : []).map((e: any) => ({ content: String(e.step ?? e.content ?? ''), status: e.status === 'completed' ? 'completed' : e.status === 'inProgress' || e.status === 'in_progress' ? 'in_progress' : 'pending' })),
        });
        return;
      case 'thread/tokenUsage/updated': return this.onTokenUsage(s, turnId, p.tokenUsage);
      case 'turn/completed': return this.onTurnCompleted(s, p.turn ?? {});
      case 'error': {
        const quota = isQuotaError(p.error ?? p);
        this.emitEv(sid, turnId, { type: 'error', kind: quota ? 'quota' : 'backend', message: String(p.error?.message ?? p.message ?? 'codex error'), retryable: p.willRetry === true || quota });
        return;
      }
      default:
        this.emitEv(sid, turnId, { type: 'raw', native: { method: n.method, params: n.params } });
    }
  }

  private onItem(s: CodexSession, turnId: TurnId | null, item: any, completed: boolean): void {
    if (!item || typeof item !== 'object') return;
    const sid = s.handle.sessionId, id = String(item.id ?? ''), type = String(item.type ?? '');
    const status = String(item.status ?? (completed ? 'completed' : 'inProgress'));
    const tracked: TrackedItem = s.items.get(id) ?? { type, status };
    tracked.status = completed ? status : 'inProgress';
    if (typeof item.command === 'string') tracked.command = item.command;
    if (typeof item.cwd === 'string') tracked.cwd = item.cwd;
    if (Array.isArray(item.changes)) tracked.paths = item.changes.map((c: any) => String(c.path ?? '')).filter(Boolean);
    s.items.set(id, tracked);
    if (completed && s.frozen.has(id)) {
      s.frozen.delete(id);
      if (s.frozen.size === 0) this.control.emit({ type: 'write_lock', sessionId: sid, frozen: false, reason: '中断后残留命令已结束' });
    }
    switch (type) {
      case 'agentMessage':
        if (completed && item.text) this.emitEv(sid, turnId, { type: 'message', messageId: id, text: String(item.text) });
        return;
      case 'commandExecution':
        if (!completed) this.emitEv(sid, turnId, { type: 'tool_call', toolCallId: id, name: 'shell', kind: 'execute', title: String(item.command ?? 'command'), input: { command: item.command, cwd: item.cwd }, status: 'in_progress' });
        else this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status: mapStatus(status), ...(item.aggregatedOutput ? { output: String(item.aggregatedOutput) } : {}), ...(status === 'failed' ? { error: `exit ${item.exitCode ?? '?'}` } : {}) });
        return;
      case 'fileChange':
        if (!completed) this.emitEv(sid, turnId, { type: 'tool_call', toolCallId: id, name: 'apply_patch', kind: 'edit', title: `修改 ${tracked.paths?.join(', ') ?? ''}`.trim(), input: item.changes ?? null, status: 'in_progress' });
        else {
          for (const c of Array.isArray(item.changes) ? item.changes : [])
            this.emitEv(sid, turnId, { type: 'diff', toolCallId: id, path: String(c.path ?? ''), unifiedDiff: typeof c.diff === 'string' ? c.diff : typeof c.unified_diff === 'string' ? c.unified_diff : null });
          this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status: mapStatus(status) });
        }
        return;
      case 'mcpToolCall': {
        const name = `${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`;
        if (!completed) this.emitEv(sid, turnId, { type: 'tool_call', toolCallId: id, name, kind: 'mcp', title: name, input: item.arguments ?? null, status: 'in_progress' });
        else this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status: mapStatus(status), ...(item.error ? { error: JSON.stringify(item.error) } : { output: JSON.stringify(item.result ?? null) }) });
        return;
      }
      case 'webSearch':
        if (!completed) this.emitEv(sid, turnId, { type: 'tool_call', toolCallId: id, name: 'web_search', kind: 'fetch', title: String(item.query ?? 'web search'), input: item, status: 'in_progress' });
        else this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status: 'completed' });
        return;
      case 'contextCompaction':
        if (!completed) { s.compacting = true; s.compactPre = s.lastUsed; }
        else { s.compacting = false; s.estimateNextUsage = true; this.emitEv(sid, turnId, { type: 'compacted', preTokens: s.compactPre ?? s.lastUsed, postTokens: null, native: true }); s.compactPre = null; }
        return;
      case 'userMessage': case 'reasoning': return;
      default: if (completed) this.emitEv(sid, turnId, { type: 'raw', native: { item } });
    }
  }

  private onTokenUsage(s: CodexSession, turnId: TurnId | null, tu: any): void {
    if (!tu) return;
    const total = tu.total ?? {};
    s.lastTotal = {
      inputTokens: num(total.inputTokens), cachedInputTokens: num(total.cachedInputTokens),
      cacheWriteTokens: num(total.cacheWriteInputTokens), outputTokens: num(total.outputTokens),
      reasoningTokens: num(total.reasoningOutputTokens),
    };
    const used = num(tu.last?.totalTokens);
    const prov = s.compacting || s.estimateNextUsage ? 'estimated' : 'reported';
    if (!s.compacting) s.estimateNextUsage = false;
    if (used !== null) s.lastUsed = used;
    this.emitEv(s.handle.sessionId, turnId, { type: 'usage', modelId: s.turn?.modelId ?? s.configuredModelId, context: contextUsage(used, num(tu.modelContextWindow), prov, 'reported', this.deps.now()), turnTotals: null, sessionTotals: s.lastTotal });
  }

  private onTurnCompleted(s: CodexSession, turn: any): void {
    const sid = s.handle.sessionId, id = String(turn.id ?? s.turn?.id ?? '') as TurnId;
    const current = s.turn, status = String(turn.status ?? 'completed');
    const stop = status === 'interrupted' || current?.interrupted ? 'interrupted'
      : status === 'failed' ? (isQuotaError(turn.error) ? 'quota_exhausted' : 'error') : 'end_turn';
    if (stop === 'quota_exhausted' || stop === 'error')
      this.emitEv(sid, id, { type: 'error', kind: stop === 'quota_exhausted' ? 'quota' : 'backend', message: String(turn.error?.message ?? `turn ${status}`), retryable: true });
    const totals = diffTotals(current?.totalAtStart ?? null, s.lastTotal);
    const orphans: OrphanItem[] = stop === 'interrupted'
      ? [...s.items].filter(([, it]) => it.type === 'commandExecution' && it.status === 'inProgress' && it.command && it.cwd).map(([itemId, it]) => ({ id: itemId, command: it.command!, cwd: it.cwd! }))
      : [];
    s.turn = null;
    s.approvals.clear();
    this.emitEv(sid, id, { type: 'turn_end', stopReason: stop, totals: current?.compact ? null : totals, durationMs: num(turn.durationMs) });
    if (orphans.length > 0) this.reapOrphans(s, orphans);
    for (const [k, v] of s.items) if (v.status !== 'inProgress') s.items.delete(k);
  }

  reapOrphans(s: CodexSession, orphans: OrphanItem[]): { killed: number[]; unresolved: string[] } {
    const sid = s.handle.sessionId, rootPid = s.server.proc.pid, killed: number[] = [];
    let unresolved = orphans.map((o) => o.id);
    try {
      if (rootPid) {
        const insp = this.deps.inspector, rows = insp.list(), desc = descendantsOf(rootPid, rows);
        const m = matchOrphans(rootPid, rows, insp.cwdOf(desc.map((d) => d.pid)), orphans);
        for (const proc of m.matched.values()) killed.push(...killTree(insp, proc, rows, 'SIGTERM'));
        unresolved = m.unresolved.map((u) => u.item.id);
        if (killed.length > 0) setTimeout(() => { for (const pid of killed) if (insp.isAlive(pid)) insp.kill(pid, 'SIGKILL'); }, 2000).unref?.();
      }
    } catch (err) {
      unresolved = orphans.map((o) => o.id);
      this.emitEv(sid, null, { type: 'raw', native: { swarm: 'orphan_scan_failed', error: (err as Error).message } });
    }
    if (unresolved.length > 0) {
      for (const id of unresolved) s.frozen.add(id);
      const cmds = orphans.filter((o) => unresolved.includes(o.id)).map((o) => o.command).join(' | ');
      this.control.emit({ type: 'write_lock', sessionId: sid, frozen: true, reason: `Codex 中断后仍有命令无法唯一匹配到进程，已冻结该职位工作树写锁：${cmds}` });
      this.emitEv(sid, null, { type: 'error', kind: 'backend', message: `中断后残留命令无法唯一匹配（${unresolved.length} 个），写锁已冻结`, retryable: false });
    }
    return { killed, unresolved };
  }
}

const mapStatus = (s: string): ToolStatus => s === 'failed' ? 'failed' : s === 'declined' ? 'denied' : s === 'inProgress' ? 'in_progress' : 'completed';
const isQuotaError = (err: any): boolean => !!err && (/usageLimit|rateLimit|quota/i.test(JSON.stringify(err.codexErrorInfo ?? err.code ?? '')) || /usage limit|rate limit|quota/i.test(String(err.message ?? '')));

function diffTotals(start: TokenTotals | null, end: TokenTotals | null): TokenTotals | null {
  if (!end) return null;
  const d = (a: number | null, b: number | null) => (b === null ? null : a === null ? b : Math.max(0, b - a));
  return {
    inputTokens: d(start?.inputTokens ?? null, end.inputTokens), cachedInputTokens: d(start?.cachedInputTokens ?? null, end.cachedInputTokens),
    cacheWriteTokens: d(start?.cacheWriteTokens ?? null, end.cacheWriteTokens), outputTokens: d(start?.outputTokens ?? null, end.outputTokens),
    reasoningTokens: d(start?.reasoningTokens ?? null, end.reasoningTokens),
  };
}

export function codexQuota(rl: any, now: number): QuotaSnapshot | null {
  if (!rl || typeof rl !== 'object') return null;
  const windows = (['primary', 'secondary'] as const).flatMap((name) => {
    const w = rl[name];
    if (!w) return [];
    const used = num(w.usedPercent), frac = used !== null ? used / 100 : null, resets = num(w.resetsAt);
    const exhausted = rl.rateLimitReachedType && String(rl.rateLimitReachedType).toLowerCase().includes(name);
    return [{ name, windowMinutes: num(w.windowDurationMins), usedFraction: frac, resetsAt: resets !== null ? resets * 1000 : null, status: exhausted ? ('exhausted' as const) : quotaStatus(frac) }];
  });
  return { backend: 'codex', group: null, plan: typeof rl.planType === 'string' ? rl.planType : null, windows, provenance: 'reported', fetchedAt: now };
}
