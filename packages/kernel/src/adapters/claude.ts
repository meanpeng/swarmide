import type {
  ApprovalDecision,
  BackendModelList,
  Effort,
  EngineCapabilities,
  QuotaSnapshot,
  SessionHandle,
  SessionOpenOptions,
  TurnId,
  UserTurnInput,
} from '@swarmide/shared';
import { DisposableStore } from '../util/disposable';
import { newUuid } from '../util/ids';
import type { LineTransport } from '../util/transport';
import { childEnv } from '../util/bins';
import { listClaudeSlashCommands } from './claude-slash';
import { ClaudePlanReducer } from './claude-plan';
import { parseSandboxStatus, resolveTmpDir } from './claude-sandbox';
import { sandboxDenyRead } from '../util/deny-read';
import { ClaudeEventMapper, type ClaudeSession } from './claude-events';
import { buildClaudeArgs } from './claude-launch';
import { AdapterError, readImageBase64, type AdapterDeps, type KernelAdapter } from './types';

export const CLAUDE_CAPABILITIES: Omit<EngineCapabilities, 'cliVersion'> = {
  backend: 'claude-code',
  protocolVersion: 'stream-json',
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
  quota: 'push',
  liveModelSwitch: false,
  readOnlyEnforcement: 'cli',
  backgroundTasks: 'reported',
};

/** Claude Code stream-json adapter: process lifecycle and the outbound API; inbound mapping lives in `ClaudeEventMapper`. */
export class ClaudeCodeAdapter extends ClaudeEventMapper implements KernelAdapter {
  readonly backend = 'claude-code' as const;
  readonly listSlashCommands = listClaudeSlashCommands;
  readonly sandboxFallback = { unavailableNotice: 'Claude Code 沙箱在本机不可用：自动编辑成员回退为内核策略审批，更多命令会弹窗确认。' };
  private get denyRead(): string[] {
    return sandboxDenyRead(this.deps.protectedPaths);
  }

  constructor(deps: AdapterDeps) {
    super(deps);
  }

  get capabilities(): EngineCapabilities {
    return { ...CLAUDE_CAPABILITIES, cliVersion: this.version, sandbox: this.sandboxAvailable ? 'cli' : 'none' };
  }

  async probe(): Promise<EngineCapabilities> {
    this.version = await this.cliVersion();
    this.sandboxAvailable = false;
    if (this.deps.bin && process.platform !== 'win32') {
      const r = await this.deps.exec(this.deps.bin, ['sandbox', 'status'], { timeoutMs: 15000, env: childEnv(this.deps.env) });
      this.sandboxAvailable = r.code === 0 && parseSandboxStatus(r.stdout);
    }
    return this.capabilities;
  }

