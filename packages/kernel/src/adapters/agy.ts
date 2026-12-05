import os from 'node:os';
import type {
  ApprovalDecision, ApprovalOption, BackendModelList, Effort, EngineCapabilities, EngineSessionId, PermissionProfile,
  QuotaSnapshot, QuotaWindow, SessionHandle, SessionOpenOptions, StopReason, ToolKind, ToolStatus, TurnId, UserTurnInput,
} from '@swarmide/shared';
import { contextUsage, num, quotaStatus } from '../metrics/context';
import { JsonRpcPeer, type IncomingNotification, type IncomingRequest, type RpcId } from '../util/jsonrpc';
import type { LineTransport } from '../util/transport';
import { childEnv } from './bins';
import { ApprovalDeliveryError, pathsFromInput, type ApprovalRaw } from './approval-raw';
import { AdapterBase, AdapterError, approvalKindFromTool, readImageBase64, toolKindFromName, type AdapterDeps, type KernelAdapter } from './types';

export const AGY_CAPABILITIES: Omit<EngineCapabilities, 'cliVersion'> = {
  backend: 'antigravity', protocolVersion: 'acp-1', streaming: true, steer: 'queued_next_turn',
  interrupt: true, interruptKillsTools: true, compact: 'native', resume: true,
  hostApprovals: true, mcpInjection: true, contextUsage: 'reported', contextWindow: 'reported',
  quota: 'poll', liveModelSwitch: true, readOnlyEnforcement: 'host_only', sandbox: 'none',
};

const TIERS = ['low', 'medium', 'high', 'xhigh'] as const;

export function composeAgyModelId(modelId: string, effort: Effort | null): string {
  if (!effort || effort === 'none' || !(TIERS as readonly string[]).includes(effort) || TIERS.some((t) => modelId.endsWith(`-${t}`))) return modelId;
  return `${modelId}-${effort}`;
}

export function splitAgyModelId(full: string): { model: string; tier: string | null } {
  for (const t of TIERS) if (full.endsWith(`-${t}`)) return { model: full.slice(0, -(t.length + 1)), tier: t };
  return { model: full, tier: null };
}

export const agyMode = (p: PermissionProfile): string => (p === 'auto_edit' ? 'accept-edits' : p === 'full_access' ? 'auto' : 'default');

const READ_LIKE: ReadonlySet<ToolKind> = new Set(['read', 'search', 'think']);

interface AgyTurn { id: TurnId; modelId: string; startedAt: number; interrupted: boolean; compact: boolean; text: string[]; }
interface AgySession {
  handle: SessionHandle; opts: SessionOpenOptions; acpId: string; modelId: string; front: Front;
  turn: AgyTurn | null; turnSeq: number; lastUsed: number | null; commands: Set<string> | null;
  compactPre: number | null; approvals: Map<string, { rpcId: RpcId; options: ApprovalOption[] }>;
  expected: { model: string; tier: string | null } | null; replaying: boolean; closing: boolean;
}
interface Front {
  proc: LineTransport; peer: JsonRpcPeer; ready: Promise<void>;
  opening: number; closing: Promise<void> | null; canClose: boolean; canResume: boolean;
  unattended: boolean; byAcp: Map<string, AgySession>;
}
interface AgyModel { modelId: string; name?: string; contextWindow?: unknown; modelContextWindow?: unknown; }

export class AgyAdapter extends AdapterBase implements KernelAdapter {
  readonly backend = 'antigravity' as const;
  private readonly fronts = new Map<boolean, Front>();
  private readonly sessions = new Map<EngineSessionId, AgySession>();
  private version = 'unknown';
  private plan: string | null = null;
  private modelCache: BackendModelList | null = null;
  private modelProbe: Promise<BackendModelList> | null = null;
  private stopping = false;
  private readonly knownCommands = new Map<string, string>();

  constructor(deps: AdapterDeps) { super(deps); }

  get capabilities(): EngineCapabilities { return { ...AGY_CAPABILITIES, cliVersion: this.version }; }
  async probe(): Promise<EngineCapabilities> { this.version = await this.cliVersion(); return this.capabilities; }

