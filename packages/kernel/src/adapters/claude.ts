import type {
  ApprovalDecision, BackendModelList, Effort, EngineCapabilities, EngineSessionId, McpServerSpec, PermissionProfile,
  QuotaSnapshot, QuotaWindow, SessionHandle, SessionOpenOptions, TokenTotals, TurnId, UserTurnInput,
} from '@swarmide/shared';
import { contextUsage, num, quotaStatus } from '../metrics/context';
import { DisposableStore } from '../util/disposable';
import { newUuid } from '../util/ids';
import type { LineTransport } from '../util/transport';
import { childEnv } from './bins';
import { listClaudeSlashCommands } from './claude-slash';
import { ClaudePlanReducer } from './claude-plan';
import { buildClaudeSandboxSettings, parseSandboxStatus, resolveTmpDir, type ClaudeSandboxInput } from './claude-sandbox';
import { pathsFromInput, type ApprovalRaw } from './approval-raw';
import { AdapterBase, AdapterError, approvalKindFromTool, readImageBase64, toolKindFromName, type AdapterDeps, type KernelAdapter } from './types';

export const CLAUDE_CAPABILITIES: Omit<EngineCapabilities, 'cliVersion'> = {
  backend: 'claude-code', protocolVersion: 'stream-json', streaming: true, steer: 'native',
  interrupt: true, interruptKillsTools: true, compact: 'native', resume: true,
  hostApprovals: true, mcpInjection: true, contextUsage: 'reported', contextWindow: 'reported',
  quota: 'push', liveModelSwitch: false, readOnlyEnforcement: 'cli',
};

const CLAUDE_EFFORTS: ReadonlySet<Effort> = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
export const CLAUDE_READ_ONLY_TOOLS = 'Read,Glob,Grep';
/** Built-in Claude Code tools that overlap SwarmIDE orchestration, questioning, or worktree management (never disable TodoWrite/TaskCreate/TaskUpdate). */
export const CLAUDE_DISALLOWED_TOOLS: readonly string[] = [
  'AskUserQuestion',
  'Agent',
  'Task',
  'SendMessage',
  'ListAgents',
  'EnterWorktree',
  'ExitWorktree',
];

export interface ClaudeArgsInput {
  modelId: string;
  effort: Effort | null;
  permission: PermissionProfile;
  systemAppend: string | null;
  mcpServers: McpServerSpec[];
  trimUserExtensions: boolean;
  addDirs: string[];
  nativeId: string;
  resume: boolean;
  sandbox?: ClaudeSandboxInput | null;
  disallowedTools?: readonly string[];
}

export function buildClaudeArgs(o: ClaudeArgsInput): string[] {
  const args = [
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--verbose', '--include-partial-messages',
    '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio',
    '--model', o.modelId,
  ];
  const disallowed = [...new Set([...CLAUDE_DISALLOWED_TOOLS, ...(o.disallowedTools ?? [])])];
  if (disallowed.length > 0) args.push('--disallowedTools', disallowed.join(','));
  if (o.effort && CLAUDE_EFFORTS.has(o.effort)) args.push('--effort', o.effort);
  args.push(o.resume ? '--resume' : '--session-id', o.nativeId);
  if (o.systemAppend) args.push('--append-system-prompt', o.systemAppend);
  if (o.mcpServers.length > 0) {
    const mcpServers: Record<string, unknown> = {};
    for (const s of o.mcpServers) mcpServers[s.name] = { type: 'stdio', command: s.command, args: s.args, env: s.env };
    args.push('--mcp-config', JSON.stringify({ mcpServers }));
  }
  if (o.permission === 'read_only') args.push('--tools', CLAUDE_READ_ONLY_TOOLS);
  if (o.permission === 'read_only' || o.trimUserExtensions) args.push('--strict-mcp-config');
  if (o.permission === 'auto_edit') args.push('--permission-mode', 'acceptEdits');
  if (o.permission === 'auto_edit' && o.sandbox) args.push('--settings', JSON.stringify(buildClaudeSandboxSettings(o.sandbox)));
  if (o.permission === 'full_access') args.push('--permission-mode', 'bypassPermissions');
  for (const d of o.addDirs) args.push('--add-dir', d);
  return args;
}

