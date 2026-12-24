import type { BackendKind, EngineSessionId, EpochMs, SeatId, TaskId, TurnId } from './core';
import type { TurnStep } from './turn';
import type { ContextUsage, QuotaSnapshot, TokenTotals } from './metrics';
import type { PlanEntry } from './plan';

interface Base {
  sessionId: EngineSessionId;
  backend: BackendKind;
  turnId: TurnId | null;
  at: EpochMs;
}

export type ToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'mcp' | 'other';
export type ToolStatus = 'pending' | 'awaiting_approval' | 'in_progress' | 'completed' | 'failed' | 'denied' | 'cancelled';
export type StopReason = 'end_turn' | 'interrupted' | 'max_tokens' | 'refusal' | 'error' | 'quota_exhausted';
export type ErrorKind = 'quota' | 'auth' | 'crash' | 'protocol' | 'timeout' | 'backend';

export type NormEvent =
  | (Base & {
      type: 'session_ready';
      nativeId: string;
      modelId: string | null;
      tools: string[] | null;
      mcpServers: { name: string; status: string }[] | null;
    })
  | (Base & { type: 'turn_started' })
  | (Base & { type: 'text_delta'; messageId: string | null; text: string })
  | (Base & { type: 'thought_delta'; messageId: string | null; text: string })
  | (Base & { type: 'message'; messageId: string | null; text: string })
  | (Base & { type: 'tool_call'; toolCallId: string; name: string; kind: ToolKind; title: string; input: unknown; status: ToolStatus })
  | (Base & { type: 'tool_update'; toolCallId: string; status: ToolStatus; outputDelta?: string; output?: string; error?: string })
  | (Base & { type: 'diff'; toolCallId: string | null; path: string; unifiedDiff: string | null })
  | (Base & { type: 'plan'; entries: PlanEntry[]; clear?: boolean })
  | (Base & {
      type: 'approval_request';
      nativeRequestId: string;
      toolCallId: string | null;
      title: string;
      command: string | null;
      paths: string[];
      rawInput: unknown;
      options: ApprovalOption[];
    })
  | (Base & { type: 'usage'; context: ContextUsage; turnTotals: TokenTotals | null; sessionTotals?: TokenTotals; modelId?: string })
  | (Base & { type: 'quota'; snapshot: QuotaSnapshot })
  | (Base & { type: 'title'; title: string })
  | (Base & { type: 'compacting' })
  | (Base & { type: 'compact_failed'; message: string | null })
  | (Base & { type: 'compacted'; preTokens: number | null; postTokens: number | null; native: boolean })
  | (Base & { type: 'steer_accepted'; text: string })
  | (Base & { type: 'turn_end'; stopReason: StopReason; totals: TokenTotals | null; durationMs: number | null })
  | (Base & { type: 'error'; kind: ErrorKind; message: string; retryable: boolean })
  | (Base & { type: 'session_closed'; exitCode: number | null; signal: string | null })
  | (Base & { type: 'raw'; native: unknown });

export type NormEventType = NormEvent['type'];
export interface ApprovalOption {
  id: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
  label: string;
}

export type TurnItemKind = 'thought' | 'text' | 'tool';
const PROJECTED_NORM_TYPES = ['thought_delta', 'text_delta', 'message', 'tool_call', 'tool_update', 'plan'] as const;
const projectedNormTypes: ReadonlySet<NormEventType> = new Set(PROJECTED_NORM_TYPES);

export type EngineEvent = Exclude<NormEvent, { type: (typeof PROJECTED_NORM_TYPES)[number] }>;

export const isEngineEvent = (event: NormEvent): event is EngineEvent => !projectedNormTypes.has(event.type);

export type TurnItemPhase = 'started' | 'delta' | 'completed';

export interface TurnItemEvent {
  taskId: TaskId;
  seatId: SeatId;
  kernelTurnId: string;
  turnId: TurnId | null;
  itemId: string;
  itemKind: TurnItemKind;
  phase: TurnItemPhase;
  /** Monotonic per-item event revision (`started`=1, `delta`=2.., `completed`=N) for replay deduplication. */
  seq?: number;
  delta?: string;
  step?: TurnStep;
  at: EpochMs;
}