  private startFront(unattended: boolean): Front {
    const args = ['acp', '--stdio', '--process-per-session'];
    if (unattended) args.push('--dangerously-skip-permissions');
    const proc = this.deps.spawn(this.requireBin(), args, { cwd: os.homedir(), env: childEnv(this.deps.env) });
    const peer = new JsonRpcPeer(proc);
    const f: Front = { proc, peer, ready: Promise.resolve(), opening: 0, closing: null, canClose: false, canResume: false, unattended, byAcp: new Map() };
    if (proc.pid) this.deps.pids.add({ pid: proc.pid, backend: this.backend, marker: 'acp', startedAt: this.deps.now() });
    peer.notifications.on((n) => this.onNotification(f, n));
    peer.requests.on((r) => this.onRequest(f, r));
    proc.onExit((info) => this.onFrontExit(f, info));
    f.ready = (async () => {
      const res = await peer.request<Record<string, any>>(
        'initialize',
        { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'swarmide', version: this.deps.clientVersion } },
        60000,
      );
      const sc = res?.agentCapabilities?.sessionCapabilities ?? {};
      f.canClose = !!sc.close;
      f.canResume = !!sc.resume;
      if (typeof res?.agentInfo?.version === 'string' && this.version === 'unknown') this.version = res.agentInfo.version;
    })().catch((err: unknown) => { throw new AdapterError('protocol', `agy acp initialize failed: ${(err as Error).message}`); });
    this.fronts.set(unattended, f);
    return f;
  }

  private async closeIdleFront(f: Front): Promise<void> {
    if (this.fronts.get(f.unattended) === f && f.opening === 0 && f.byAcp.size === 0) await (f.closing ??= f.proc.close());
  }

  private onFrontExit(f: Front, info: { code: number | null; signal: string | null; error: string | null }): void {
    if (f.proc.pid) this.deps.pids.remove(f.proc.pid);
    if (this.fronts.get(f.unattended) !== f) return;
    this.fronts.delete(f.unattended);
    f.byAcp.clear();
    for (const s of this.sessions.values()) {
      if (s.front !== f) continue;
      this.sessions.delete(s.handle.sessionId);
      this.emitCrash(s.handle.sessionId, s.turn, s.closing, info, `agy acp exited (code=${info.code}, signal=${info.signal})`);
    }
  }

  async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    if (this.stopping) throw new AdapterError('not_running', 'agy adapter is shutting down');
    const unattended = opts.permission === 'full_access' && opts.unattended === true;
    const f = this.fronts.get(unattended) ?? this.startFront(unattended);
    if (f.closing) {
      await f.closing;
      if (this.fronts.get(unattended) === f) {
        if (!f.proc.exited) throw new AdapterError('unavailable', 'previous agy process is still closing');
        this.fronts.delete(unattended);
      }
      return this.open(opts);
    }
    f.opening += 1;
    try { await f.ready; return await this.openSession(f, opts); }
    finally { f.opening -= 1; await this.closeIdleFront(f); }
  }

  private async openSession(f: Front, opts: SessionOpenOptions): Promise<SessionHandle> {
    const mcpServers = opts.mcpServers.map((m) => ({ name: m.name, command: m.command, args: m.args, env: Object.entries(m.env).map(([name, value]) => ({ name, value })) }));
    const meta = opts.systemAppend ? { antigravity: { systemPrompt: { append: opts.systemAppend } } } : undefined;
    const handle: SessionHandle = { sessionId: opts.sessionId, backend: this.backend, nativeId: '', pid: f.proc.pid };
    const s: AgySession = {
      handle, opts, front: f, acpId: opts.resumeNativeId ?? '', modelId: composeAgyModelId(opts.modelId, opts.effort), turn: null, turnSeq: 0,
      lastUsed: null, commands: null, compactPre: null, approvals: new Map(), expected: null, replaying: false, closing: false,
    };
    const params = { cwd: opts.cwd, mcpServers, ...(meta ? { _meta: meta } : {}) };
    try {
      let res: Record<string, any>;
      if (opts.resumeNativeId) {
        if (f.byAcp.has(s.acpId)) throw new AdapterError('busy', 'agy session is already open');
        f.byAcp.set(s.acpId, s);
        const resumeParams = { ...params, sessionId: s.acpId };
        try {
          if (!f.canResume) throw new Error('resume unsupported');
          res = await f.peer.request('session/resume', resumeParams, 120000);
        } catch {
          s.replaying = true;
          res = await f.peer.request('session/load', resumeParams, 120000);
          s.replaying = false;
        }
      } else {
        res = await f.peer.request('session/new', params, 120000);
        s.acpId = String(res?.sessionId ?? '');
        if (!s.acpId) throw new AdapterError('protocol', 'session/new returned no sessionId');
        f.byAcp.set(s.acpId, s);
      }
      handle.nativeId = s.acpId;
      const rawTier = res?._meta?.antigravity?.tier;
      if (typeof rawTier === 'string' && rawTier) this.plan = rawTier;
      else if (rawTier && typeof rawTier === 'object' && typeof (rawTier as { name?: unknown }).name === 'string') this.plan = (rawTier as { name: string }).name;
      if (Array.isArray(res?.models?.availableModels) && res.models.availableModels.length > 0) this.modelCache = this.modelList(res.models.availableModels, res.models.currentModelId);
      await this.applyModel(f, s, s.modelId);
      await f.peer.request('session/set_mode', { sessionId: s.acpId, modeId: agyMode(opts.permission) }, 30000);
      if (this.fronts.get(f.unattended) !== f || this.stopping) throw new AdapterError('not_running', 'agy process closed during session setup');
    } catch (err) {
      if (f.byAcp.get(s.acpId) === s) {
        if (handle.nativeId) await this.closeNativeSession(f, s.acpId);
        f.byAcp.delete(s.acpId);
      }
      throw err instanceof AdapterError ? err : new AdapterError('protocol', (err as Error).message);
    }
    this.sessions.set(opts.sessionId, s);
    this.emitEv(opts.sessionId, null, {
      type: 'session_ready', nativeId: s.acpId, modelId: s.modelId, tools: null,
      mcpServers: opts.mcpServers.map((m) => ({ name: m.name, status: 'configured' })),
    });
    return handle;
  }

  private async applyModel(f: Front, s: AgySession, full: string): Promise<void> {
    s.expected = splitAgyModelId(full);
    try { await f.peer.request('session/set_model', { sessionId: s.acpId, modelId: full }, 30000); }
    catch (err) { s.expected = null; throw new AdapterError('unsupported', `agy rejected model ${full}: ${(err as Error).message}`); }
    s.modelId = full;
  }

  private modelList(list: AgyModel[], currentModelId?: string): BackendModelList {
    const groups = new Map<string, { label: string; efforts: Effort[]; windowTokens?: number }>();
    for (const m of list) {
      const { model, tier } = splitAgyModelId(String(m.modelId));
      const g = groups.get(model) ?? { label: String(m.name ?? model).replace(/\s*\((low|medium|high|xhigh)\)\s*$/i, ''), efforts: [] };
      if (tier && !g.efforts.includes(tier as Effort)) g.efforts.push(tier as Effort);
      const w = num(m.contextWindow ?? m.modelContextWindow);
      if (w !== null && w > 0) g.windowTokens = w;
      groups.set(model, g);
    }
    const current = typeof currentModelId === 'string' ? splitAgyModelId(currentModelId).model : null;
    return { backend: this.backend, models: [...groups].map(([modelId, g]) => ({ modelId, ...g, isDefault: modelId === current })), fetchedAt: this.deps.now(), error: null };
  }

  private get(handle: SessionHandle): AgySession {
    const s = this.sessions.get(handle.sessionId);
    if (!s) throw new AdapterError('unknown_session', `no agy session ${handle.sessionId}`);
    return s;
  }

  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> { return this.prompt(this.get(handle), input, false); }

  private async prompt(s: AgySession, input: UserTurnInput, compact: boolean): Promise<TurnId> {
    if (s.turn) throw new AdapterError('busy', 'a turn is already running (agy has no native steer)');
    const f = s.front;
    const id = `${s.acpId}:t${++s.turnSeq}` as TurnId;
    s.turn = { id, modelId: splitAgyModelId(s.modelId).model, startedAt: this.deps.now(), interrupted: false, compact, text: [] };
    this.emitEv(s.handle.sessionId, id, { type: 'turn_started' });
    const blocks: unknown[] = [{ type: 'text', text: input.text }];
    for (const img of input.images ?? []) {
      const b64 = readImageBase64(img);
      if (b64) blocks.push({ type: 'image', data: b64.data, mimeType: b64.mimeType });
    }
    f.peer.request<Record<string, any>>('session/prompt', { sessionId: s.acpId, prompt: blocks })
      .then((res) => this.finishTurn(s, id, res))
      .catch((err) => this.failTurn(s, id, err as Error));
    return id;
  }

  private finishTurn(s: AgySession, id: TurnId, res: Record<string, any>): void {
    const turn = s.turn?.id === id ? s.turn : null, sid = s.handle.sessionId, sr = String(res?.stopReason ?? 'end_turn');
    let stop: StopReason = sr === 'cancelled' || turn?.interrupted ? 'interrupted' : sr === 'max_tokens' ? 'max_tokens' : sr === 'refusal' ? 'refusal' : 'end_turn';
    if (turn && turn.text.length > 0) this.emitEv(sid, id, { type: 'message', messageId: null, text: turn.text.join('') });
    const u = res?.usage ?? null;
    const totals = u ? { inputTokens: num(u.inputTokens), cachedInputTokens: num(u.cachedReadTokens), cacheWriteTokens: num(u.cachedWriteTokens), outputTokens: num(u.outputTokens), reasoningTokens: num(u.thoughtTokens) } : null;
    if (turn?.compact) { if (stop === 'end_turn') s.compactPre = s.lastUsed; else if (stop !== 'interrupted') stop = 'error'; }
    s.turn = null;
    s.approvals.clear();
    this.emitEv(sid, id, { type: 'turn_end', stopReason: stop, totals: turn?.compact ? null : totals, durationMs: turn ? this.deps.now() - turn.startedAt : null });
  }

  private failTurn(s: AgySession, id: TurnId, err: Error): void {
    if (s.turn?.id !== id) return;
    const sid = s.handle.sessionId, quota = /quota|resource.?exhausted|rate.?limit|429|limit reached/i.test(err.message);
    this.emitEv(sid, id, { type: 'error', kind: quota ? 'quota' : 'backend', message: err.message, retryable: true });
    const startedAt = s.turn.startedAt;
    s.turn = null;
    s.approvals.clear();
    this.emitEv(sid, id, { type: 'turn_end', stopReason: quota ? 'quota_exhausted' : 'error', totals: null, durationMs: this.deps.now() - startedAt });
  }

  async steer(_handle: SessionHandle, _input: UserTurnInput): Promise<void> { throw new AdapterError('unsupported', 'agy has no native mid-turn input; the kernel queues it for the next turn'); }

  async interrupt(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (!s.turn) return;
    s.turn.interrupted = true;
    for (const [, a] of s.approvals) s.front.peer.respond(a.rpcId, { outcome: { outcome: 'cancelled' } });
    s.approvals.clear();
    s.front.peer.notify('session/cancel', { sessionId: s.acpId });
  }

  async respondApproval(handle: SessionHandle, nativeRequestId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.get(handle), a = s.approvals.get(nativeRequestId);
    if (!a || s.front.peer.isClosed) throw new AdapterError('unknown_session', `approval ${nativeRequestId} is no longer pending`);
    s.approvals.delete(nativeRequestId);
    const { optionId, refusedAllow } = pickOption(a.options, decision);
    s.front.peer.respond(a.rpcId, { outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } });
    if (optionId === null) throw new ApprovalDeliveryError('expired', 'Antigravity 未提供可用的审批选项，本次请求已取消');
    if (refusedAllow) throw new ApprovalDeliveryError('denied', 'Antigravity 未提供单次放行选项，本次请求已拒绝');
  }

  compactMode(handle: SessionHandle): 'native' | 'summary_relay' {
    const s = this.sessions.get(handle.sessionId);
    return !s ? 'summary_relay' : s.commands === null || s.commands.has('compact') ? 'native' : 'summary_relay';
  }

  async compact(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (this.compactMode(handle) !== 'native') throw new AdapterError('unsupported', 'agy does not advertise /compact; use summary relay');
    await this.prompt(s, { text: '/compact' }, true);
  }

  getAvailableCommands(): { name: string; description: string }[] {
    return [...this.knownCommands.entries()].map(([name, description]) => ({ name, description }));
  }

  isTurnActive(handle: SessionHandle): boolean { return !!this.sessions.get(handle.sessionId)?.turn; }

  async setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void> {
    const s = this.get(handle);
    await this.applyModel(s.front, s, composeAgyModelId(modelId, effort));
  }

  async close(handle: SessionHandle): Promise<void> {
    const s = this.sessions.get(handle.sessionId);
    if (!s || s.closing) return;
    s.closing = true;
    const f = s.front;
    if (s.turn) await this.interrupt(handle).catch(() => {});
    await this.closeNativeSession(f, s.acpId);
    if (this.sessions.get(handle.sessionId) !== s) return;
    this.sessions.delete(handle.sessionId);
    f.byAcp.delete(s.acpId);
    this.emitEv(handle.sessionId, null, { type: 'session_closed', exitCode: null, signal: null });
    await this.closeIdleFront(f);
  }

  private async closeNativeSession(f: Front, sessionId: string): Promise<void> {
    if (f.canClose) await f.peer.request('session/close', { sessionId }, 10000).catch(() => {});
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const s of this.sessions.values()) s.closing = true;
    await Promise.all([...this.fronts.values()].map((f) => f.closing ??= f.proc.close()));
  }

  async readQuota(): Promise<QuotaSnapshot[]> {
    const r = await this.deps.exec(this.requireBin(), ['usage', '--json'], { timeoutMs: 30000, env: childEnv(this.deps.env) });
    return parseAgyUsage(r.stdout, this.deps.now(), this.plan);
  }

  async listModels(): Promise<BackendModelList> {
    if (this.modelCache) return this.modelCache;
    this.modelProbe ??= this.probeModels().finally(() => { this.modelProbe = null; });
    return this.modelProbe;
  }

  private async probeModels(): Promise<BackendModelList> {
    try {
      const r = await this.deps.exec(this.requireBin(), ['models'], { timeoutMs: 15000, env: childEnv(this.deps.env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }) });
      if (r.code !== 0) throw new Error(`agy models exited with code ${r.code}`);
      const models = r.stdout.split(/\r?\n/).flatMap((line) => {
        const m = /^([a-z\d][a-z\d._-]*)\t([^\t]+)$/i.exec(line.trim());
        return m ? [{ modelId: m[1]!, name: m[2]!.trim() }] : [];
      });
      if (models.length === 0) throw new Error('agy returned no model list');
      return this.modelCache ?? this.modelList(models);
    } catch (err) {
      return this.modelCache ?? { backend: this.backend, models: [], fetchedAt: this.deps.now(), error: (err as Error).message };
    }
  }

  private onRequest(f: Front, r: IncomingRequest): void {
    const p = (r.params ?? {}) as Record<string, any>;
    const s = typeof p.sessionId === 'string' ? f.byAcp.get(p.sessionId) : undefined;
    if (r.method !== 'session/request_permission' || !s) {
      f.peer.respondError(r.id, -32601, `SwarmIDE does not handle ${r.method}`);
      if (s) this.emitEv(s.handle.sessionId, s.turn?.id ?? null, { type: 'raw', native: { method: r.method, params: r.params } });
      return;
    }
    const sid = s.handle.sessionId, turnId = s.turn?.id ?? null, tc = p.toolCall ?? {};
    const name = String(tc.name ?? tc.title ?? 'tool'), kind = acpKind(tc.kind, name);
    const options: ApprovalOption[] = (Array.isArray(p.options) ? p.options : [])
      .filter((o: any) => typeof o?.optionId === 'string' && o.optionId && ['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(o.kind))
      .map((o: any) => ({ id: o.optionId, kind: o.kind, label: String(o.name ?? o.optionId) }));
    const nativeId = String(r.id), swarmTool = name.startsWith('mcp_swarm_');
    const input = tc.rawInput ?? tc.args ?? null;
    const command = typeof input?.CommandLine === 'string' ? input.CommandLine : typeof input?.command === 'string' ? input.command : null;
    const paths = [...new Set([...pathsFromInput(input), ...(Array.isArray(tc.locations) ? tc.locations.map((l: any) => String(l.path ?? '')).filter(Boolean) : [])])];
    let auto: ApprovalRaw['autoDecision'];
    if (swarmTool) auto = { decision: 'allow', reason: '本地 swarm-mcp 工具，宿主自动批准' };
    else if (s.opts.permission === 'read_only' && !READ_LIKE.has(kind)) auto = { decision: 'deny', reason: '只读岗位：宿主拒绝写/执行（readOnlyEnforcement = host_only）' };
    if (auto || options.length === 0) {
      const { optionId, refusedAllow } = pickOption(options, auto?.decision === 'allow' ? { decision: 'allow', scope: 'once' } : { decision: 'deny', message: auto?.reason ?? '' });
      f.peer.respond(r.id, { outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } });
      if (optionId === null) auto = { decision: 'cancelled', reason: 'Antigravity 未提供可用的审批选项' };
      else if (refusedAllow) auto = { decision: 'deny', reason: 'Antigravity 未提供单次放行选项' };
    } else s.approvals.set(nativeId, { rpcId: r.id, options });
    const raw: ApprovalRaw = { tool: name, kind: approvalKindFromTool(kind), swarmTool, ...(READ_LIKE.has(kind) ? { readOnly: true } : {}), input, ...(auto ? { autoDecision: auto } : {}) };
    this.emitEv(sid, turnId, { type: 'approval_request', nativeRequestId: nativeId, toolCallId: tc.toolCallId ? String(tc.toolCallId) : null, title: String(tc.title ?? name), command, paths, rawInput: raw, options });
  }

  private onNotification(f: Front, n: IncomingNotification): void {
    if (n.method !== 'session/update') return;
    const p = (n.params ?? {}) as Record<string, any>;
    const s = typeof p.sessionId === 'string' ? f.byAcp.get(p.sessionId) : undefined;
    if (!s) return;
    const u = p.update ?? {}, sid = s.handle.sessionId, turnId = s.turn?.id ?? null;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (s.replaying || u.content?.type !== 'text') return;
        s.turn?.text.push(String(u.content.text ?? ''));
        this.emitEv(sid, turnId, { type: 'text_delta', messageId: null, text: String(u.content.text ?? '') });
        return;
      case 'agent_thought_chunk':
        if (!s.replaying && u.content?.type === 'text') this.emitEv(sid, turnId, { type: 'thought_delta', messageId: null, text: String(u.content.text ?? '') });
        return;
      case 'user_message_chunk': case 'current_mode_update': return;
      case 'session_info_update': {
        const title = typeof u.title === 'string' ? u.title.trim() : '';
        if (title) this.emitEv(sid, turnId, { type: 'title', title });
        return;
      }
      case 'tool_call': {
        if (s.replaying) return;
        const name = String(u.name ?? u.title ?? 'tool');
        this.emitEv(sid, turnId, { type: 'tool_call', toolCallId: String(u.toolCallId), name, kind: acpKind(u.kind, name), title: String(u.title ?? name), input: u.rawInput ?? u.args ?? null, status: acpStatus(u.status) });
        return;
      }
      case 'tool_call_update': {
        if (s.replaying) return;
        for (const c of Array.isArray(u.content) ? u.content : [])
          if (c?.type === 'diff' && u.status === 'completed') this.emitEv(sid, turnId, { type: 'diff', toolCallId: String(u.toolCallId), path: String(c.path ?? ''), unifiedDiff: null });
        const out = u.rawOutput === undefined ? undefined : typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput);
        const status = acpStatus(u.status);
        this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: String(u.toolCallId), status, ...(out !== undefined ? (status === 'failed' ? { error: out } : { output: out }) : {}) });
        return;
      }
      case 'plan':
        this.emitEv(sid, turnId, { type: 'plan', entries: (Array.isArray(u.entries) ? u.entries : []).map((e: any) => ({ content: String(e.content ?? ''), status: e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'in_progress' : 'pending' })) });
        return;
      case 'usage_update': {
        const used = num(u.used), size = num(u.size);
        this.emitEv(sid, turnId, { type: 'usage', modelId: s.turn?.modelId ?? splitAgyModelId(s.modelId).model, context: contextUsage(used, size, 'reported', 'reported', this.deps.now()), turnTotals: null });
        if (used !== null && s.compactPre !== null && !s.turn?.compact && used !== 0) {
          const pre = s.compactPre;
          s.compactPre = null;
          if (used < pre) this.emitEv(sid, turnId, { type: 'compacted', preTokens: pre, postTokens: used, native: true });
          else this.emitEv(sid, turnId, { type: 'error', kind: 'backend', message: `agy /compact 未确认：压缩后上下文 ${used} 未低于压缩前 ${pre}`, retryable: true });
        }
        if (used !== null) s.lastUsed = used;
        return;
      }
      case 'config_option_update': {
        if (!s.expected) return;
        const opts = Array.isArray(u.configOptions) ? u.configOptions : [];
        const model = opts.find((o: any) => o.id === 'model')?.currentValue;
        const tier = opts.find((o: any) => o.id === 'thought_level')?.currentValue ?? null;
        const exp = s.expected;
        s.expected = null;
        if (model !== exp.model || (exp.tier !== null && tier !== exp.tier))
          this.emitEv(sid, turnId, { type: 'error', kind: 'backend', message: `agy 模型确认不一致：期望 ${exp.model}${exp.tier ? `/${exp.tier}` : ''}，服务端为 ${model}/${tier}`, retryable: false });
        return;
      }
      case 'available_commands_update': {
        const list = Array.isArray(u.availableCommands) ? u.availableCommands : [];
        s.commands = new Set(list.map((c: any) => String(c.name)));
        for (const c of list) { const name = String(c?.name ?? '').trim(); if (name) this.knownCommands.set(name, String(c?.description ?? '').trim()); }
        return;
      }
      default: this.emitEv(sid, turnId, { type: 'raw', native: u });
    }
  }
}