interface ClaudeTurn { id: TurnId; startedAt: number; interrupted: boolean; compact: boolean; }

interface ClaudeSession {
  handle: SessionHandle;
  opts: SessionOpenOptions;
  proc: LineTransport;
  nativeId: string;
  modelId: string;
  effort: Effort | null;
  turn: ClaudeTurn | null;
  reportedModelId: string | null;
  turnSeq: number;
  ready: boolean;
  closing: boolean;
  currentMessageId: string | null;
  lastUsageMessageId: string | null;
  lastUsed: number | null;
  contextWindow: number | null;
  pendingApprovals: Map<string, { input: unknown; toolUseId: string | null }>;
  denied: Set<string>;
  tasks: Map<string, { backgrounded: boolean }>;
  controlSeq: number;
  pendingControl: Map<string, (resp: unknown) => void>;
  turnsCompleted: number;
  plan: ClaudePlanReducer;
}

export class ClaudeCodeAdapter extends AdapterBase implements KernelAdapter {
  readonly backend = 'claude-code' as const;
  readonly listSlashCommands = listClaudeSlashCommands;
  readonly sandboxFallback = { unavailableNotice: 'Claude Code 沙箱在本机不可用：自动编辑成员回退为内核策略审批，更多命令会弹窗确认。' };
  private readonly sessions = new Map<EngineSessionId, ClaudeSession>();
  private lastQuota: QuotaSnapshot | null = null;
  private sandboxAvailable = false;
  private readonly seenModels = new Set<string>();

