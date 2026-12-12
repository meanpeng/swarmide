import type { McpServerSpec, PermissionProfile, SessionGrants } from '@swarmide/shared';
import type { v2 } from '@swarmide/shared/codex';
import { codexPermissionProfileConfig } from './codex-sandbox';

type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

export const CODEX_EFFORTS: ReadonlySet<string> = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

export function codexPermission(p: PermissionProfile): { sandbox: v2.SandboxMode; approvalPolicy: v2.AskForApproval } {
  return p === 'read_only'
    ? { sandbox: 'read-only', approvalPolicy: 'never' }
    : p === 'ask'
      ? { sandbox: 'workspace-write', approvalPolicy: 'untrusted' }
      : p === 'auto_edit'
        ? { sandbox: 'workspace-write', approvalPolicy: 'on-request' }
        : { sandbox: 'danger-full-access', approvalPolicy: 'never' };
}

export interface CodexConfigInput {
  mcpServers: McpServerSpec[];
  trimUserExtensions: boolean;
  userMcpServers: string[];
  /** User-scope skills (`skills/list` scope `user`) a member session must not see; project and bundled skills stay. */
  userSkillPaths?: string[];
  keepMcpServers: string[];
  addDirs: string[];
  /** Express the sandbox as a permission profile that also denies credential reads (see codex-sandbox.ts). */
  profile?: 'workspace' | 'read-only' | null;
  /** Extra read-deny paths: the kernel's protected data and the private Codex home; plus granted network. */
  denyRead?: readonly string[];
  grants?: SessionGrants;
}

export function buildCodexThreadConfig(o: CodexConfigInput): Record<string, JsonValue> {
  const cfg: Record<string, JsonValue> = {};
  const injected = new Set(o.mcpServers.map((s) => s.name));
  if (o.trimUserExtensions) {
    cfg['features.apps'] = false;
    cfg['features.plugins'] = false;
    for (const k of o.userMcpServers) if (!injected.has(k) && !o.keepMcpServers.includes(k)) cfg[`mcp_servers.${k}.enabled`] = false;
    if (o.userSkillPaths?.length) cfg['skills.config'] = o.userSkillPaths.map((path) => ({ path, enabled: false }));
  }
  for (const s of o.mcpServers) {
    cfg[`mcp_servers.${s.name}.command`] = s.command;
    cfg[`mcp_servers.${s.name}.args`] = s.args;
    if (Object.keys(s.env).length > 0) cfg[`mcp_servers.${s.name}.env`] = s.env;
    cfg[`mcp_servers.${s.name}.startup_timeout_sec`] = 20;
    cfg[`mcp_servers.${s.name}.default_tools_approval_mode`] = 'approve';
  }
  if (o.profile)
    Object.assign(cfg, codexPermissionProfileConfig(o.profile, { writableDirs: o.addDirs, denyRead: o.denyRead, grants: o.grants }));
  else if (o.addDirs.length > 0) cfg['sandbox_workspace_write.writable_roots'] = o.addDirs;
  return cfg;
}
