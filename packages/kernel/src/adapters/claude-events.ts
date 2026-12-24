import type {
  EngineSessionId,
  QuotaSnapshot,
  QuotaWindow,
  SessionHandle,
  SessionOpenOptions,
  TokenTotals,
  TurnId,
  Effort,
} from '@swarmide/shared';
import { contextUsage, num, quotaStatus } from '../metrics/context';
import { asArray, asRecord, isRecord, strOrNull, type JsonRecord } from '../util/json';
import type { LineTransport } from '../util/transport';
import type { ClaudePlanReducer } from './claude-plan';
import { webToolHost } from './claude-launch';
import { pathsFromInput, type ApprovalRaw } from './approval-raw';
import { AdapterBase, approvalKindFromTool, toolKindFromName } from './types';

interface ClaudeTurn {
  id: TurnId;
  startedAt: number;
  interrupted: boolean;
  compact: boolean;
  /** The CLI already reported how this turn's compaction ended. */
  compactSettled: boolean;
  selfStarted: boolean;
}

export interface ClaudeSession {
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
  /** Background commands last reported to the kernel. */
  background: number;
  /** The CLI sends the full background list; the per-task frames then no longer decide the count. */
  listsBackground: boolean;
  controlSeq: number;
  pendingControl: Map<string, (resp: unknown) => void>;
  turnsCompleted: number;
  plan: ClaudePlanReducer;
}

/** Inbound side of the Claude Code stream-json protocol: stdout frames mapped onto kernel events. */
export abstract class ClaudeEventMapper extends AdapterBase {
  protected readonly sessions = new Map<EngineSessionId, ClaudeSession>();
  protected lastQuota: QuotaSnapshot | null = null;
  protected sandboxAvailable = false;
  protected readonly seenModels = new Set<string>();

  protected startTurn(s: ClaudeSession, kind: 'user' | 'compact' | 'self'): TurnId {
    const id = this.nextTurnId(s.nativeId, ++s.turnSeq);
    s.turn = {
      id,
      startedAt: this.deps.now(),
      interrupted: false,
      compact: kind === 'compact',
      compactSettled: false,
      selfStarted: kind === 'self',
    };
    if (kind === 'self') this.control.emit({ type: 'self_turn', sessionId: s.handle.sessionId, turnId: id });
    this.emitEv(s.handle.sessionId, id, { type: 'turn_started' });
    return id;
  }

  /** Claude Code resumes by itself when a background task finishes: main-thread output without a turn starts one. */
  private startsSelfTurn(s: ClaudeSession, m: JsonRecord): boolean {
    if (s.turn || s.closing || m.parent_tool_use_id) return false;
    return m.type === 'assistant' || (m.type === 'stream_event' && asRecord(m.event).type === 'message_start');
  }

  protected reportBackground(s: ClaudeSession, running: number): void {
    if (running === s.background) return;
    s.background = running;
    this.control.emit({ type: 'background', sessionId: s.handle.sessionId, running });
  }

