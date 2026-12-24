import type { EngineSessionId, QuotaSnapshot, TurnId } from '@swarmide/shared';
import type { v2 } from '@swarmide/shared/codex';
import { contextUsage, mergeQuota, num } from '../metrics/context';
import { asArray, asRecord, isRecord, type JsonRecord } from '../util/json';
import type { IncomingNotification, IncomingRequest } from '../util/jsonrpc';
import { descendantsOf, killTree, matchOrphans, type OrphanItem } from '../util/proc';
import { codexApprovalRaw } from './codex-sandbox';
import type { ApprovalRaw } from './approval-raw';
import {
  codexQuota,
  diffTotals,
  IGNORED_NOTIFICATIONS,
  isQuotaError,
  mapStatus,
  mcpErrorText,
  mcpResultText,
  type CodexServer,
  type CodexSession,
  type TrackedItem,
} from './codex-protocol';
import { AdapterBase, parsePlanEntries } from './types';

/** Inbound side of the Codex app-server protocol: server requests and notifications mapped onto kernel events. */
export abstract class CodexEventMapper extends AdapterBase {
  protected readonly sessions = new Map<EngineSessionId, CodexSession>();
  protected readonly byThread = new Map<string, CodexSession>();
  /** Latest usage per account home. */
  protected readonly lastQuota = new Map<string, QuotaSnapshot>();

  /** A session may have stopped using its server: its turn ended or its leftover commands did. */
  protected abstract sessionSettled(): void;

  protected beginTurn(s: CodexSession, id: TurnId, compact: boolean): void {
    if (s.turn?.id === id) return;
    s.turn = { id, modelId: s.configuredModelId, startedAt: this.deps.now(), interrupted: false, compact, totalAtStart: s.lastTotal };
    this.emitEv(s.handle.sessionId, id, { type: 'turn_started' });
  }

  private sessionFor(params: JsonRecord): CodexSession | undefined {
    return typeof params.threadId === 'string' ? this.byThread.get(params.threadId) : undefined;
  }

  protected onServerRequest(srv: CodexServer, r: IncomingRequest): void {
    const p = asRecord(r.params);
    const s = this.sessionFor(p);
    const isApproval =
      r.method === 'item/commandExecution/requestApproval' ||
      r.method === 'item/fileChange/requestApproval' ||
      r.method === 'item/permissions/requestApproval';
    if (!s || !isApproval) {
      srv.peer.respondError(r.id, -32601, `SwarmIDE does not handle ${r.method}`);
      const first = s ?? [...srv.sessions].map((id) => this.sessions.get(id)).find(Boolean);
      if (first)
        this.emitEv(first.handle.sessionId, first.turn?.id ?? null, { type: 'raw', native: { method: r.method, params: r.params } });
      return;
    }
    const nativeId = String(r.id);
    const requestedPermissions =
      r.method === 'item/permissions/requestApproval' ? (p.permissions as v2.RequestPermissionProfile | undefined) : undefined;
    s.approvals.set(nativeId, { rpcId: r.id, method: r.method, requestedPermissions });
    const item = typeof p.itemId === 'string' ? s.items.get(p.itemId) : undefined;
    const command = typeof p.command === 'string' ? p.command : (item?.command ?? null);
    const kind: ApprovalRaw['kind'] =
      r.method === 'item/commandExecution/requestApproval'
        ? 'command'
        : r.method === 'item/fileChange/requestApproval'
          ? 'file_change'
          : 'permission_escalation';
    const permFsPaths = [
      ...(Array.isArray(requestedPermissions?.fileSystem?.read) ? requestedPermissions.fileSystem.read : []),
      ...(Array.isArray(requestedPermissions?.fileSystem?.write) ? requestedPermissions.fileSystem.write : []),
    ].filter((x): x is string => typeof x === 'string' && x.length > 0);
    const paths = [...new Set([...(item?.paths ?? []), ...(typeof p.grantRoot === 'string' ? [p.grantRoot] : []), ...permFsPaths])];
    const turnId = (typeof p.turnId === 'string' ? p.turnId : (s.turn?.id ?? null)) as TurnId | null;
    if (typeof p.itemId === 'string')
      this.emitEv(s.handle.sessionId, turnId, { type: 'tool_update', toolCallId: p.itemId, status: 'awaiting_approval' });
    this.emitEv(s.handle.sessionId, turnId, {
      type: 'approval_request',
      nativeRequestId: nativeId,
      toolCallId: typeof p.itemId === 'string' ? p.itemId : null,
      title: String(p.reason ?? (command ? `执行命令: ${command}` : kind === 'file_change' ? '修改文件' : '权限请求')),
      command,
      paths,
      rawInput: codexApprovalRaw(r.method, kind, p, s.opts.permission),
      options: [
        { id: 'accept', kind: 'allow_once', label: '允许' },
        { id: 'acceptForSession', kind: 'allow_always', label: '本会话内允许' },
        { id: 'decline', kind: 'reject_once', label: '拒绝' },
      ],
    });
  }

