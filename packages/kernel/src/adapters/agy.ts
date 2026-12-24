import os from 'node:os';
import type {
  ApprovalDecision,
  BackendModelList,
  Effort,
  EngineCapabilities,
  QuotaSnapshot,
  SessionHandle,
  SessionOpenOptions,
  SlashCommandItem,
  TurnId,
  UserTurnInput,
} from '@swarmide/shared';
import { num } from '../metrics/context';
import { asArray, asRecord, isRecord, type JsonRecord } from '../util/json';
import { JsonRpcError, JsonRpcPeer } from '../util/jsonrpc';
import { childEnv } from '../util/bins';
import { ApprovalDeliveryError } from './approval-raw';
import { AgyExecCalls } from './agy-exec';
import {
  AgyEventMapper,
  type AgySession,
  type AgyTurn,
  type Front,
  type PendingSteer,
  type PromptReply,
  type PromptResult,
} from './agy-events';
import { agyHomeProfile, prepareAgyHome } from './agy-home';
import { agyMode, composeAgyModelId, parseAgyUsage, pickOption, splitAgyModelId } from './agy-protocol';
import { resolveTmpDir } from './claude-sandbox';
import { AdapterError, readImageBase64, type AdapterDeps, type KernelAdapter } from './types';

export const AGY_CAPABILITIES: Omit<EngineCapabilities, 'cliVersion'> = {
  backend: 'antigravity',
  protocolVersion: 'acp-1',
  streaming: true,
  steer: 'native',
  interrupt: true,
  interruptKillsTools: true,
  compact: 'native',
  resume: true,
  hostApprovals: true,
  mcpInjection: true,
  contextUsage: 'reported',
  contextWindow: 'reported',
  quota: 'poll',
  liveModelSwitch: true,
  readOnlyEnforcement: 'host_only',
  backgroundTasks: 'unknown',
  sandbox: 'none',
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

/** One `session/new` `models.availableModels` entry (wire data, unvalidated) or one parsed `agy models` line. */
interface AgyModel {
  modelId?: unknown;
  name?: unknown;
  contextWindow?: unknown;
  modelContextWindow?: unknown;
}

/** Antigravity ACP adapter: `agy acp` front processes, sessions and the outbound API; inbound mapping lives in `AgyEventMapper`. */
export class AgyAdapter extends AgyEventMapper implements KernelAdapter {
  readonly backend = 'antigravity' as const;
  private readonly fronts = new Map<string, Front>();
  private plan: string | null = null;
  private modelCache: BackendModelList | null = null;
  private modelProbe: Promise<BackendModelList> | null = null;
  private stopping = false;

  private readonly homeRoot: string | null;

  constructor(deps: AdapterDeps, opts: AgyAdapterOptions = {}) {
    super(deps);
    this.homeRoot = opts.homeDirectory ?? null;
  }

  get capabilities(): EngineCapabilities {
    if (!this.homeRoot) return { ...AGY_CAPABILITIES, cliVersion: this.version };
    return { ...AGY_CAPABILITIES, cliVersion: this.version, readOnlyEnforcement: 'cli', sandbox: AGY_SANDBOX_PLATFORM ? 'cli' : 'none' };
  }
  async probe(): Promise<EngineCapabilities> {
    this.version = await this.cliVersion();
    return this.capabilities;
  }

  /** One `agy acp` process per (home, unattended): native rules live in the home, so profiles never share one. */
  private frontFor(opts: SessionOpenOptions): { key: string; unattended: boolean; home: string | null } {
    const unattended = opts.permission === 'full_access' && opts.unattended === true;
    if (!this.homeRoot) return { key: unattended ? 'unattended' : 'attended', unattended, home: null };
    const userHome = this.deps.env.HOME || os.homedir();
    const profile = agyHomeProfile({
      permission: opts.permission,
      member: opts.trimUserExtensions,
      sandbox: opts.sandbox === true && AGY_SANDBOX_PLATFORM,
      unattended,
      cwd: opts.cwd,
      userHome,
      tmpDir: resolveTmpDir(this.deps.env),
      protectedPaths: this.deps.protectedPaths,
    });
    return { key: `${profile.key}${unattended ? ':unattended' : ''}`, unattended, home: prepareAgyHome(this.homeRoot, profile, userHome) };
  }

  private startFront(key: string, unattended: boolean, home: string | null): Front {
    const args = ['acp', '--stdio', '--process-per-session'];
    if (home) args.push('--gemini-dir', home);
    if (unattended) args.push('--dangerously-skip-permissions');
    const proc = this.deps.spawn(this.requireBin(), args, { cwd: os.homedir(), env: childEnv(this.deps.env) });
    const peer = new JsonRpcPeer(proc);
    const f: Front = {
      key,
      proc,
      peer,
      ready: Promise.resolve(),
      opening: 0,
      closing: null,
      canClose: false,
      canResume: false,
      unattended,
      byAcp: new Map(),
    };
    this.trackPid(proc.pid, 'acp');
    peer.notifications.on((n) => this.onNotification(f, n));
    peer.requests.on((r) => this.onRequest(f, r));
    proc.onExit((info) => this.onFrontExit(f, info));
    f.ready = (async () => {
      const reply = await peer.request<unknown>(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'swarmide', version: this.deps.clientVersion },
        },
        60000,
      );
      const res = asRecord(reply);
      const sc = asRecord(asRecord(res.agentCapabilities).sessionCapabilities);
      f.canClose = !!sc.close;
      f.canResume = !!sc.resume;
      const version = asRecord(res.agentInfo).version;
      if (typeof version === 'string' && this.version === 'unknown') this.version = version;
    })().catch((err: unknown) => {
      throw new AdapterError('protocol', `agy acp initialize failed: ${(err as Error).message}`);
    });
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
    try {
      front = this.frontFor(opts);
    } catch (err) {
      throw new AdapterError('unavailable', `cannot prepare the agy home: ${(err as Error).message}`);
    }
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
    try {
      await f.ready;
      return await this.openSession(f, opts);
    } finally {
      f.opening -= 1;
      await this.closeIdleFront(f);
    }
  }

  private async openSession(f: Front, opts: SessionOpenOptions): Promise<SessionHandle> {
    const mcpServers = opts.mcpServers.map((m) => ({
      name: m.name,
      command: m.command,
      args: m.args,
      env: Object.entries(m.env).map(([name, value]) => ({ name, value })),
    }));
    const meta = opts.systemAppend ? { antigravity: { systemPrompt: { append: opts.systemAppend } } } : undefined;
    const handle: SessionHandle = { sessionId: opts.sessionId, backend: this.backend, nativeId: '', pid: f.proc.pid };
    const s: AgySession = {
      handle,
      opts,
      front: f,
      acpId: opts.resumeNativeId ?? '',
      modelId: composeAgyModelId(opts.modelId, opts.effort),
      configuredModelId: opts.modelId,
      turn: null,
      turnSeq: 0,
      lastUsed: null,
      commands: null,
      compactPre: null,
      approvals: new Map(),
      expected: null,
      replaying: false,
      closing: false,
      lastPlan: null,
      execCalls: new AgyExecCalls(),
    };
    const params = { cwd: opts.cwd, mcpServers, ...(meta ? { _meta: meta } : {}) };
    try {
      let res: JsonRecord;
      if (opts.resumeNativeId) {
        if (f.byAcp.has(s.acpId)) throw new AdapterError('busy', 'agy session is already open');
        f.byAcp.set(s.acpId, s);
        const resumeParams = { ...params, sessionId: s.acpId };
        try {
          if (!f.canResume) throw new Error('resume unsupported');
          res = asRecord(await f.peer.request('session/resume', resumeParams, 120000));
        } catch {
          s.replaying = true;
          res = asRecord(await f.peer.request('session/load', resumeParams, 120000));
          s.replaying = false;
        }
      } else {
        res = asRecord(await f.peer.request('session/new', params, 120000));
        s.acpId = String(res.sessionId ?? '');
        if (!s.acpId) throw new AdapterError('protocol', 'session/new returned no sessionId');
        f.byAcp.set(s.acpId, s);
      }
      handle.nativeId = s.acpId;
      const rawTier = asRecord(asRecord(res._meta).antigravity).tier;
      if (typeof rawTier === 'string' && rawTier) this.plan = rawTier;
      else if (isRecord(rawTier) && typeof rawTier.name === 'string') this.plan = rawTier.name;
      const models = asRecord(res.models),
        available = asArray(models.availableModels);
      if (available.length > 0)
        this.modelCache = this.modelList(
          available.map(asRecord),
          typeof models.currentModelId === 'string' ? models.currentModelId : undefined,
        );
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
      type: 'session_ready',
      nativeId: s.acpId,
      modelId: s.modelId,
      tools: null,
      mcpServers: opts.mcpServers.map((m) => ({ name: m.name, status: 'configured' })),
    });
    return handle;
  }

  private async applyModel(f: Front, s: AgySession, full: string, configuredModelId: string): Promise<void> {
    s.expected = splitAgyModelId(full);
    try {
      await f.peer.request('session/set_model', { sessionId: s.acpId, modelId: full }, 30000);
    } catch (err) {
      s.expected = null;
      throw new AdapterError('unsupported', `agy rejected model ${full}: ${(err as Error).message}`);
    }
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
    return {
      backend: this.backend,
      models: [...groups].map(([modelId, g]) => ({ modelId, ...g, isDefault: modelId === current })),
      fetchedAt: this.deps.now(),
      error: null,
    };
  }

  private get(handle: SessionHandle): AgySession {
    return this.requireSession(this.sessions, handle);
  }

  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> {
    return this.prompt(this.get(handle), input, false);
  }

  private async prompt(s: AgySession, input: UserTurnInput, compact: boolean): Promise<TurnId> {
    if (s.turn) throw new AdapterError('busy', 'a turn is already running; use steer()');
    const id = this.nextTurnId(s.acpId, ++s.turnSeq);
    const turn: AgyTurn = {
      id,
      modelId: s.configuredModelId,
      startedAt: this.deps.now(),
      interrupted: false,
      compact,
      text: [],
      totals: null,
      pendingSteer: null,
    };
    s.turn = turn;
    s.lastPlan = null;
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
    void s.front.peer
      .request<PromptResult>('session/prompt', { sessionId: s.acpId, prompt: blocks }, undefined, received)
      .catch((error: Error) => {
        if (!(error instanceof JsonRpcError)) received({ error });
      });
  }

  async steer(handle: SessionHandle, input: UserTurnInput): Promise<void> {
    const s = this.get(handle),
      turn = s.turn;
    if (!turn || turn.compact || turn.interrupted || s.closing) throw new AdapterError('not_running', 'no running turn to steer');
    if (turn.pendingSteer) throw new AdapterError('busy', 'agy is still accepting the previous steer');
    return new Promise<void>((resolve, reject) => {
      const steer: PendingSteer = { text: input.text, precedingChunks: turn.text.length, resolve, reject };
      turn.pendingSteer = steer;
      s.lastPlan = null;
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

  async respondApproval(handle: SessionHandle, nativeRequestId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.get(handle),
      a = s.approvals.get(nativeRequestId);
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
      name,
      description: description.slice(0, 120) || 'Antigravity 指令',
      source: 'agy',
      action: 'prompt',
      promptTemplate: `/${name} `,
    }));
  }

  getAvailableCommands(): { name: string; description: string }[] {
    return [...this.knownCommands.entries()].map(([name, description]) => ({ name, description }));
  }

  isTurnActive(handle: SessionHandle): boolean {
    return !!this.sessions.get(handle.sessionId)?.turn;
  }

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
    await Promise.all([...this.fronts.values()].map((f) => (f.closing ??= f.proc.close())));
  }

  async readQuota(): Promise<QuotaSnapshot[]> {
    const r = await this.deps.exec(this.requireBin(), ['usage', '--json'], { timeoutMs: 30000, env: childEnv(this.deps.env) });
    return parseAgyUsage(r.stdout, this.deps.now(), this.plan);
  }

  async listModels(): Promise<BackendModelList> {
    if (this.modelCache) return this.modelCache;
    this.modelProbe ??= this.probeModels().finally(() => {
      this.modelProbe = null;
    });
    return this.modelProbe;
  }

  private async probeModels(): Promise<BackendModelList> {
    try {
      const r = await this.deps.exec(this.requireBin(), ['models'], {
        timeoutMs: 15000,
        env: childEnv(this.deps.env, { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }),
      });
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
}
