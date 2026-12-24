import type {
  Effort,
  EngineSessionId,
  QuotaSnapshot,
  SessionHandle,
  SessionOpenOptions,
  TokenTotals,
  ToolStatus,
  TurnId,
} from '@swarmide/shared';
import type { v2 } from '@swarmide/shared/codex';
import { num, quotaStatus } from '../metrics/context';
import { asRecord } from '../util/json';
import type { JsonRpcPeer, RpcId } from '../util/jsonrpc';
import type { LineTransport } from '../util/transport';

export interface CodexServer {
  key: string;
  /** Account home the process runs in, fixed for its lifetime. */
  home: string;
  authStamp: string;
  proc: LineTransport;
  peer: JsonRpcPeer;
  ready: Promise<void>;
  userMcpServers: string[] | null;
  sessions: Set<EngineSessionId>;
  unsubscribing: Map<string, Promise<void>>;
}
export interface TrackedItem {
  type: string;
  command?: string;
  cwd?: string;
  paths?: string[];
  status: string;
}
interface CodexTurn {
  id: TurnId;
  modelId: string;
  startedAt: number;
  interrupted: boolean;
  compact: boolean;
  totalAtStart: TokenTotals | null;
}
export interface CodexSession {
  handle: SessionHandle;
  opts: SessionOpenOptions;
  server: CodexServer;
  resumeParams: v2.ThreadResumeParams;
  threadId: string;
  modelId: string;
  configuredModelId: string;
  effort: Effort | null;
  turn: CodexTurn | null;
  compactRequested: boolean;
  items: Map<string, TrackedItem>;
  approvals: Map<string, { rpcId: RpcId; method: string; requestedPermissions?: v2.RequestPermissionProfile }>;
  lastUsed: number | null;
  lastTotal: TokenTotals | null;
  estimateNextUsage: boolean;
  compacting: boolean;
  compactPre: number | null;
  frozen: Set<string>;
  /** Nothing was answered in this thread yet, so a new one can take its place if it was never stored. */
  empty: boolean;
  closing: boolean;
}

export const IGNORED_NOTIFICATIONS = new Set([
  'thread/started',
  'thread/status/changed',
  'thread/settings/updated',
  'thread/readState/changed',
  'thread/goal/cleared',
  'thread/goal/updated',
  'mcpServer/startupStatus/updated',
  'serverRequest/resolved',
  'turn/diff/updated',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'item/reasoning/summaryPartAdded',
  'item/mcpToolCall/progress',
  'rawResponseItem/completed',
  'thread/compacted',
]);

export function mcpResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result && typeof result === 'object' && 'content' in result && Array.isArray(result.content)) {
    const texts = result.content.flatMap((block: unknown) =>
      block && typeof block === 'object' && 'type' in block && block.type === 'text' && 'text' in block && typeof block.text === 'string'
        ? [block.text]
        : [],
    );
    if (texts.length) return texts.join('\n');
  }
  return JSON.stringify(result ?? null);
}

export function mcpErrorText(error: unknown, result: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message.trim())
    return error.message;
  const text = mcpResultText(error ?? result).trim();
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && 'error' in parsed && typeof parsed.error === 'string' && parsed.error.trim())
      return parsed.error;
  } catch {
    /* Plain text is also a valid MCP error. */
  }
  return text && text !== 'null' ? text : 'MCP tool call failed';
}

export const mapStatus = (s: string): ToolStatus =>
  s === 'failed' ? 'failed' : s === 'declined' ? 'denied' : s === 'inProgress' ? 'in_progress' : 'completed';
export const isQuotaError = (err: unknown): boolean => {
  if (!err) return false;
  const e = asRecord(err);
  return (
    /usageLimit|rateLimit|quota/i.test(JSON.stringify(e.codexErrorInfo ?? e.code ?? '')) ||
    /usage limit|rate limit|quota/i.test(String(e.message ?? ''))
  );
};

export function diffTotals(start: TokenTotals | null, end: TokenTotals | null): TokenTotals | null {
  if (!end) return null;
  const d = (a: number | null, b: number | null) => (b === null ? null : a === null ? b : Math.max(0, b - a));
  return {
    inputTokens: d(start?.inputTokens ?? null, end.inputTokens),
    cachedInputTokens: d(start?.cachedInputTokens ?? null, end.cachedInputTokens),
    cacheWriteTokens: d(start?.cacheWriteTokens ?? null, end.cacheWriteTokens),
    outputTokens: d(start?.outputTokens ?? null, end.outputTokens),
    reasoningTokens: d(start?.reasoningTokens ?? null, end.reasoningTokens),
  };
}

export function codexQuota(raw: unknown, now: number): QuotaSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const rl = asRecord(raw);
  const windows = (['primary', 'secondary'] as const).flatMap((name) => {
    const w = rl[name] ? asRecord(rl[name]) : null;
    if (!w) return [];
    const used = num(w.usedPercent),
      frac = used !== null ? used / 100 : null,
      resets = num(w.resetsAt);
    const exhausted = rl.rateLimitReachedType && String(rl.rateLimitReachedType).toLowerCase().includes(name);
    return [
      {
        name,
        windowMinutes: num(w.windowDurationMins),
        usedFraction: frac,
        resetsAt: resets !== null ? resets * 1000 : null,
        status: exhausted ? ('exhausted' as const) : quotaStatus(frac),
      },
    ];
  });
  return {
    backend: 'codex',
    group: null,
    plan: typeof rl.planType === 'string' ? rl.planType : null,
    windows,
    provenance: 'reported',
    fetchedAt: now,
  };
}