  protected onNotification(srv: CodexServer, n: IncomingNotification): void {
    const p = asRecord(n.params);
    if (n.method === 'thread/closed') return;
    if (n.method === 'account/rateLimits/updated') {
      const update = codexQuota(p.rateLimits ?? p, this.deps.now());
      if (update) {
        const snap = mergeQuota(this.lastQuota.get(srv.home), update);
        this.lastQuota.set(srv.home, snap);
        const first = [...srv.sessions].map((id) => this.sessions.get(id)).find(Boolean);
        if (first) this.emitEv(first.handle.sessionId, null, { type: 'quota', snapshot: snap });
      }
      return;
    }
    const s = this.sessionFor(p);
    if (!s) return;
    const sid = s.handle.sessionId;
    const turnId = (typeof p.turnId === 'string' ? p.turnId : (s.turn?.id ?? null)) as TurnId | null;
    const itemId = typeof p.itemId === 'string' ? p.itemId : null;
    if (IGNORED_NOTIFICATIONS.has(n.method)) return;
    switch (n.method) {
      case 'thread/name/updated': {
        const title = String(p.threadName ?? p.name ?? p.title ?? '').trim();
        if (title) this.emitEv(sid, turnId, { type: 'title', title });
        return;
      }
      case 'turn/started': {
        const id = String(asRecord(p.turn).id ?? '') as TurnId;
        if (!s.turn && id) this.beginTurn(s, id, s.compactRequested);
        s.compactRequested = false;
        return;
      }
      case 'item/agentMessage/delta':
        if (p.delta) this.emitEv(sid, turnId, { type: 'text_delta', messageId: itemId, text: String(p.delta) });
        return;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (p.delta) this.emitEv(sid, turnId, { type: 'thought_delta', messageId: itemId, text: String(p.delta) });
        return;
      case 'item/commandExecution/outputDelta':
        if (p.itemId)
          this.emitEv(sid, turnId, {
            type: 'tool_update',
            toolCallId: String(p.itemId),
            status: 'in_progress',
            outputDelta: String(p.delta ?? ''),
          });
        return;
      case 'item/started':
        return this.onItem(s, turnId, p.item, false);
      case 'item/completed':
        return this.onItem(s, turnId, p.item, true);
      case 'turn/plan/updated':
        this.emitEv(sid, turnId, { type: 'plan', entries: parsePlanEntries(p.plan, { stepFirst: true, camelInProgress: true }) });
        return;
      case 'thread/tokenUsage/updated':
        return this.onTokenUsage(s, turnId, p.tokenUsage);
      case 'turn/completed':
        return this.onTurnCompleted(s, asRecord(p.turn));
      case 'error': {
        const quota = isQuotaError(p.error ?? p);
        this.emitEv(sid, turnId, {
          type: 'error',
          kind: quota ? 'quota' : 'backend',
          message: String(asRecord(p.error).message ?? p.message ?? 'codex error'),
          retryable: p.willRetry === true || quota,
        });
        return;
      }
      default:
        this.emitEv(sid, turnId, { type: 'raw', native: { method: n.method, params: n.params } });
    }
  }