const acpKind = (kind: unknown, name: string): ToolKind =>
  name.startsWith('mcp_') ? 'mcp' : ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch'].includes(String(kind ?? '')) ? (kind as ToolKind) : toolKindFromName(name);

const acpStatus = (s: unknown): ToolStatus => (s === 'pending' || s === 'in_progress' || s === 'completed' || s === 'failed' ? s : 'in_progress');

export function pickOption(options: ApprovalOption[], d: ApprovalDecision): { optionId: string | null; refusedAllow: boolean } {
  const find = (...kinds: ApprovalOption['kind'][]) => kinds.map((k) => options.find((x) => x.kind === k)).find(Boolean)?.id ?? null;
  const reject = () => find('reject_once', 'reject_always');
  if (d.decision !== 'allow') return { optionId: reject(), refusedAllow: false };
  const id = find('allow_once');
  return id ? { optionId: id, refusedAllow: false } : { optionId: reject(), refusedAllow: true };
}

export function parseAgyUsage(stdout: string, now: number, plan: string | null): QuotaSnapshot[] {
  const start = stdout.indexOf('{');
  if (start < 0) return [];
  let doc: any;
  try { doc = JSON.parse(stdout.slice(start)); } catch { return []; }
  const groups = doc?.command?.data?.groups ?? doc?.data?.groups ?? [];
  const minutes: Record<string, number> = { '5h': 300, weekly: 10080 };
  return (Array.isArray(groups) ? groups : []).map((g: any) => ({
    backend: 'antigravity' as const, group: String(g.name ?? ''), plan, provenance: 'reported' as const, fetchedAt: now,
    windows: (Array.isArray(g.buckets) ? g.buckets : []).map((b: any): QuotaWindow => {
      const rem = num(b.remaining_fraction), used = rem === null ? null : Math.max(0, Math.min(1, 1 - rem));
      const reset = typeof b.reset_time === 'string' ? Date.parse(b.reset_time) : NaN;
      return { name: String(b.id ?? b.name), windowMinutes: minutes[String(b.window)] ?? null, usedFraction: used, resetsAt: Number.isFinite(reset) ? reset : null, status: quotaStatus(used) };
    }),
  }));
}