  async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    const nativeId = opts.resumeNativeId ?? newUuid();
    const handle: SessionHandle = { sessionId: opts.sessionId, backend: this.backend, nativeId, pid: null };
    const s: ClaudeSession = {
      handle,
      opts,
      proc: null as unknown as LineTransport,
      nativeId,
      modelId: opts.modelId,
      effort: opts.effort,
      turn: null,
      turnSeq: 0,
      ready: false,
      closing: false,
      currentMessageId: null,
      lastUsageMessageId: null,
      lastUsed: null,
      contextWindow: null,
      reportedModelId: null,
      pendingApprovals: new Map(),
      denied: new Set(),
      tasks: new Map(),
      background: 0,
      listsBackground: false,
      controlSeq: 0,
      pendingControl: new Map(),
      turnsCompleted: opts.resumeNativeId ? 1 : 0,
      plan: new ClaudePlanReducer(),
    };
    this.spawnFor(s, !!opts.resumeNativeId);
    this.sessions.set(opts.sessionId, s);
    return handle;
  }

  private spawnFor(s: ClaudeSession, resume: boolean): void {
    if (resume) s.plan.clearPending();
    else s.plan.reset();
    const args = buildClaudeArgs({
      modelId: s.modelId,
      effort: s.effort,
      permission: s.opts.permission,
      systemAppend: s.opts.systemAppend,
      mcpServers: s.opts.mcpServers,
      trimUserExtensions: s.opts.trimUserExtensions,
      addDirs: s.opts.addDirs,
      nativeId: s.nativeId,
      resume,
      sandbox:
        s.opts.sandbox && this.sandboxAvailable
          ? {
              cwd: s.opts.cwd,
              tmpDir: resolveTmpDir(this.deps.env),
              denyRead: this.denyRead,
              ...(s.opts.grants ? { grants: s.opts.grants } : {}),
            }
          : null,
      denyRead: this.denyRead,
    });
    const proc = this.deps.spawn(this.requireBin(), args, { cwd: s.opts.cwd, env: childEnv(this.deps.env) });
    s.proc = proc;
    // Background commands die with the process that started them.
    s.tasks.clear();
    this.reportBackground(s, 0);
    s.handle.pid = proc.pid;
    this.trackPid(proc.pid, s.nativeId);
    const subscriptions = new DisposableStore();
    subscriptions.add(
      proc.onMessage((m) => {
        if (s.proc === proc) this.onFrame(s, m);
      }),
    );
    subscriptions.add(
      proc.onExit((info) => {
        subscriptions.dispose();
        this.untrackPid(proc.pid);
        if (s.proc !== proc) return;
        for (const resolve of s.pendingControl.values()) resolve({ subtype: 'error', error: 'process exited' });
        s.pendingControl.clear();
        const msg = `claude exited (code=${info.code}, signal=${info.signal}) ${proc.stderrTail().slice(-500)}`.trim();
        this.emitCrash(s.handle.sessionId, s.turn, s.closing, info, msg);
        s.turn = null;
        this.sessions.delete(s.handle.sessionId);
      }),
    );
  }

  private get(handle: SessionHandle): ClaudeSession {
    return this.requireSession(this.sessions, handle);
  }

  private userFrame(input: UserTurnInput): unknown {
    const content: unknown[] = [{ type: 'text', text: input.text }];
    for (const img of input.images ?? []) {
      const b64 = readImageBase64(img);
      if (b64) content.push({ type: 'image', source: { type: 'base64', media_type: b64.mimeType, data: b64.data } });
    }
    return { type: 'user', message: { role: 'user', content } };
  }

  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> {
    const s = this.get(handle);
    // Claude resumed by itself while the kernel was preparing this message: it joins that turn.
    if (s.turn?.selfStarted) {
      s.proc.write(this.userFrame(input));
      return s.turn.id;
    }
    if (s.turn) throw new AdapterError('busy', 'a turn is already running; use steer()');
    const id = this.startTurn(s, 'user');
    s.proc.write(this.userFrame(input));
    return id;
  }

  async steer(handle: SessionHandle, input: UserTurnInput): Promise<void> {
    const s = this.get(handle);
    if (!s.turn || s.turn.compact) throw new AdapterError('not_running', 'no running turn to steer');
    s.proc.write(this.userFrame(input));
    this.emitEv(s.handle.sessionId, s.turn.id, { type: 'steer_accepted', text: input.text });
  }

  async interrupt(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (!s.turn) return;
    s.turn.interrupted = true;
    await this.controlRequest(s, { subtype: 'interrupt' }, 10000);
  }

  private controlRequest(s: ClaudeSession, request: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const requestId = `req_${++s.controlSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        s.pendingControl.delete(requestId);
        resolve({ subtype: 'error', error: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
      s.pendingControl.set(requestId, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      s.proc.write({ type: 'control_request', request_id: requestId, request });
    });
  }

  async respondApproval(handle: SessionHandle, nativeRequestId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.get(handle);
    const pending = s.pendingApprovals.get(nativeRequestId);
    if (!pending) throw new AdapterError('unknown_session', `approval ${nativeRequestId} is no longer pending`);
    s.pendingApprovals.delete(nativeRequestId);
    const response =
      decision.decision === 'allow'
        ? { behavior: 'allow', updatedInput: decision.updatedInput ?? pending.input }
        : { behavior: 'deny', message: decision.message };
    if (decision.decision === 'deny' && pending.toolUseId) s.denied.add(pending.toolUseId);
    s.proc.write({ type: 'control_response', response: { subtype: 'success', request_id: nativeRequestId, response } });
  }

  async compact(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (s.turn) throw new AdapterError('busy', 'cannot compact while a turn is running');
    this.startTurn(s, 'compact');
    s.proc.write(this.userFrame({ text: '/compact' }));
  }

  compactMode(): 'native' | 'summary_relay' {
    return 'native';
  }
  isTurnActive(handle: SessionHandle): boolean {
    return !!this.sessions.get(handle.sessionId)?.turn;
  }

  async setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void> {
    const s = this.get(handle);
    if (s.turn) throw new AdapterError('busy', 'cannot switch model during a turn');
    if (s.modelId === modelId && s.effort === effort) return;
    if (s.modelId !== modelId) {
      s.reportedModelId = null;
      s.contextWindow = null;
      s.lastUsed = null;
    }
    s.modelId = modelId;
    s.effort = effort;
    const old = s.proc;
    s.ready = false;
    this.spawnFor(s, s.turnsCompleted > 0);
    await old.close();
  }

  async close(handle: SessionHandle): Promise<void> {
    const s = this.sessions.get(handle.sessionId);
    if (!s) return;
    s.closing = true;
    await s.proc.close();
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((s) => this.close(s.handle)));
  }

  async refreshQuota(supplemental: readonly QuotaSnapshot[]): Promise<QuotaSnapshot[]> {
    const native = await this.readQuota();
    const latest = (snapshots: readonly QuotaSnapshot[]) => snapshots.reduce((max, snapshot) => Math.max(max, snapshot.fetchedAt), 0);
    return supplemental.length && latest(supplemental) >= latest(native) ? [...supplemental] : native;
  }

  async readQuota(): Promise<QuotaSnapshot[]> {
    return this.lastQuota ? [this.lastQuota] : [];
  }

  async listModels(): Promise<BackendModelList> {
    const efforts: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    const models = [
      { modelId: 'claude-opus-5-6', label: 'Opus 5.6', efforts, isDefault: false },
      { modelId: 'claude-sonnet-5-6', label: 'Sonnet 5.6', efforts, isDefault: true },
      { modelId: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts, isDefault: false },
    ];
    for (const m of this.seenModels)
      if (!models.some((x) => x.modelId === m)) models.push({ modelId: m, label: m, efforts, isDefault: false });
    return { backend: this.backend, models, fetchedAt: this.deps.now(), error: null };
  }
}