  private onItem(s: CodexSession, turnId: TurnId | null, item: unknown, completed: boolean): void {
    if (!isRecord(item)) return;
    const sid = s.handle.sessionId,
      id = String(item.id ?? ''),
      type = String(item.type ?? '');
    const status = String(item.status ?? (completed ? 'completed' : 'inProgress'));
    const tracked: TrackedItem = s.items.get(id) ?? { type, status };
    tracked.status = completed ? status : 'inProgress';
    if (typeof item.command === 'string') tracked.command = item.command;
    if (typeof item.cwd === 'string') tracked.cwd = item.cwd;
    if (Array.isArray(item.changes)) tracked.paths = item.changes.map((c) => String(asRecord(c).path ?? '')).filter(Boolean);
    s.items.set(id, tracked);
    if (type !== 'userMessage') s.empty = false;
    if (completed && s.frozen.has(id)) {
      s.frozen.delete(id);
      if (s.frozen.size === 0) {
        this.control.emit({ type: 'write_lock', sessionId: sid, frozen: false, reason: '中断后残留命令已结束' });
        this.sessionSettled();
      }
    }
    switch (type) {
      case 'agentMessage':
        if (completed && item.text) this.emitEv(sid, turnId, { type: 'message', messageId: id, text: String(item.text) });
        return;
      case 'commandExecution':
        if (!completed)
          this.emitEv(sid, turnId, {
            type: 'tool_call',
            toolCallId: id,
            name: 'shell',
            kind: 'execute',
            title: String(item.command ?? 'command'),
            input: { command: item.command, cwd: item.cwd },
            status: 'in_progress',
          });
        else
          this.emitEv(sid, turnId, {
            type: 'tool_update',
            toolCallId: id,
            status: mapStatus(status),
            ...(item.aggregatedOutput ? { output: String(item.aggregatedOutput) } : {}),
            ...(status === 'failed' ? { error: `exit ${item.exitCode ?? '?'}` } : {}),
          });
        return;
      case 'fileChange':
        if (!completed)
          this.emitEv(sid, turnId, {
            type: 'tool_call',
            toolCallId: id,
            name: 'apply_patch',
            kind: 'edit',
            title: `修改 ${tracked.paths?.join(', ') ?? ''}`.trim(),
            input: item.changes ?? null,
            status: 'in_progress',
          });
        else {
          for (const c of asArray(item.changes).map(asRecord))
            this.emitEv(sid, turnId, {
              type: 'diff',
              toolCallId: id,
              path: String(c.path ?? ''),
              unifiedDiff: typeof c.diff === 'string' ? c.diff : typeof c.unified_diff === 'string' ? c.unified_diff : null,
            });
          this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status: mapStatus(status) });
        }
        return;
      case 'mcpToolCall': {
        const name = `${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`;
        if (!completed)
          this.emitEv(sid, turnId, {
            type: 'tool_call',
            toolCallId: id,
            name,
            kind: 'mcp',
            title: name,
            input: item.arguments ?? null,
            status: 'in_progress',
          });
        else if (status === 'failed' || asRecord(item.result).isError === true || item.error != null)
          this.emitEv(sid, turnId, {
            type: 'tool_update',
            toolCallId: id,
            status: status === 'declined' ? 'denied' : 'failed',
            error: mcpErrorText(item.error, item.result),
          });
        else
          this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status: mapStatus(status), output: mcpResultText(item.result) });
        return;
      }
      case 'webSearch':
        if (!completed)
          this.emitEv(sid, turnId, {
            type: 'tool_call',
            toolCallId: id,
            name: 'web_search',
            kind: 'fetch',
            title: String(item.query ?? 'web search'),
            input: item,
            status: 'in_progress',
          });
        else this.emitEv(sid, turnId, { type: 'tool_update', toolCallId: id, status: 'completed' });
        return;
      case 'contextCompaction':
        if (!completed) {
          s.compacting = true;
          s.compactPre = s.lastUsed;
          this.emitEv(sid, turnId, { type: 'compacting' });
        } else {
          s.compacting = false;
          s.estimateNextUsage = true;
          this.emitEv(sid, turnId, { type: 'compacted', preTokens: s.compactPre ?? s.lastUsed, postTokens: null, native: true });
          s.compactPre = null;
        }
        return;
      case 'userMessage':
      case 'reasoning':
        return;
      default:
        if (completed) this.emitEv(sid, turnId, { type: 'raw', native: { item } });
    }
  }

  private onTokenUsage(s: CodexSession, turnId: TurnId | null, raw: unknown): void {
    if (!raw) return;
    const tu = asRecord(raw),
      total = asRecord(tu.total);
    s.lastTotal = {
      inputTokens: num(total.inputTokens),
      cachedInputTokens: num(total.cachedInputTokens),
      cacheWriteTokens: num(total.cacheWriteInputTokens),
      outputTokens: num(total.outputTokens),
      reasoningTokens: num(total.reasoningOutputTokens),
    };
    const used = num(asRecord(tu.last).totalTokens);
    const prov = s.compacting || s.estimateNextUsage ? 'estimated' : 'reported';
    if (!s.compacting) s.estimateNextUsage = false;
    if (used !== null) s.lastUsed = used;
    this.emitEv(s.handle.sessionId, turnId, {
      type: 'usage',
      modelId: s.turn?.modelId ?? s.configuredModelId,
      context: contextUsage(used, num(tu.modelContextWindow), prov, 'reported', this.deps.now()),
      turnTotals: null,
      sessionTotals: s.lastTotal,
    });
  }

  private onTurnCompleted(s: CodexSession, turn: JsonRecord): void {
    const sid = s.handle.sessionId,
      id = String(turn.id ?? s.turn?.id ?? '') as TurnId;
    const current = s.turn,
      status = String(turn.status ?? 'completed');
    const stop =
      status === 'interrupted' || current?.interrupted
        ? 'interrupted'
        : status === 'failed'
          ? isQuotaError(turn.error)
            ? 'quota_exhausted'
            : 'error'
          : 'end_turn';
    if (stop === 'quota_exhausted' || stop === 'error')
      this.emitEv(sid, id, {
        type: 'error',
        kind: stop === 'quota_exhausted' ? 'quota' : 'backend',
        message: String(asRecord(turn.error).message ?? `turn ${status}`),
        retryable: true,
      });
    const totals = diffTotals(current?.totalAtStart ?? null, s.lastTotal);
    const orphans: OrphanItem[] =
      stop === 'interrupted'
        ? [...s.items]
            .filter(([, it]) => it.type === 'commandExecution' && it.status === 'inProgress' && it.command && it.cwd)
            .map(([itemId, it]) => ({ id: itemId, command: it.command!, cwd: it.cwd! }))
        : [];
    if (stop === 'end_turn') s.empty = false;
    s.turn = null;
    s.approvals.clear();
    this.emitEv(sid, id, {
      type: 'turn_end',
      stopReason: stop,
      totals: current?.compact ? null : totals,
      durationMs: num(turn.durationMs),
    });
    if (orphans.length > 0) this.reapOrphans(s, orphans);
    for (const [k, v] of s.items) if (v.status !== 'inProgress') s.items.delete(k);
    this.sessionSettled();
  }

  reapOrphans(s: CodexSession, orphans: OrphanItem[]): { killed: number[]; unresolved: string[] } {
    const sid = s.handle.sessionId,
      rootPid = s.server.proc.pid,
      killed: number[] = [];
    let unresolved = orphans.map((o) => o.id);
    try {
      if (rootPid) {
        const insp = this.deps.inspector,
          rows = insp.list(),
          desc = descendantsOf(rootPid, rows);
        const m = matchOrphans(rootPid, rows, insp.cwdOf(desc.map((d) => d.pid)), orphans);
        for (const proc of m.matched.values()) killed.push(...killTree(insp, proc, rows, 'SIGTERM'));
        unresolved = m.unresolved.map((u) => u.item.id);
        if (killed.length > 0)
          setTimeout(() => {
            for (const pid of killed) if (insp.isAlive(pid)) insp.kill(pid, 'SIGKILL');
          }, 2000).unref?.();
      }
    } catch (err) {
      unresolved = orphans.map((o) => o.id);
      this.emitEv(sid, null, { type: 'raw', native: { swarm: 'orphan_scan_failed', error: (err as Error).message } });
    }
    if (unresolved.length > 0) {
      for (const id of unresolved) s.frozen.add(id);
      const cmds = orphans
        .filter((o) => unresolved.includes(o.id))
        .map((o) => o.command)
        .join(' | ');
      this.control.emit({
        type: 'write_lock',
        sessionId: sid,
        frozen: true,
        reason: `Codex 中断后仍有命令无法唯一匹配到进程，已冻结该成员工作树写锁：${cmds}`,
      });
      this.emitEv(sid, null, {
        type: 'error',
        kind: 'backend',
        message: `中断后残留命令无法唯一匹配（${unresolved.length} 个），写锁已冻结`,
        retryable: false,
      });
    }
    return { killed, unresolved };
  }
}
