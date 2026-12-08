import os from 'node:os';
import type {
  ApprovalDecision, ApprovalOption, BackendModelList, Effort, EngineCapabilities, EngineSessionId, PermissionProfile,
  QuotaSnapshot, QuotaWindow, SessionHandle, SessionOpenOptions, SlashCommandItem, StopReason, TokenTotals, ToolKind, ToolStatus, TurnId, UserTurnInput,
} from '@swarmide/shared';
import { contextUsage, emptyTotals, num, quotaStatus } from '../metrics/context';
import { JsonRpcError, JsonRpcPeer, type IncomingNotification, type IncomingRequest, type RpcId } from '../util/jsonrpc';
import type { LineTransport } from '../util/transport';
import { childEnv } from './bins';
import { ApprovalDeliveryError, pathsFromInput, type ApprovalRaw } from './approval-raw';
import { agyHomeProfile, prepareAgyHome } from './agy-home';
import { resolveTmpDir } from './claude-sandbox';
import {
  AdapterBase, AdapterError, approvalKindFromTool, clamp01, parseIsoMs, parsePlanEntries,
  readImageBase64, toolKindFromName, type AdapterDeps, type KernelAdapter,
} from './types';

export const AGY_CAPABILITIES: Omit<EngineCapabilities, 'cliVersion'> = {
  backend: 'antigravity', protocolVersion: 'acp-1', streaming: true, steer: 'native',
  interrupt: true, interruptKillsTools: true, compact: 'native', resume: true,
  hostApprovals: true, mcpInjection: true, contextUsage: 'reported', contextWindow: 'reported',
  quota: 'poll', liveModelSwitch: true, readOnlyEnforcement: 'host_only', sandbox: 'none',
};

export interface AgyAdapterOptions {
  /**
   * Root of the Antigravity homes SwarmIDE owns (see agy-home.ts). When set, every `agy acp` runs on one of them
   * instead of `~/.gemini`, so read-only and the kernel's fixed denials are enforced by agy itself.
   */
  homeDirectory?: string;
}

/** agy's terminal sandbox runs on macOS and Linux; Windows falls back to asking before commands. */
const AGY_SANDBOX_PLATFORM = process.platform === 'darwin' || process.platform === 'linux';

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

interface PromptResult { stopReason?: string; usage?: Record<string, unknown>; }
type PromptReply = { result: PromptResult } | { error: Error };
interface PendingSteer {
  text: string; precedingChunks: number; resolve: () => void; reject: (error: Error) => void; result?: PromptResult;
}
interface AgyTurn {
  id: TurnId; modelId: string; startedAt: number; interrupted: boolean; compact: boolean;
  text: string[]; totals: TokenTotals | null; pendingSteer: PendingSteer | null;
}
interface AgySession {
  handle: SessionHandle; opts: SessionOpenOptions; acpId: string; modelId: string; configuredModelId: string; front: Front;
  turn: AgyTurn | null; turnSeq: number; lastUsed: number | null; commands: Set<string> | null;
  compactPre: number | null; approvals: Map<string, { rpcId: RpcId; options: ApprovalOption[] }>;
  expected: { model: string; tier: string | null } | null; replaying: boolean; closing: boolean; lastPlan: string | null;
}
interface Front {
  key: string;
  proc: LineTransport; peer: JsonRpcPeer; ready: Promise<void>;
  opening: number; closing: Promise<void> | null; canClose: boolean; canResume: boolean;
  unattended: boolean; byAcp: Map<string, AgySession>;
}
interface AgyModel { modelId: string; name?: string; contextWindow?: unknown; modelContextWindow?: unknown; }

export class AgyAdapter extends AdapterBase implements KernelAdapter {
  readonly backend = 'antigravity' as const;
  private readonly fronts = new Map<string, Front>();
  private readonly sessions = new Map<EngineSessionId, AgySession>();
  private plan: string | null = null;
  private modelCache: BackendModelList | null = null;
  private modelProbe: Promise<BackendModelList> | null = null;
  private stopping = false;
  private readonly knownCommands = new Map<string, string>();

  private readonly homeRoot: string | null;

  constructor(deps: AdapterDeps, opts: AgyAdapterOptions = {}) {
    super(deps);
    this.homeRoot = opts.homeDirectory ?? null;
  }

  get capabilities(): EngineCapabilities {
    if (!this.homeRoot) return { ...AGY_CAPABILITIES, cliVersion: this.version };
    return { ...AGY_CAPABILITIES, cliVersion: this.version, readOnlyEnforcement: 'cli', sandbox: AGY_SANDBOX_PLATFORM ? 'cli' : 'none' };
  }
  async probe(): Promise<EngineCapabilities> { this.version = await this.cliVersion(); return this.capabilities; }

