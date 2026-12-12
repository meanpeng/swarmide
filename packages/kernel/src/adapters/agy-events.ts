import type { ApprovalOption, EngineSessionId, SessionHandle, SessionOpenOptions, StopReason, TokenTotals, TurnId } from '@swarmide/shared';
import { contextUsage, emptyTotals, num } from '../metrics/context';
import { asArray, asRecord } from '../util/json';
import type { IncomingNotification, IncomingRequest, JsonRpcPeer, RpcId } from '../util/jsonrpc';
import type { LineTransport } from '../util/transport';
import { pathsFromInput, type ApprovalRaw } from './approval-raw';
import type { AgyExecCalls } from './agy-exec';
import { acpKind, acpStatus, isAgySwarmTool, pickOption, READ_LIKE } from './agy-protocol';
import { AdapterBase, approvalKindFromTool, parsePlanEntries } from './types';

export interface PromptResult {
  stopReason?: string;
  usage?: Record<string, unknown>;
}
export type PromptReply = { result: PromptResult } | { error: Error };
export interface PendingSteer {
  text: string;
  precedingChunks: number;
  resolve: () => void;
  reject: (error: Error) => void;
  result?: PromptResult;
}
export interface AgyTurn {
  id: TurnId;
  modelId: string;
  startedAt: number;
  interrupted: boolean;
  compact: boolean;
  text: string[];
  totals: TokenTotals | null;
  pendingSteer: PendingSteer | null;
}
export interface AgySession {
  handle: SessionHandle;
  opts: SessionOpenOptions;
  acpId: string;
  modelId: string;
  configuredModelId: string;
  front: Front;
  turn: AgyTurn | null;
  turnSeq: number;
  lastUsed: number | null;
  commands: Set<string> | null;
  compactPre: number | null;
  approvals: Map<string, { rpcId: RpcId; options: ApprovalOption[] }>;
  expected: { model: string; tier: string | null } | null;
  replaying: boolean;
  closing: boolean;
  lastPlan: string | null;
  /** `execute` tool calls by owning turn: their structured `exit_code` decides the terminal status. */
  execCalls: AgyExecCalls;
}
export interface Front {
  key: string;
  proc: LineTransport;
  peer: JsonRpcPeer;
  ready: Promise<void>;
  opening: number;
  closing: Promise<void> | null;
  canClose: boolean;
  canResume: boolean;
  unattended: boolean;
  byAcp: Map<string, AgySession>;
}

/** Inbound side of the ACP protocol: prompt replies, permission requests and session updates mapped onto kernel events. */
export abstract class AgyEventMapper extends AdapterBase {
  protected readonly sessions = new Map<EngineSessionId, AgySession>();
  protected readonly knownCommands = new Map<string, string>();