  constructor(deps: AdapterDeps) { super(deps); }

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
      handle, opts, proc: null as unknown as LineTransport, nativeId, modelId: opts.modelId, effort: opts.effort,
      turn: null, turnSeq: 0, ready: false, closing: false, currentMessageId: null, lastUsageMessageId: null,
      lastUsed: null, contextWindow: null, reportedModelId: null, pendingApprovals: new Map(), denied: new Set(),
      tasks: new Map(), controlSeq: 0, pendingControl: new Map(), turnsCompleted: opts.resumeNativeId ? 1 : 0, plan: new ClaudePlanReducer(),
    };
    this.spawnFor(s, !!opts.resumeNativeId);
    this.sessions.set(opts.sessionId, s);
    return handle;
  }

  private spawnFor(s: ClaudeSession, resume: boolean): void {
    if (resume) s.plan.clearPending();
    else s.plan.reset();
    const args = buildClaudeArgs({
      modelId: s.modelId, effort: s.effort, permission: s.opts.permission, systemAppend: s.opts.systemAppend,
      mcpServers: s.opts.mcpServers, trimUserExtensions: s.opts.trimUserExtensions, addDirs: s.opts.addDirs,
      nativeId: s.nativeId, resume,
      sandbox: s.opts.sandbox && this.sandboxAvailable ? { cwd: s.opts.cwd, tmpDir: resolveTmpDir(this.deps.env) } : null,
    });
    const proc = this.deps.spawn(this.requireBin(), args, { cwd: s.opts.cwd, env: childEnv(this.deps.env) });
    s.proc = proc;
    s.handle.pid = proc.pid;
    this.trackPid(proc.pid, s.nativeId);
    const subscriptions = new DisposableStore();
    subscriptions.add(proc.onMessage((m) => { if (s.proc === proc) this.onFrame(s, m); }));
    subscriptions.add(proc.onExit((info) => {
      subscriptions.dispose();
      this.untrackPid(proc.pid);
      if (s.proc !== proc) return;
      for (const resolve of s.pendingControl.values()) resolve({ subtype: 'error', error: 'process exited' });
      s.pendingControl.clear();
      const msg = `claude exited (code=${info.code}, signal=${info.signal}) ${proc.stderrTail().slice(-500)}`.trim();
      this.emitCrash(s.handle.sessionId, s.turn, s.closing, info, msg);
      s.turn = null;
      this.sessions.delete(s.handle.sessionId);
    }));
  }

  private get(handle: SessionHandle): ClaudeSession { return this.requireSession(this.sessions, handle); }

  private userFrame(input: UserTurnInput): unknown {
    const content: unknown[] = [{ type: 'text', text: input.text }];
    for (const img of input.images ?? []) {
      const b64 = readImageBase64(img);
      if (b64) content.push({ type: 'image', source: { type: 'base64', media_type: b64.mimeType, data: b64.data } });
    }
    return { type: 'user', message: { role: 'user', content } };
  }

  private startTurn(s: ClaudeSession, compact: boolean): TurnId {
    const id = this.nextTurnId(s.nativeId, ++s.turnSeq);
    s.turn = { id, startedAt: this.deps.now(), interrupted: false, compact };
    this.emitEv(s.handle.sessionId, id, { type: 'turn_started' });
    return id;
  }

  async send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId> {
    const s = this.get(handle);
    if (s.turn) throw new AdapterError('busy', 'a turn is already running; use steer()');
    const id = this.startTurn(s, false);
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
      const timer = setTimeout(() => { s.pendingControl.delete(requestId); resolve({ subtype: 'error', error: 'timeout' }); }, timeoutMs);
      timer.unref?.();
      s.pendingControl.set(requestId, (resp) => { clearTimeout(timer); resolve(resp); });
      s.proc.write({ type: 'control_request', request_id: requestId, request });
    });
  }

  async respondApproval(handle: SessionHandle, nativeRequestId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.get(handle);
    const pending = s.pendingApprovals.get(nativeRequestId);
    if (!pending) throw new AdapterError('unknown_session', `approval ${nativeRequestId} is no longer pending`);
    s.pendingApprovals.delete(nativeRequestId);
    const response = decision.decision === 'allow'
      ? { behavior: 'allow', updatedInput: decision.updatedInput ?? pending.input }
      : { behavior: 'deny', message: decision.message };
    if (decision.decision === 'deny' && pending.toolUseId) s.denied.add(pending.toolUseId);
    s.proc.write({ type: 'control_response', response: { subtype: 'success', request_id: nativeRequestId, response } });
  }

  async compact(handle: SessionHandle): Promise<void> {
    const s = this.get(handle);
    if (s.turn) throw new AdapterError('busy', 'cannot compact while a turn is running');
    this.startTurn(s, true);
    s.proc.write(this.userFrame({ text: '/compact' }));
  }

  compactMode(): 'native' | 'summary_relay' { return 'native'; }
  isTurnActive(handle: SessionHandle): boolean { return !!this.sessions.get(handle.sessionId)?.turn; }

  async setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void> {
    const s = this.get(handle);
    if (s.turn) throw new AdapterError('busy', 'cannot switch model during a turn');
    if (s.modelId === modelId && s.effort === effort) return;
    if (s.modelId !== modelId) { s.reportedModelId = null; s.contextWindow = null; s.lastUsed = null; }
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

  async readQuota(): Promise<QuotaSnapshot[]> { return this.lastQuota ? [this.lastQuota] : []; }

  async listModels(): Promise<BackendModelList> {
    const efforts: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
    const models = [
      { modelId: 'claude-opus-5-5', label: 'Opus 5.5', efforts, isDefault: false },
      { modelId: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts, isDefault: true },
      { modelId: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts, isDefault: false },
    ];
    for (const m of this.seenModels) if (!models.some((x) => x.modelId === m)) models.push({ modelId: m, label: m, efforts, isDefault: false });
    return { backend: this.backend, models, fetchedAt: this.deps.now(), error: null };
  }

  private onFrame(s: ClaudeSession, raw: unknown): void {
    const m = raw as Record<string, any>;
    const sid = s.handle.sessionId, turnId = s.turn?.id ?? null;
    switch (m?.type) {
      case 'system': return this.onSystem(s, m);
      case 'stream_event': {
        if (m.parent_tool_use_id) return;
        const ev = m.event ?? {};
        if (ev.type === 'message_start') s.currentMessageId = ev.message?.id ?? null;
        else if (ev.type === 'content_block_delta') {
          if (ev.delta?.type === 'text_delta' && ev.delta.text) this.emitEv(sid, turnId, { type: 'text_delta', messageId: s.currentMessageId, text: ev.delta.text });
          else if (ev.delta?.type === 'thinking_delta' && ev.delta.thinking) this.emitEv(sid, turnId, { type: 'thought_delta', messageId: s.currentMessageId, text: ev.delta.thinking });
        }
        return;
      }
      case 'assistant': return this.onAssistant(s, m);
      case 'user': return this.onUser(s, m);
      case 'result': return this.onResult(s, m);
      case 'control_request': return this.onControlRequest(s, m);
      case 'control_response': {
        const id = m.response?.request_id;
        const cb = id ? s.pendingControl.get(id) : undefined;
        if (cb) { s.pendingControl.delete(id); cb(m.response); }
        return;
      }
      case 'rate_limit_event': return this.onRateLimit(s, m);
      case 'custom-title':
      case 'summary': {
        const title = String(m.customTitle ?? m.summary ?? m.title ?? '').trim();
        if (title) this.emitEv(sid, turnId, { type: 'title', title });
        return;
      }
      default: this.emitEv(sid, turnId, { type: 'raw', native: raw });
    }
  }

  private onSystem(s: ClaudeSession, m: Record<string, any>): void {
    const sid = s.handle.sessionId, turnId = s.turn?.id ?? null;
    switch (m.subtype) {
      case 'init': {
        if (typeof m.model === 'string') { this.seenModels.add(m.model); s.reportedModelId = m.model; }
        if (s.ready) return;
        s.ready = true;
        const mcp = Array.isArray(m.mcp_servers) ? m.mcp_servers.map((x: any) => ({ name: String(x.name), status: String(x.status) })) : null;
        this.emitEv(sid, turnId, {
          type: 'session_ready', nativeId: String(m.session_id ?? s.nativeId),
          modelId: typeof m.model === 'string' ? m.model : null,
          tools: Array.isArray(m.tools) ? m.tools.map(String) : null, mcpServers: mcp,
        });
        return;
      }
      case 'compact_boundary': {
        const meta = m.compact_metadata ?? {};
        const post = num(meta.post_tokens);
        this.emitEv(sid, turnId, { type: 'compacted', preTokens: num(meta.pre_tokens), postTokens: post, native: true });
        if (post !== null) {
          s.lastUsed = post;
          this.emitEv(sid, turnId, { type: 'usage', context: contextUsage(post, s.contextWindow, 'reported', 'reported', this.deps.now()), turnTotals: null });
        }
        return;
      }
      case 'task_started':
      case 'task_updated':
      case 'task_notification': {
        const taskId = String(m.task_id ?? '');
        const bg = () => [...s.tasks.values()].filter((t) => t.backgrounded).length;
        const before = bg();
        const terminal = m.subtype === 'task_notification' || ['completed', 'stopped', 'killed', 'failed'].includes(String(m.status ?? ''));
        if (terminal) s.tasks.delete(taskId);
        else {
          s.tasks.set(taskId, { backgrounded: m.is_backgrounded === true || s.tasks.get(taskId)?.backgrounded === true });
          if (m.subtype === 'task_started' && m.tool_use_id) this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: String(m.tool_use_id), status: 'in_progress' });
        }
        const after = bg();
        if (after !== before) this.control.emit({ type: 'background', sessionId: sid, running: after });
        return;
      }
      case 'permission_denied':
        if (m.tool_use_id) this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: String(m.tool_use_id), status: 'denied', error: String(m.message ?? 'permission denied') });
        return;
      case 'status': case 'thinking_tokens': case 'hook_started': case 'hook_response': return;
      default: this.emitEv(sid, turnId, { type: 'raw', native: m });
    }
  }

  private onAssistant(s: ClaudeSession, m: Record<string, any>): void {
    const sid = s.handle.sessionId, turnId = s.turn?.id ?? null;
    if (m.parent_tool_use_id) return this.emitEv(sid, turnId, { type: 'raw', native: m });
    const msg = m.message ?? {};
    const messageId: string | null = msg.id ?? null;
    if (typeof msg.model === 'string') { this.seenModels.add(msg.model); s.reportedModelId = msg.model; }
    for (const block of Array.isArray(msg.content) ? msg.content : []) {
      if (block?.type === 'text' && block.text) this.emitEv(sid, turnId, { type: 'message', messageId, text: String(block.text) });
      else if (block?.type === 'tool_use') {
        const name = String(block.name ?? 'tool'), toolCallId = String(block.id);
        this.emitEv(sid, turnId, {
          type: 'tool_call', toolCallId, name, kind: toolKindFromName(name),
          title: claudeToolTitle(name, block.input), input: block.input ?? null, status: 'pending',
        });
        const plan = s.plan.onToolUse(toolCallId, name, block.input);
        if (plan) this.emitEv(sid, turnId, { type: 'plan', entries: plan });
      }
    }
    const u = msg.usage;
    if (u && messageId && messageId !== s.lastUsageMessageId) {
      s.lastUsageMessageId = messageId;
      s.lastUsed = (num(u.input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0);
      this.emitEv(sid, turnId, { type: 'usage', context: contextUsage(s.lastUsed, s.contextWindow, 'reported', 'reported', this.deps.now()), turnTotals: null });
    }
  }

  private onUser(s: ClaudeSession, m: Record<string, any>): void {
    if (m.parent_tool_use_id || m.isReplay || !Array.isArray(m.message?.content)) return;
    const sid = s.handle.sessionId, turnId = s.turn?.id ?? null;
    for (const block of m.message.content) {
      if (block?.type !== 'tool_result') continue;
      const id = String(block.tool_use_id ?? '');
      const output = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
      const status = s.denied.has(id) ? 'denied' : block.is_error && s.turn?.interrupted ? 'cancelled' : block.is_error ? 'failed' : 'completed';
      this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status, ...(block.is_error ? { error: output } : { output }) });
      const plan = s.plan.onToolResult(id, block.content, Boolean(block.is_error || s.denied.has(id)));
      if (plan) this.emitEv(sid, turnId, { type: 'plan', entries: plan, ...(plan.length === 0 ? { clear: true } : {}) });
    }
  }

  private onResult(s: ClaudeSession, m: Record<string, any>): void {
    const sid = s.handle.sessionId, turn = s.turn, turnId = turn?.id ?? null;
    const mu = m.modelUsage && typeof m.modelUsage === 'object' ? (m.modelUsage as Record<string, any>) : {};
    const reported = Object.values(mu);
    const entry = mu[s.modelId] ?? (s.reportedModelId ? mu[s.reportedModelId] : undefined) ?? (reported.length === 1 ? reported[0] : undefined);
    const window = num(entry?.contextWindow);
    if (window !== null) s.contextWindow = window;
    const u = m.usage ?? {};
    const totals: TokenTotals = {
      inputTokens: num(u.input_tokens), cachedInputTokens: num(u.cache_read_input_tokens),
      cacheWriteTokens: num(u.cache_creation_input_tokens), outputTokens: num(u.output_tokens),
      reasoningTokens: num(u.output_tokens_details?.thinking_tokens),
    };
    if (!turn?.compact) this.emitEv(sid, turnId, { type: 'usage', context: contextUsage(s.lastUsed, s.contextWindow, 'reported', 'reported', this.deps.now()), turnTotals: totals });
    const text = typeof m.result === 'string' ? m.result : '';
    const quotaHit = m.api_error_status === 429 || (m.is_error === true && /rate.?limit|usage limit|quota|limit reached/i.test(text));
    const stop = turn?.interrupted || m.terminal_reason === 'aborted_tools' || m.terminal_reason === 'aborted' ? 'interrupted'
      : quotaHit ? 'quota_exhausted'
      : m.is_error === true || String(m.subtype ?? '').startsWith('error') ? 'error'
      : m.stop_reason === 'max_tokens' ? 'max_tokens'
      : m.stop_reason === 'refusal' ? 'refusal' : 'end_turn';
    if (stop === 'quota_exhausted') this.emitEv(sid, turnId, { type: 'error', kind: 'quota', message: text || 'Claude Code usage limit reached', retryable: true });
    else if (stop === 'error') this.emitEv(sid, turnId, { type: 'error', kind: 'backend', message: text || String(m.subtype), retryable: true });
    s.turn = null;
    s.turnsCompleted++;
    s.pendingApprovals.clear();
    s.denied.clear();
    this.emitEv(sid, turnId, { type: 'turn_end', stopReason: stop, totals: turn?.compact ? null : totals, durationMs: num(m.duration_ms) });
  }

  private onControlRequest(s: ClaudeSession, m: Record<string, any>): void {
    const sid = s.handle.sessionId, turnId = s.turn?.id ?? null;
    const req = m.request ?? {}, requestId = String(m.request_id);
    if (req.subtype !== 'can_use_tool') {
      s.proc.write({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: `unsupported control request ${req.subtype}` } });
      return this.emitEv(sid, turnId, { type: 'raw', native: m });
    }
    const toolName = String(req.tool_name ?? 'tool'), input = req.input ?? {};
    const toolUseId = req.tool_use_id ? String(req.tool_use_id) : null;
    s.pendingApprovals.set(requestId, { input, toolUseId });
    const raw: ApprovalRaw = { tool: toolName, kind: approvalKindFromTool(toolKindFromName(toolName)), swarmTool: toolName.startsWith('mcp__swarm__'), input };
    const networkHost = toolName === 'SandboxNetworkAccess' ? String(input.host ?? '') : null;
    if (networkHost !== null) { raw.kind = 'permission_escalation'; raw.networkHost = networkHost; raw.input = { ...input, sandboxNetwork: true }; }
    if (input.dangerouslyDisableSandbox === true) raw.sandboxEscape = true;
    const paths = pathsFromInput(input);
    if (typeof req.blocked_path === 'string' && !paths.includes(req.blocked_path)) paths.push(req.blocked_path);
    if (toolUseId) this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: toolUseId, status: 'awaiting_approval' });
    this.emitEv(sid, turnId, {
      type: 'approval_request', nativeRequestId: requestId, toolCallId: toolUseId,
      title: networkHost !== null ? `沙箱请求联网：${networkHost || '未知主机'}`
        : `${raw.sandboxEscape ? '沙箱外执行 ' : ''}${req.display_name ?? toolName}${req.description ? `: ${req.description}` : ''}`,
      command: typeof input.command === 'string' ? input.command : null, paths, rawInput: raw,
      options: [{ id: 'allow', kind: 'allow_once', label: '允许' }, { id: 'deny', kind: 'reject_once', label: '拒绝' }],
    });
  }

  private onRateLimit(s: ClaudeSession, m: Record<string, any>): void {
    const info = m.rate_limit_info ?? {}, uw = info.unifiedWindows ?? {};
    const mins: Record<string, number> = { five_hour: 300, seven_day: 10080 };
    const windows: QuotaWindow[] = Object.entries(uw as Record<string, any>).map(([name, w]) => {
      const used = num(w?.utilization), resets = num(w?.resetsAt);
      const status = info.status === 'rejected' && info.rateLimitType === name ? 'exhausted' : quotaStatus(used, w?.status ?? null);
      return { name, windowMinutes: mins[name] ?? null, usedFraction: used, resetsAt: resets !== null ? resets * 1000 : null, status };
    });
    if (windows.length === 0 && info.rateLimitType) {
      const resets = num(info.resetsAt);
      windows.push({ name: String(info.rateLimitType), windowMinutes: mins[info.rateLimitType] ?? null, usedFraction: null, resetsAt: resets !== null ? resets * 1000 : null, status: quotaStatus(null, info.status ?? null) });
    }
    const snapshot: QuotaSnapshot = { backend: this.backend, group: null, plan: null, windows, provenance: 'reported', fetchedAt: this.deps.now() };
    this.lastQuota = snapshot;
    this.emitEv(s.handle.sessionId, s.turn?.id ?? null, { type: 'quota', snapshot });
  }
}

function claudeToolTitle(name: string, input: any): string {
  if (!input || typeof input !== 'object') return name;
  for (const k of ['command', 'file_path', 'pattern', 'description']) if (typeof input[k] === 'string') return `${name}: ${input[k]}`;
  return name;
}