  /** One `agy acp` process per (home, unattended): native rules live in the home, so profiles never share one. */
  private frontFor(opts: SessionOpenOptions): { key: string; unattended: boolean; home: string | null } {
    const unattended = opts.permission === 'full_access' && opts.unattended === true;
    if (!this.homeRoot) return { key: unattended ? 'unattended' : 'attended', unattended, home: null };
    const userHome = this.deps.env.HOME || os.homedir();
    const profile = agyHomeProfile({
      permission: opts.permission, member: opts.trimUserExtensions, sandbox: opts.sandbox === true && AGY_SANDBOX_PLATFORM, unattended,
      cwd: opts.cwd, userHome, tmpDir: resolveTmpDir(this.deps.env),
    });
    return { key: `${profile.key}${unattended ? ':unattended' : ''}`, unattended, home: prepareAgyHome(this.homeRoot, profile, userHome) };
  }

  private startFront(key: string, unattended: boolean, home: string | null): Front {
    const args = ['acp', '--stdio', '--process-per-session'];
    if (home) args.push('--gemini-dir', home);
    if (unattended) args.push('--dangerously-skip-permissions');
    const proc = this.deps.spawn(this.requireBin(), args, { cwd: os.homedir(), env: childEnv(this.deps.env) });
    const peer = new JsonRpcPeer(proc);
    const f: Front = { key, proc, peer, ready: Promise.resolve(), opening: 0, closing: null, canClose: false, canResume: false, unattended, byAcp: new Map() };
    this.trackPid(proc.pid, 'acp');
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
    this.fronts.set(key, f);
    return f;
  }

  private async closeIdleFront(f: Front): Promise<void> {
    if (this.fronts.get(f.key) === f && f.opening === 0 && f.byAcp.size === 0) await (f.closing ??= f.proc.close());
  }

  private onFrontExit(f: Front, info: { code: number | null; signal: string | null; error: string | null }): void {
    this.untrackPid(f.proc.pid);
    if (this.fronts.get(f.key) !== f) return;
    this.fronts.delete(f.key);
    f.byAcp.clear();
    for (const s of this.sessions.values()) {
      if (s.front !== f) continue;
      this.sessions.delete(s.handle.sessionId);
      s.turn?.pendingSteer?.reject(new AdapterError('not_running', 'agy process exited during steer'));
      this.emitCrash(s.handle.sessionId, s.turn, s.closing, info, `agy acp exited (code=${info.code}, signal=${info.signal})`);
    }
  }