  protected settlePrompt(s: AgySession, turn: AgyTurn, reply: PromptReply): void {
    if (s.turn !== turn || this.sessions.get(s.handle.sessionId) !== s) return;
    if ('result' in reply && reply.result?.usage) {
      const u = reply.result.usage;
      const totals = (turn.totals ??= emptyTotals());
      const delta: TokenTotals = {
        inputTokens: num(u.inputTokens),
        cachedInputTokens: num(u.cachedReadTokens),
        cacheWriteTokens: num(u.cachedWriteTokens),
        outputTokens: num(u.outputTokens),
        reasoningTokens: num(u.thoughtTokens),
      };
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
    if (turn.compact) {
      if (stop === 'end_turn') s.compactPre = s.lastUsed;
      else if (stop !== 'interrupted') stop = 'error';
    }
    for (const r of s.execCalls.endTurn(turn.id))
      this.emitEv(sid, turn.id, {
        type: 'tool_update',
        toolCallId: r.id,
        status: 'completed',
        ...(r.output !== undefined ? { output: r.output } : {}),
      });
    s.turn = null;
    s.approvals.clear();
    this.emitEv(sid, turn.id, {
      type: 'turn_end',
      stopReason: stop,
      totals: turn.compact ? null : turn.totals,
      durationMs: this.deps.now() - turn.startedAt,
    });
  }

  protected cancelPrompt(s: AgySession): void {
    for (const [, a] of s.approvals) s.front.peer.respond(a.rpcId, { outcome: { outcome: 'cancelled' } });
    s.approvals.clear();
    s.front.peer.notify('session/cancel', { sessionId: s.acpId });
  }

  protected onRequest(f: Front, r: IncomingRequest): void {
    const p = asRecord(r.params);
    const s = typeof p.sessionId === 'string' ? f.byAcp.get(p.sessionId) : undefined;
    if (r.method !== 'session/request_permission' || !s) {
      f.peer.respondError(r.id, -32601, `SwarmIDE does not handle ${r.method}`);
      if (s) this.emitEv(s.handle.sessionId, s.turn?.id ?? null, { type: 'raw', native: { method: r.method, params: r.params } });
      return;
    }
    const sid = s.handle.sessionId,
      turnId = s.turn?.id ?? null,
      tc = asRecord(p.toolCall);
    const name = String(tc.name ?? tc.title ?? 'tool'),
      kind = acpKind(tc.kind, name);
    const options: ApprovalOption[] = asArray(p.options).flatMap((raw) => {
      const o = asRecord(raw);
      return typeof o.optionId === 'string' && o.optionId && isApprovalOptionKind(o.kind)
        ? [{ id: o.optionId, kind: o.kind, label: String(o.name ?? o.optionId) }]
        : [];
    });
    const input = tc.rawInput ?? tc.args ?? null,
      inputFields = asRecord(input);
    const nativeId = String(r.id),
      swarmTool = isAgySwarmTool(name, input);
    const command =
      typeof inputFields.CommandLine === 'string'
        ? inputFields.CommandLine
        : typeof inputFields.command === 'string'
          ? inputFields.command
          : null;
    const paths = [
      ...new Set([
        ...pathsFromInput(input),
        ...asArray(tc.locations)
          .map((l) => String(asRecord(l).path ?? ''))
          .filter(Boolean),
      ]),
    ];
    const isReadLike = READ_LIKE.has(kind) || name === 'search_web';
    let auto: ApprovalRaw['autoDecision'];
    if (swarmTool) auto = { decision: 'allow', reason: '本地 swarm-mcp 工具，宿主自动批准' };
    else if (s.opts.trimUserExtensions && (name === 'invoke_subagent' || name === 'define_subagent'))
      auto = { decision: 'deny', reason: '成员禁止派生内置子代理' };
    else if (s.opts.permission === 'read_only' && !isReadLike) auto = { decision: 'deny', reason: '只读成员：宿主拒绝写/执行' };
    if (auto || options.length === 0) {
      const { optionId, refusedAllow } = pickOption(
        options,
        auto?.decision === 'allow' ? { decision: 'allow', scope: 'once' } : { decision: 'deny', message: auto?.reason ?? '' },
      );
      f.peer.respond(r.id, { outcome: optionId === null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId } });
      if (optionId === null) auto = { decision: 'cancelled', reason: 'Antigravity 未提供可用的审批选项' };
      else if (refusedAllow) auto = { decision: 'deny', reason: 'Antigravity 未提供单次放行选项' };
    } else s.approvals.set(nativeId, { rpcId: r.id, options });
    // A command retried outside agy's terminal sandbox: like Claude's `dangerouslyDisableSandbox`, never auto-approved.
    const sandboxEscape = inputFields.BypassSandbox === true;
    const raw: ApprovalRaw = {
      tool: name,
      kind: approvalKindFromTool(kind),
      swarmTool,
      ...(isReadLike ? { readOnly: true } : {}),
      input,
      ...(sandboxEscape ? { sandboxEscape } : {}),
      ...(auto ? { autoDecision: auto } : {}),
    };
    this.emitEv(sid, turnId, {
      type: 'approval_request',
      nativeRequestId: nativeId,
      toolCallId: tc.toolCallId ? String(tc.toolCallId) : null,
      title: `${sandboxEscape ? '沙箱外执行 ' : ''}${String(tc.title ?? name)}`,
      command,
      paths,
      rawInput: raw,
      options,
    });
  }

  private emitPlan(s: AgySession, turnId: TurnId | null, raw: unknown): void {
    const entries = parsePlanEntries(raw),
      sig = JSON.stringify(entries);
    if (sig !== s.lastPlan) {
      s.lastPlan = sig;
      this.emitEv(s.handle.sessionId, turnId, { type: 'plan', entries });
    }
  }