  protected onFrame(s: ClaudeSession, raw: unknown): void {
    const m = asRecord(raw);
    if (this.startsSelfTurn(s, m)) this.startTurn(s, 'self');
    const sid = s.handle.sessionId,
      turnId = s.turn?.id ?? null;
    switch (m.type) {
      case 'system':
        return this.onSystem(s, m);
      case 'stream_event': {
        if (m.parent_tool_use_id) return;
        const ev = asRecord(m.event);
        if (ev.type === 'message_start') s.currentMessageId = strOrNull(asRecord(ev.message).id);
        else if (ev.type === 'content_block_delta') {
          const delta = asRecord(ev.delta);
          if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text)
            this.emitEv(sid, turnId, { type: 'text_delta', messageId: s.currentMessageId, text: delta.text });
          else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking)
            this.emitEv(sid, turnId, { type: 'thought_delta', messageId: s.currentMessageId, text: delta.thinking });
        }
        return;
      }
      case 'assistant':
        return this.onAssistant(s, m);
      case 'user':
        return this.onUser(s, m);
      case 'result':
        return this.onResult(s, m);
      case 'control_request':
        return this.onControlRequest(s, m);
      case 'control_response': {
        const id = strOrNull(asRecord(m.response).request_id);
        const cb = id ? s.pendingControl.get(id) : undefined;
        if (id && cb) {
          s.pendingControl.delete(id);
          cb(m.response);
        }
        return;
      }
      case 'rate_limit_event':
        return this.onRateLimit(s, m);
      case 'custom-title':
      case 'summary': {
        const title = String(m.customTitle ?? m.summary ?? m.title ?? '').trim();
        if (title) this.emitEv(sid, turnId, { type: 'title', title });
        return;
      }
      default:
        this.emitEv(sid, turnId, { type: 'raw', native: raw });
    }
  }

  private onSystem(s: ClaudeSession, m: JsonRecord): void {
    const sid = s.handle.sessionId,
      turnId = s.turn?.id ?? null;
    switch (m.subtype) {
      case 'init': {
        if (typeof m.model === 'string') {
          this.seenModels.add(m.model);
          s.reportedModelId = m.model;
        }
        if (s.ready) return;
        s.ready = true;
        const mcp = Array.isArray(m.mcp_servers)
          ? m.mcp_servers.map((x: unknown) => ({ name: String(asRecord(x).name), status: String(asRecord(x).status) }))
          : null;
        this.emitEv(sid, turnId, {
          type: 'session_ready',
          nativeId: String(m.session_id ?? s.nativeId),
          modelId: typeof m.model === 'string' ? m.model : null,
          tools: Array.isArray(m.tools) ? m.tools.map(String) : null,
          mcpServers: mcp,
        });
        return;
      }
      case 'compact_boundary': {
        if (s.turn) s.turn.compactSettled = true;
        const meta = asRecord(m.compact_metadata);
        const post = num(meta.post_tokens);
        this.emitEv(sid, turnId, { type: 'compacted', preTokens: num(meta.pre_tokens), postTokens: post, native: true });
        if (post !== null) {
          s.lastUsed = post;
          this.emitEv(sid, turnId, {
            type: 'usage',
            context: contextUsage(post, s.contextWindow, 'reported', 'reported', this.deps.now()),
            turnTotals: null,
          });
        }
        return;
      }
      case 'task_started':
      case 'task_updated':
      case 'task_notification': {
        const taskId = String(m.task_id ?? '');
        const patch = asRecord(m.patch); // `task_updated` nests the changed fields
        const terminal =
          m.subtype === 'task_notification' || ['completed', 'stopped', 'killed', 'failed'].includes(String(patch.status ?? ''));
        if (terminal) s.tasks.delete(taskId);
        else {
          const backgrounded = m.is_backgrounded === true || patch.is_backgrounded === true || s.tasks.get(taskId)?.backgrounded === true;
          s.tasks.set(taskId, { backgrounded });
          if (m.subtype === 'task_started' && m.tool_use_id)
            this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: String(m.tool_use_id), status: 'in_progress' });
        }
        if (!s.listsBackground) this.reportBackground(s, [...s.tasks.values()].filter((t) => t.backgrounded).length);
        return;
      }
      case 'background_tasks_changed':
        // Full list on every change, so a missed start or end cannot leave a stale count. `ambient` is the CLI's own housekeeping.
        s.listsBackground = true;
        this.reportBackground(s, asArray(m.tasks).filter((t) => asRecord(t).ambient !== true).length);
        return;
      case 'permission_denied':
        if (m.tool_use_id)
          this.emitEv(sid, turnId, {
            type: 'tool_update',
            toolCallId: String(m.tool_use_id),
            status: 'denied',
            error: String(m.message ?? 'permission denied'),
          });
        return;
      case 'status':
        if (m.parent_tool_use_id) return;
        if (m.status === 'compacting') this.emitEv(sid, turnId, { type: 'compacting' });
        else if (typeof m.compact_result === 'string' && m.compact_result !== 'success') {
          if (s.turn) s.turn.compactSettled = true;
          this.emitEv(sid, turnId, { type: 'compact_failed', message: strOrNull(m.compact_error) });
        }
        return;
      case 'thinking_tokens':
      case 'hook_started':
      case 'hook_response':
        return;
      default:
        this.emitEv(sid, turnId, { type: 'raw', native: m });
    }
  }

  private onAssistant(s: ClaudeSession, m: JsonRecord): void {
    const sid = s.handle.sessionId,
      turnId = s.turn?.id ?? null;
    if (m.parent_tool_use_id) return this.emitEv(sid, turnId, { type: 'raw', native: m });
    const msg = asRecord(m.message);
    const messageId = strOrNull(msg.id);
    if (typeof msg.model === 'string') {
      this.seenModels.add(msg.model);
      s.reportedModelId = msg.model;
    }
    for (const block of asArray(msg.content).map(asRecord)) {
      if (block.type === 'text' && block.text) this.emitEv(sid, turnId, { type: 'message', messageId, text: String(block.text) });
      else if (block.type === 'tool_use') {
        const name = String(block.name ?? 'tool'),
          toolCallId = String(block.id);
        this.emitEv(sid, turnId, {
          type: 'tool_call',
          toolCallId,
          name,
          kind: toolKindFromName(name),
          title: claudeToolTitle(name, block.input),
          input: block.input ?? null,
          status: 'pending',
        });
        const plan = s.plan.onToolUse(toolCallId, name, block.input);
        if (plan) this.emitEv(sid, turnId, { type: 'plan', entries: plan });
      }
    }
    const u = msg.usage ? asRecord(msg.usage) : null;
    if (u && messageId && messageId !== s.lastUsageMessageId) {
      s.lastUsageMessageId = messageId;
      s.lastUsed = (num(u.input_tokens) ?? 0) + (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0);
      this.emitEv(sid, turnId, {
        type: 'usage',
        context: contextUsage(s.lastUsed, s.contextWindow, 'reported', 'reported', this.deps.now()),
        turnTotals: null,
      });
    }
  }

  private onUser(s: ClaudeSession, m: JsonRecord): void {
    const content = asRecord(m.message).content;
    if (m.parent_tool_use_id || m.isReplay || !Array.isArray(content)) return;
    const sid = s.handle.sessionId,
      turnId = s.turn?.id ?? null;
    for (const block of content.map(asRecord)) {
      if (block.type !== 'tool_result') continue;
      const id = String(block.tool_use_id ?? '');
      const output = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
      const status = s.denied.has(id)
        ? 'denied'
        : block.is_error && s.turn?.interrupted
          ? 'cancelled'
          : block.is_error
            ? 'failed'
            : 'completed';
      this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status, ...(block.is_error ? { error: output } : { output }) });
      const plan = s.plan.onToolResult(id, block.content, Boolean(block.is_error || s.denied.has(id)));
      if (plan) this.emitEv(sid, turnId, { type: 'plan', entries: plan, ...(plan.length === 0 ? { clear: true } : {}) });
    }
  }

  private onResult(s: ClaudeSession, m: JsonRecord): void {
    const sid = s.handle.sessionId,
      turn = s.turn,
      turnId = turn?.id ?? null;
    const mu = asRecord(m.modelUsage);
    const reported = Object.values(mu);
    const entry =
      mu[s.modelId] ?? (s.reportedModelId ? mu[s.reportedModelId] : undefined) ?? (reported.length === 1 ? reported[0] : undefined);
    const window = num(asRecord(entry).contextWindow);
    if (window !== null) s.contextWindow = window;
    const u = asRecord(m.usage);
    const totals: TokenTotals = {
      inputTokens: num(u.input_tokens),
      cachedInputTokens: num(u.cache_read_input_tokens),
      cacheWriteTokens: num(u.cache_creation_input_tokens),
      outputTokens: num(u.output_tokens),
      reasoningTokens: num(asRecord(u.output_tokens_details).thinking_tokens),
    };
    if (!turn?.compact)
      this.emitEv(sid, turnId, {
        type: 'usage',
        context: contextUsage(s.lastUsed, s.contextWindow, 'reported', 'reported', this.deps.now()),
        turnTotals: totals,
      });
    const text = typeof m.result === 'string' ? m.result : '';
    const quotaHit = m.api_error_status === 429 || (m.is_error === true && /rate.?limit|usage limit|quota|limit reached/i.test(text));
    const stop =
      turn?.interrupted || m.terminal_reason === 'aborted_tools' || m.terminal_reason === 'aborted'
        ? 'interrupted'
        : quotaHit
          ? 'quota_exhausted'
          : m.is_error === true || String(m.subtype ?? '').startsWith('error')
            ? 'error'
            : m.stop_reason === 'max_tokens'
              ? 'max_tokens'
              : m.stop_reason === 'refusal'
                ? 'refusal'
                : 'end_turn';
    if (stop === 'quota_exhausted')
      this.emitEv(sid, turnId, { type: 'error', kind: 'quota', message: text || 'Claude Code usage limit reached', retryable: true });
    else if (stop === 'error')
      this.emitEv(sid, turnId, { type: 'error', kind: 'backend', message: text || String(m.subtype), retryable: true });
    // `/compact` with nothing to compact ends normally, with only a text reply.
    if (turn?.compact && !turn.compactSettled && stop === 'end_turn')
      this.emitEv(sid, turnId, { type: 'compact_failed', message: text || null });
    s.turn = null;
    s.turnsCompleted++;
    s.pendingApprovals.clear();
    s.denied.clear();
    this.emitEv(sid, turnId, { type: 'turn_end', stopReason: stop, totals: turn?.compact ? null : totals, durationMs: num(m.duration_ms) });
  }

  private onControlRequest(s: ClaudeSession, m: JsonRecord): void {
    const sid = s.handle.sessionId,
      turnId = s.turn?.id ?? null;
    const req = asRecord(m.request),
      requestId = String(m.request_id);
    if (req.subtype !== 'can_use_tool') {
      s.proc.write({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: `unsupported control request ${req.subtype}` },
      });
      return this.emitEv(sid, turnId, { type: 'raw', native: m });
    }
    const toolName = String(req.tool_name ?? 'tool'),
      input = asRecord(req.input);
    const toolUseId = req.tool_use_id ? String(req.tool_use_id) : null;
    s.pendingApprovals.set(requestId, { input, toolUseId });
    const raw: ApprovalRaw = {
      tool: toolName,
      kind: approvalKindFromTool(toolKindFromName(toolName)),
      swarmTool: toolName.startsWith('mcp__swarm__'),
      input,
    };
    const networkHost = toolName === 'SandboxNetworkAccess' ? String(input.host ?? '') : null;
    if (networkHost !== null) {
      raw.kind = 'permission_escalation';
      raw.networkHost = networkHost;
      raw.input = { ...input, sandboxNetwork: true };
    }
    // Built-in web tools open connections outside the Bash sandbox: classify them as network requests too.
    else if (toolName === 'WebFetch' || toolName === 'WebSearch') raw.networkHost = webToolHost(toolName, input);
    if (input.dangerouslyDisableSandbox === true) raw.sandboxEscape = true;
    else if (toolName === 'Bash' && s.opts.sandbox && this.sandboxAvailable) raw.confined = true;
    const paths = pathsFromInput(input);
    if (typeof req.blocked_path === 'string' && !paths.includes(req.blocked_path)) paths.push(req.blocked_path);
    if (toolUseId) this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: toolUseId, status: 'awaiting_approval' });
    this.emitEv(sid, turnId, {
      type: 'approval_request',
      nativeRequestId: requestId,
      toolCallId: toolUseId,
      title:
        networkHost !== null
          ? `沙箱请求联网：${networkHost || '未知主机'}`
          : `${raw.sandboxEscape ? '沙箱外执行 ' : ''}${req.display_name ?? toolName}${req.description ? `: ${req.description}` : ''}`,
      command: typeof input.command === 'string' ? input.command : null,
      paths,
      rawInput: raw,
      options: [
        { id: 'allow', kind: 'allow_once', label: '允许' },
        { id: 'deny', kind: 'reject_once', label: '拒绝' },
      ],
    });
  }

  private onRateLimit(s: ClaudeSession, m: JsonRecord): void {
    const info = asRecord(m.rate_limit_info),
      uw = asRecord(info.unifiedWindows);
    const mins: Record<string, number> = { five_hour: 300, seven_day: 10080 };
    const windows: QuotaWindow[] = Object.entries(uw).map(([name, raw]) => {
      const w = asRecord(raw);
      const used = num(w.utilization),
        resets = num(w.resetsAt);
      const status = info.status === 'rejected' && info.rateLimitType === name ? 'exhausted' : quotaStatus(used, strOrNull(w.status));
      return { name, windowMinutes: mins[name] ?? null, usedFraction: used, resetsAt: resets !== null ? resets * 1000 : null, status };
    });
    if (windows.length === 0 && info.rateLimitType) {
      const resets = num(info.resetsAt);
      windows.push({
        name: String(info.rateLimitType),
        windowMinutes: mins[String(info.rateLimitType)] ?? null,
        usedFraction: null,
        resetsAt: resets !== null ? resets * 1000 : null,
        status: quotaStatus(null, strOrNull(info.status)),
      });
    }
    const snapshot: QuotaSnapshot = {
      backend: this.backend,
      group: null,
      plan: null,
      windows,
      provenance: 'reported',
      fetchedAt: this.deps.now(),
    };
    this.lastQuota = snapshot;
    this.emitEv(s.handle.sessionId, s.turn?.id ?? null, { type: 'quota', snapshot });
  }
}

function claudeToolTitle(name: string, input: unknown): string {
  if (!isRecord(input)) return name;
  for (const k of ['command', 'file_path', 'pattern', 'description']) if (typeof input[k] === 'string') return `${name}: ${input[k]}`;
  return name;
}
