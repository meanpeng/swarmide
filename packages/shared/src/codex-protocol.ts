/**
 * Slim Codex app-server JSON-RPC v2 protocol types used by @swarmide/kernel.
 * Replaces the 800-file auto-generated dump while preserving the `@swarmide/shared/codex` export surface.
 */
export namespace v2 {
  export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';

  export type AskForApproval =
    | 'untrusted'
    | 'on-request'
    | 'never'
    | {
        granular: {
          sandbox_approval: boolean;
          rules: boolean;
          skill_approval: boolean;
          request_permissions: boolean;
          mcp_elicitations: boolean;
        };
      };

  export type PermissionGrantScope = 'turn' | 'session';

  export interface AdditionalNetworkPermissions {
    enabled: boolean | null;
  }

  export interface AdditionalFileSystemPermissions {
    read?: string[] | null;
    write?: string[] | null;
  }

  export interface RequestPermissionProfile {
    network: AdditionalNetworkPermissions | null;
    fileSystem: AdditionalFileSystemPermissions | null;
  }

  export interface GrantedPermissionProfile {
    network?: AdditionalNetworkPermissions;
    fileSystem?: AdditionalFileSystemPermissions;
  }

  export interface PermissionsRequestApprovalResponse {
    permissions: GrantedPermissionProfile;
    scope: PermissionGrantScope;
    strictAutoReview?: boolean;
  }

  export type UserInput =
    | { type: 'text'; text: string; text_elements?: unknown[] }
    | { type: 'localImage'; path: string }
    | { type: 'image'; url: string }
    | { type: 'skill'; name: string; path: string }
    | { type: 'mention'; name: string; path: string };

  export interface Thread {
    id: string;
    [key: string]: unknown;
  }

  export interface ThreadStartParams {
    model?: string | null;
    modelProvider?: string | null;
    cwd?: string | null;
    approvalPolicy?: AskForApproval | null;
    sandbox?: SandboxMode | null;
    config?: Record<string, unknown> | null;
    baseInstructions?: string | null;
    developerInstructions?: string | null;
    ephemeral?: boolean | null;
    [key: string]: unknown;
  }

  export interface ThreadResumeParams extends ThreadStartParams {
    threadId: string;
    excludeTurns?: boolean;
  }

  export interface ThreadStartResponse {
    thread: Thread;
    model: string;
    modelProvider?: string;
    cwd: string;
    approvalPolicy: AskForApproval;
    sandbox: unknown;
    reasoningEffort?: string | null;
    [key: string]: unknown;
  }

  export interface ThreadResumeResponse extends ThreadStartResponse {
    turnsBackwardsCursor?: string | null;
  }

  export interface ThreadClosedNotification {
    threadId: string;
  }

  export interface ThreadCompactStartParams {
    threadId: string;
  }

  export interface ThreadUnsubscribeParams {
    threadId: string;
  }

  export interface ThreadUnsubscribeResponse {
    status: string;
  }

  export type LoginAccountResponse = { type: 'chatgpt'; loginId: string; authUrl: string } | { type: 'apiKey' };

  export interface AccountLoginCompletedNotification {
    loginId: string | null;
    success: boolean;
    error: string | null;
  }

  export interface TurnStartParams {
    threadId: string;
    input: UserInput[];
    model?: string | null;
    cwd?: string | null;
    approvalPolicy?: AskForApproval | null;
    [key: string]: unknown;
  }

  export interface TurnSteerParams {
    threadId: string;
    expectedTurnId: string;
    input: UserInput[];
    clientUserMessageId?: string | null;
  }

  export interface TurnInterruptParams {
    threadId: string;
    turnId: string;
  }
}