  protected onNotification(f: Front, n: IncomingNotification): void {
    if (n.method !== 'session/update') return;
    const p = asRecord(n.params);
    const s = typeof p.sessionId === 'string' ? f.byAcp.get(p.sessionId) : undefined;
    if (!s) return;
    const u = asRecord(p.update),
      content = asRecord(u.content),
      sid = s.handle.sessionId,
      turnId = s.turn?.id ?? null;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (s.replaying || content.type !== 'text') return;
        s.turn?.text.push(String(content.text ?? ''));
        this.emitEv(sid, turnId, { type: 'text_delta', messageId: null, text: String(content.text ?? '') });
        return;
      case 'agent_thought_chunk':
        if (!s.replaying && content.type === 'text')
          this.emitEv(sid, turnId, { type: 'thought_delta', messageId: null, text: String(content.text ?? '') });
        return;
      case 'user_message_chunk':
      case 'current_mode_update':
        return;
      case 'session_info_update': {
        const title = typeof u.title === 'string' ? u.title.trim() : '';
        if (title) this.emitEv(sid, turnId, { type: 'title', title });
        return;
      }
      case 'tool_call': {
        if (s.replaying) return;
        const name = String(u.name ?? u.title ?? 'tool'),
          input = u.rawInput ?? u.args ?? null,
          kind = acpKind(u.kind, name);
        s.execCalls.started(String(u.toolCallId), turnId, kind === 'execute');
        this.emitEv(sid, turnId, {
          type: 'tool_call',
          toolCallId: String(u.toolCallId),
          name,
          kind,
          title: String(u.title ?? name),
          input,
          status: acpStatus(u.status),
        });
        const steps = asRecord(input).steps;
        if (name === 'update_steps' && Array.isArray(steps)) this.emitPlan(s, turnId, steps);
        return;
      }
      case 'tool_call_update': {
        if (s.replaying) return;
        for (const c of asArray(u.content).map(asRecord))
          if (c.type === 'diff' && u.status === 'completed')
            this.emitEv(sid, turnId, { type: 'diff', toolCallId: String(u.toolCallId), path: String(c.path ?? ''), unifiedDiff: null });
        const id = String(u.toolCallId),
          out = u.rawOutput === undefined ? undefined : typeof u.rawOutput === 'string' ? u.rawOutput : JSON.stringify(u.rawOutput);
        const v = s.execCalls.update(id, acpStatus(u.status), u.rawOutput, out, turnId);
        if (!v) return;
        if (v.error)
          this.emitEv(sid, turnId, {
            type: 'tool_update',
            toolCallId: id,
            status: v.status,
            ...(out !== undefined ? { output: out } : {}),
            error: v.error,
          });
        else
          this.emitEv(sid, turnId, {
            type: 'tool_update',
            toolCallId: id,
            status: v.status,
            ...(out !== undefined ? (v.status === 'failed' ? { error: out } : { output: out }) : {}),
          });
        return;
      }
      case 'plan':
        return this.emitPlan(s, turnId, u.entries);
      case 'usage_update': {
        const used = num(u.used),
          size = num(u.size);
        this.emitEv(sid, turnId, {
          type: 'usage',
          modelId: s.turn?.modelId ?? s.configuredModelId,
          context: contextUsage(used, size, 'reported', 'reported', this.deps.now()),
          turnTotals: null,
        });
        if (used !== null && s.compactPre !== null && !s.turn?.compact && used !== 0) {
          const pre = s.compactPre;
          s.compactPre = null;
          if (used < pre) this.emitEv(sid, turnId, { type: 'compacted', preTokens: pre, postTokens: used, native: true });
          else
            this.emitEv(sid, turnId, {
              type: 'error',
              kind: 'backend',
              message: `agy /compact 未确认：压缩后上下文 ${used} 未低于压缩前 ${pre}`,
              retryable: true,
            });
        }
        if (used !== null) s.lastUsed = used;
        return;
      }
      case 'config_option_update': {
        if (!s.expected) return;
        const opts = asArray(u.configOptions).map(asRecord);
        const model = opts.find((o) => o.id === 'model')?.currentValue;
        const tier = opts.find((o) => o.id === 'thought_level')?.currentValue ?? null;
        const exp = s.expected;
        s.expected = null;
        if (model !== exp.model || (exp.tier !== null && tier !== exp.tier))
          this.emitEv(sid, turnId, {
            type: 'error',
            kind: 'backend',
            message: `agy 模型确认不一致：期望 ${exp.model}${exp.tier ? `/${exp.tier}` : ''}，服务端为 ${model}/${tier}`,
            retryable: false,
          });
        return;
      }
      case 'available_commands_update': {
        const list = asArray(u.availableCommands).map(asRecord);
        s.commands = new Set(list.map((c) => String(c.name)));
        for (const c of list) {
          const name = String(c.name ?? '').trim();
          if (name) this.knownCommands.set(name, String(c.description ?? '').trim());
        }
        return;
      }
      default:
        this.emitEv(sid, turnId, { type: 'raw', native: u });
    }
  }
}

const APPROVAL_OPTION_KINDS: ReadonlySet<unknown> = new Set<ApprovalOption['kind']>([
  'allow_once',
  'allow_always',
  'reject_once',
  'reject_always',
]);
const isApprovalOptionKind = (v: unknown): v is ApprovalOption['kind'] => APPROVAL_OPTION_KINDS.has(v);