  async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    if (this.stopping) throw new AdapterError('not_running', 'agy adapter is shutting down');
    let front: { key: string; unattended: boolean; home: string | null };
    try { front = this.frontFor(opts); } catch (err) { throw new AdapterError('unavailable', `cannot prepare the agy home: ${(err as Error).message}`); }
    const { key, unattended, home } = front;
    const f = this.fronts.get(key) ?? this.startFront(key, unattended, home);
    if (f.closing) {
      await f.closing;
      if (this.fronts.get(key) === f) {
        if (!f.proc.exited) throw new AdapterError('unavailable', 'previous agy process is still closing');
        this.fronts.delete(key);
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
      handle, opts, front: f, acpId: opts.resumeNativeId ?? '', modelId: composeAgyModelId(opts.modelId, opts.effort), configuredModelId: opts.modelId, turn: null, turnSeq: 0,
      lastUsed: null, commands: null, compactPre: null, approvals: new Map(), expected: null, replaying: false, closing: false, lastPlan: null,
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
      await this.applyModel(f, s, s.modelId, opts.modelId);
      await f.peer.request('session/set_mode', { sessionId: s.acpId, modeId: agyMode(opts.permission) }, 30000);
      if (this.fronts.get(f.key) !== f || this.stopping) throw new AdapterError('not_running', 'agy process closed during session setup');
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

  private async applyModel(f: Front, s: AgySession, full: string, configuredModelId: string): Promise<void> {
    s.expected = splitAgyModelId(full);
    try { await f.peer.request('session/set_model', { sessionId: s.acpId, modelId: full }, 30000); }
    catch (err) { s.expected = null; throw new AdapterError('unsupported', `agy rejected model ${full}: ${(err as Error).message}`); }
    s.modelId = full;
    s.configuredModelId = configuredModelId;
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

  private get(handle: SessionHandle): AgySession { return this.requireSession(this.sessions, handle); }

  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> { return this.prompt(this.get(handle), input, false); }

  private async prompt(s: AgySession, input: UserTurnInput, compact: boolean): Promise<TurnId> {
    if (s.turn) throw new AdapterError('busy', 'a turn is already running; use steer()');
    const id = this.nextTurnId(s.acpId, ++s.turnSeq);
    const turn: AgyTurn = { id, modelId: s.configuredModelId, startedAt: this.deps.now(), interrupted: false, compact, text: [], totals: null, pendingSteer: null };
    s.turn = turn; s.lastPlan = null;
    this.emitEv(s.handle.sessionId, id, { type: 'turn_started' });
    this.requestPrompt(s, input, (reply) => this.settlePrompt(s, turn, reply));
    return id;
  }

  private requestPrompt(s: AgySession, input: UserTurnInput, received: (reply: PromptReply) => void): void {
    const blocks: unknown[] = [{ type: 'text', text: input.text }];
    for (const img of input.images ?? []) {
      const b64 = readImageBase64(img);
      if (b64) blocks.push({ type: 'image', data: b64.data, mimeType: b64.mimeType });
    }
    // Settle each wire reply before the next session/update, even in the same stdout chunk.
    void s.front.peer.request<PromptResult>(
      'session/prompt', { sessionId: s.acpId, prompt: blocks }, undefined, received,
    ).catch((error: Error) => { if (!(error instanceof JsonRpcError)) received({ error }); });
  }

  private settlePrompt(s: AgySession, turn: AgyTurn, reply: PromptReply): void {
    if (s.turn !== turn || this.sessions.get(s.handle.sessionId) !== s) return;
    if ('result' in reply && reply.result?.usage) {
      const u = reply.result.usage;
      const totals = turn.totals ??= emptyTotals();
      const delta: TokenTotals = { inputTokens: num(u.inputTokens), cachedInputTokens: num(u.cachedReadTokens), cacheWriteTokens: num(u.cachedWriteTokens), outputTokens: num(u.outputTokens), reasoningTokens: num(u.thoughtTokens) };
      for (const key of Object.keys(delta) as Array<keyof TokenTotals>) {
        if (delta[key] !== null) totals[key] = (totals[key] ?? 0) + delta[key];
      }
    }

    const steer = turn.pendingSteer;
    if (steer) {
      // ACP ends the previous RPC at handoff. Keep the logical turn and its open tools.
      turn.pendingSteer = null;
      turn.text.splice(0, steer.precedingChunks);
      steer.resolve();
      if (!turn.interrupted) this.emitEv(s.handle.sessionId, turn.id, { type: 'steer_accepted', text: steer.text });
      if (steer.result) this.settlePrompt(s, turn, { result: steer.result });
      else if (turn.interrupted && ('error' in reply || reply.result?.stopReason === 'cancelled')) this.cancelPrompt(s);
      return;
    }

    const sid = s.handle.sessionId;
    let stop: StopReason = 'end_turn';
    if (turn.interrupted || ('result' in reply && reply.result?.stopReason === 'cancelled')) stop = 'interrupted';
    else if ('error' in reply) {
      const message = reply.error.message;
      const quota = /quota|resource.?exhausted|rate.?limit|429|limit reached/i.test(message);
      this.emitEv(sid, turn.id, { type: 'error', kind: quota ? 'quota' : 'backend', message, retryable: true });
      stop = quota ? 'quota_exhausted' : 'error';
    } else if (reply.result?.stopReason === 'max_tokens' || reply.result?.stopReason === 'refusal') stop = reply.result.stopReason;
    if (turn.text.length > 0) this.emitEv(sid, turn.id, { type: 'message', messageId: null, text: turn.text.join('') });
    if (turn.compact) { if (stop === 'end_turn') s.compactPre = s.lastUsed; else if (stop !== 'interrupted') stop = 'error'; }
    s.turn = null;
    s.approvals.clear();
    this.emitEv(sid, turn.id, { type: 'turn_end', stopReason: stop, totals: turn.compact ? null : turn.totals, durationMs: this.deps.now() - turn.startedAt });
  }

  async steer(handle: SessionHandle, input: UserTurnInput): Promise<void> {
    const s = this.get(handle), turn = s.turn;
    if (!turn || turn.compact || turn.interrupted || s.closing) throw new AdapterError('not_running', 'no running turn to steer');
    if (turn.pendingSteer) throw new AdapterError('busy', 'agy is still accepting the previous steer');
    return new Promise<void>((resolve, reject) => {
      const steer: PendingSteer = { text: input.text, precedingChunks: turn.text.length, resolve, reject };
      turn.pendingSteer = steer; s.lastPlan = null;
      this.requestPrompt(s, input, (reply) => {
        if (s.turn !== turn || this.sessions.get(handle.sessionId) !== s) return;
        if (turn.pendingSteer !== steer) this.settlePrompt(s, turn, reply);
        else if ('error' in reply) {
          turn.pendingSteer = null;
          reject(reply.error);
        } else steer.result = reply.result;
      });
    });
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (!s.turn) return;
    s.turn.interrupted = true;
    this.cancelPrompt(s);
  }

  private cancelPrompt(s: AgySession): void {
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

  listSlashCommands(): SlashCommandItem[] {
    return this.getAvailableCommands().map(({ name, description }) => ({
      name, description: description.slice(0, 120) || 'Antigravity 指令', source: 'agy', action: 'prompt', promptTemplate: `/${name} `,
    }));
  }

  getAvailableCommands(): { name: string; description: string }[] {
    return [...this.knownCommands.entries()].map(([name, description]) => ({ name, description }));
  }

  isTurnActive(handle: SessionHandle): boolean { return !!this.sessions.get(handle.sessionId)?.turn; }

  async setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void> {
    const s = this.get(handle);
    await this.applyModel(s.front, s, composeAgyModelId(modelId, effort), modelId);
  }

  async close(handle: SessionHandle): Promise<void> {
    const s = this.sessions.get(handle.sessionId);
    if (!s || s.closing) return;
    s.closing = true;
    const f = s.front;
    if (s.turn) await this.interrupt(handle).catch(() => {});
    await this.closeNativeSession(f, s.acpId);
    if (this.sessions.get(handle.sessionId) !== s) return;
    s.turn?.pendingSteer?.reject(new AdapterError('not_running', 'agy session closed during steer'));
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
      return this.modelCache ?? this.modelListError(err);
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
    else if (s.opts.trimUserExtensions && (name === 'invoke_subagent' || name === 'define_subagent')) auto = { decision: 'deny', reason: '成员禁止派生内置子代理' };
    else if (s.opts.permission === 'read_only' && !READ_LIKE.has(kind)) auto = { decision: 'deny', reason: '只读成员：宿主拒绝写/执行' };
    if (auto || options.length === 0) {
      const { optionId, refusedAllow } = pickOption(options, auto?.decision === 'allow' ? { decision: 'allow', scope: 'once' } : { decision: 'deny', message: auto?.reason ?? '' });
      f.peer.respond(r.id, { outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } });
      if (optionId === null) auto = { decision: 'cancelled', reason: 'Antigravity 未提供可用的审批选项' };
      else if (refusedAllow) auto = { decision: 'deny', reason: 'Antigravity 未提供单次放行选项' };
    } else s.approvals.set(nativeId, { rpcId: r.id, options });
    // A command retried outside agy's terminal sandbox: like Claude's `dangerouslyDisableSandbox`, never auto-approved.
    const sandboxEscape = input?.BypassSandbox === true;
    const raw: ApprovalRaw = { tool: name, kind: approvalKindFromTool(kind), swarmTool, ...(READ_LIKE.has(kind) ? { readOnly: true } : {}), input, ...(sandboxEscape ? { sandboxEscape } : {}), ...(auto ? { autoDecision: auto } : {}) };
    this.emitEv(sid, turnId, { type: 'approval_request', nativeRequestId: nativeId, toolCallId: tc.toolCallId ? String(tc.toolCallId) : null, title: `${sandboxEscape ? '沙箱外执行 ' : ''}${String(tc.title ?? name)}`, command, paths, rawInput: raw, options });
  }

  private emitPlan(s: AgySession, turnId: TurnId | null, raw: unknown): void {
    const entries = parsePlanEntries(raw), sig = JSON.stringify(entries);
    if (sig !== s.lastPlan) { s.lastPlan = sig; this.emitEv(s.handle.sessionId, turnId, { type: 'plan', entries }); }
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
        const name = String(u.name ?? u.title ?? 'tool'), input = u.rawInput ?? u.args ?? null;
        this.emitEv(sid, turnId, { type: 'tool_call', toolCallId: String(u.toolCallId), name, kind: acpKind(u.kind, name), title: String(u.title ?? name), input, status: acpStatus(u.status) });
        if (name === 'update_steps' && Array.isArray((input as { steps?: unknown } | null)?.steps)) this.emitPlan(s, turnId, (input as { steps: unknown[] }).steps);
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
      case 'plan': return this.emitPlan(s, turnId, u.entries);
      case 'usage_update': {
        const used = num(u.used), size = num(u.size);
        this.emitEv(sid, turnId, { type: 'usage', modelId: s.turn?.modelId ?? s.configuredModelId, context: contextUsage(used, size, 'reported', 'reported', this.deps.now()), turnTotals: null });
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
      const rem = num(b.remaining_fraction), used = rem === null ? null : clamp01(1 - rem);
      return { name: String(b.id ?? b.name), windowMinutes: minutes[String(b.window)] ?? null, usedFraction: used, resetsAt: parseIsoMs(b.reset_time), status: quotaStatus(used) };
    }),
  }));
}
