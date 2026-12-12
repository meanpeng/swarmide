import type { ApprovalKind } from '@swarmide/shared';

/**
 * Shape every adapter puts into `NormEvent.approval_request.rawInput`, so the kernel policy engine can classify
 * requests uniformly while the UI still gets the native input for display.
 */
export interface ApprovalRaw {
  /** Native tool / method name (`Bash`, `mcp__swarm__board_post`, `item/commandExecution/requestApproval`, `write_file`). */
  tool: string;
  kind: ApprovalKind;
  /** True for the host-injected swarm MCP server's tools (always auto-approved by policy). */
  swarmTool: boolean;
  /** True when the backend explicitly classified this tool call as read-only (e.g. ACP `kind: 'read' | 'search'`). */
  readOnly?: boolean;
  input: unknown;
  /** Claude: the model retried a command OUTSIDE the OS sandbox (`dangerouslyDisableSandbox`). Never auto-approved. */
  sandboxEscape?: boolean;
  /**
   * The command will run inside the session's OS sandbox if approved (Claude: sandboxed session, Bash, no
   * `dangerouslyDisableSandbox`). The CLI still asks for some shapes, e.g. `cd dir && <write>`; the sandbox bounds them.
   */
  confined?: boolean;
  /** Claude: the OS sandbox asks to open a network connection to this host (`SandboxNetworkAccess`). Hard gate. */
  networkHost?: string;
  /**
   * Set when the adapter itself already answered the backend (agy D2: read-only host denial, swarm tool approval).
   * The kernel only records it for the audit trail and must NOT answer again.
   */
  autoDecision?: { decision: 'allow' | 'deny' | 'cancelled'; reason: string };
}

/** The adapter answered the request, but the engine could not honor the requested decision. */
export class ApprovalDeliveryError extends Error {
  constructor(
    readonly state: 'denied' | 'expired',
    message: string,
  ) {
    super(message);
  }
}

export function isApprovalRaw(v: unknown): v is ApprovalRaw {
  return !!v && typeof v === 'object' && typeof (v as ApprovalRaw).tool === 'string' && typeof (v as ApprovalRaw).kind === 'string';
}

export function pathsFromInput(input: unknown): string[] {
  if (!input || typeof input !== 'object') return [];
  const o = input as Record<string, unknown>;
  const out: string[] = [];
  for (const k of ['file_path', 'notebook_path', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'filePath', 'blocked_path']) {
    const v = o[k];
    if (typeof v === 'string' && v) out.push(v);
  }
  return [...new Set(out)];
}
