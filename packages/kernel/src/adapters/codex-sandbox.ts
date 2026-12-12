import type { PermissionProfile, SessionGrants } from '@swarmide/shared';
import type { ApprovalRaw } from './approval-raw';
import { sandboxDenyRead } from '../util/deny-read';
import { asRecord, strOrNull, type JsonRecord } from '../util/json';

/** Names of the permission profiles SwarmIDE defines per thread for sandboxed Codex seats. */
export const CODEX_WORKSPACE_PROFILE = 'swarmide_workspace';
export const CODEX_READ_ONLY_PROFILE = 'swarmide_read_only';

/**
 * Codex's plain `workspace-write` and `read-only` sandboxes confine writes and network but not reads, so a seat
 * could read `~/.ssh`, the private Codex home's copied `auth.json`, or the kernel database. The same sandboxes
 * expressed as permission profiles extending the built-in `:workspace` / `:read-only` can deny those paths.
 * Codex rejects `sandbox` together with `default_permissions`, so callers must omit the thread's `sandbox` field
 * when they send this config.
 */
export function codexPermissionProfileConfig(
  mode: 'workspace' | 'read-only',
  opts: { writableDirs?: readonly string[]; denyRead?: readonly string[]; grants?: SessionGrants } = {},
): Record<string, string | boolean | Record<string, string>> {
  const name = mode === 'workspace' ? CODEX_WORKSPACE_PROFILE : CODEX_READ_ONLY_PROFILE;
  const filesystem: Record<string, string> = {};
  for (const p of sandboxDenyRead(opts.denyRead)) filesystem[p] = 'deny';
  if (mode === 'workspace') for (const d of opts.writableDirs ?? []) filesystem[d] = 'write';
  const g = mode === 'workspace' ? opts.grants : undefined;
  return {
    default_permissions: name,
    [`permissions.${name}.extends`]: mode === 'workspace' ? ':workspace' : ':read-only',
    [`permissions.${name}.filesystem`]: filesystem,
    ...(g && (g.hosts.length || g.localServer) ? codexNetworkGrants(name, g) : {}),
  };
}

/**
 * Granted network for a workspace profile. `network.enabled` alone opens ALL network (probe 2026-12-10, codex-cli
 * 0.175.0): host filtering happens only in Codex's managed proxy, so the proxy feature always ships with it, and the
 * hosts go in the `domains` table (`allowed_domains` is ignored by the proxy).
 */
function codexNetworkGrants(name: string, g: SessionGrants): Record<string, string | boolean | Record<string, string>> {
  return {
    'features.network_proxy': true,
    [`permissions.${name}.network.enabled`]: true,
    [`permissions.${name}.network.allow_local_binding`]: g.localServer,
    [`permissions.${name}.network.domains`]: Object.fromEntries(g.hosts.map((h) => [h, 'allow'])),
  };
}

/**
 * Native classification of a Codex approval. Under `auto_edit` (workspace-write + on-request) commands run in the
 * sandbox without asking, so a command approval is a request to run outside it (an escape); a managed-network prompt
 * names the host it wants. A `humanCommand` checkpoint demands a human and is never satisfiable for a member.
 */
export function codexApprovalRaw(method: string, kind: ApprovalRaw['kind'], p: JsonRecord, permission: PermissionProfile): ApprovalRaw {
  const raw: ApprovalRaw = { tool: method, kind, swarmTool: false, input: p };
  const host = strOrNull(asRecord(p.networkApprovalContext).host);
  if (host !== null) raw.networkHost = host;
  else if (method === 'item/commandExecution/requestApproval' && permission === 'auto_edit' && p.kind !== 'writeStdin')
    raw.sandboxEscape = true;
  return raw;
}
