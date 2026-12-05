import type { AbsPath, BackendKind, EngineSessionId, Effort, PermissionProfile, TurnId } from './core';
import type { NormEvent } from './norm-event';
import type { QuotaSnapshot } from './metrics';

export interface EngineCapabilities {
  backend: BackendKind; cliVersion: string; protocolVersion: string | null; streaming: boolean;
  steer: 'native' | 'queued_next_turn' | 'none'; interrupt: boolean; interruptKillsTools: boolean;
  compact: 'native' | 'summary_relay'; resume: boolean; hostApprovals: boolean; mcpInjection: boolean;
  contextUsage: 'reported' | 'estimated' | 'unknown'; contextWindow: 'reported' | 'table' | 'unknown';
  quota: 'push' | 'poll' | 'none'; liveModelSwitch: boolean;
  readOnlyEnforcement: 'cli' | 'host_only' | 'none'; sandbox?: 'cli' | 'none';
}

export interface McpServerSpec { name: string; command: string; args: string[]; env: Record<string, string>; }

export interface SessionOpenOptions {
  sessionId: EngineSessionId; cwd: AbsPath; modelId: string; effort: Effort | null;
  permission: PermissionProfile; systemAppend: string | null; mcpServers: McpServerSpec[];
  trimUserExtensions: boolean; resumeNativeId: string | null; addDirs: AbsPath[]; sandbox?: boolean;
  unattended?: boolean;
}

export interface UserTurnInput { text: string; images?: AbsPath[]; }
export type ApprovalDecision = { decision: 'allow'; scope: 'once' | 'session'; updatedInput?: unknown } | { decision: 'deny'; message: string };
export interface SessionHandle { sessionId: EngineSessionId; backend: BackendKind; nativeId: string; pid: number | null; }

export interface EngineAdapter {
  readonly backend: BackendKind;
  probe(): Promise<EngineCapabilities>;
  open(opts: SessionOpenOptions): Promise<SessionHandle>;
  send(handle: SessionHandle, input: UserTurnInput): Promise<TurnId>;
  steer(handle: SessionHandle, input: UserTurnInput): Promise<void>;
  interrupt(handle: SessionHandle): Promise<void>;
  respondApproval(handle: SessionHandle, nativeRequestId: string, decision: ApprovalDecision): Promise<void>;
  compact(handle: SessionHandle): Promise<void>;
  setModel(handle: SessionHandle, modelId: string, effort: Effort | null): Promise<void>;
  close(handle: SessionHandle): Promise<void>;
  readQuota(): Promise<QuotaSnapshot[]>;
  onEvent(listener: (event: NormEvent) => void): () => void;
}
