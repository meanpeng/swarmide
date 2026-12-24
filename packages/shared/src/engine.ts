import type { SessionGrants } from './assignment';
import type { AbsPath, BackendKind, EngineSessionId, Effort, PermissionProfile } from './core';

export interface EngineCapabilities {
  backend: BackendKind;
  cliVersion: string;
  protocolVersion: string | null;
  streaming: boolean;
  steer: 'native' | 'queued_next_turn' | 'none';
  interrupt: boolean;
  interruptKillsTools: boolean;
  compact: 'native' | 'summary_relay';
  resume: boolean;
  hostApprovals: boolean;
  mcpInjection: boolean;
  contextUsage: 'reported' | 'estimated' | 'unknown';
  contextWindow: 'reported' | 'table' | 'unknown';
  quota: 'push' | 'poll' | 'none';
  liveModelSwitch: boolean;
  readOnlyEnforcement: 'cli' | 'host_only' | 'none';
  sandbox?: 'cli' | 'none';
  /** Whether the engine reports commands that keep running after a turn ends. */
  backgroundTasks: 'reported' | 'unknown';
}

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface SessionOpenOptions {
  sessionId: EngineSessionId;
  cwd: AbsPath;
  modelId: string;
  effort: Effort | null;
  permission: PermissionProfile;
  systemAppend: string | null;
  mcpServers: McpServerSpec[];
  trimUserExtensions: boolean;
  resumeNativeId: string | null;
  addDirs: AbsPath[];
  sandbox?: boolean;
  unattended?: boolean;
  /** Sandbox capabilities granted for the seat's open assignments; absent when none. */
  grants?: SessionGrants;
}

export interface UserTurnInput {
  text: string;
  images?: AbsPath[];
}
export const DEFAULT_APPROVAL_DENIAL = '用户拒绝了此操作';
export type ApprovalDecision =
  | { decision: 'allow'; scope: 'once' | 'session'; updatedInput?: unknown }
  | { decision: 'deny'; message: string };
export interface SessionHandle {
  sessionId: EngineSessionId;
  backend: BackendKind;
  nativeId: string;
  pid: number | null;
}
