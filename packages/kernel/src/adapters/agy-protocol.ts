import type {
  ApprovalDecision,
  ApprovalOption,
  Effort,
  PermissionProfile,
  QuotaSnapshot,
  QuotaWindow,
  ToolKind,
  ToolStatus,
} from '@swarmide/shared';
import { num, quotaStatus } from '../metrics/context';
import { asArray, asRecord } from '../util/json';
import { clamp01, parseIsoMs, toolKindFromName } from './types';

const TIERS = ['low', 'medium', 'high', 'xhigh'] as const;

export function composeAgyModelId(modelId: string, effort: Effort | null): string {
  if (!effort || effort === 'none' || !(TIERS as readonly string[]).includes(effort) || TIERS.some((t) => modelId.endsWith(`-${t}`)))
    return modelId;
  return `${modelId}-${effort}`;
}

export function splitAgyModelId(full: string): { model: string; tier: string | null } {
  for (const t of TIERS) if (full.endsWith(`-${t}`)) return { model: full.slice(0, -(t.length + 1)), tier: t };
  return { model: full, tier: null };
}

export function isAgySwarmTool(name: string, input: unknown): boolean {
  if (name.startsWith('mcp_swarm_') || name.startsWith('swarm/') || name.startsWith('mcp(swarm/')) return true;
  if (name !== 'call_mcp_tool' || !input || typeof input !== 'object') return false;
  const rec = input as Record<string, unknown>;
  if (rec.ServerName !== undefined && rec.serverName !== undefined && rec.ServerName !== rec.serverName) return false;
  return rec.ServerName === 'swarm' || rec.serverName === 'swarm';
}

export const agyMode = (p: PermissionProfile): string => (p === 'auto_edit' ? 'accept-edits' : p === 'full_access' ? 'auto' : 'default');

export const READ_LIKE: ReadonlySet<ToolKind> = new Set(['read', 'search', 'think']);

export const acpKind = (kind: unknown, name: string): ToolKind =>
  name.startsWith('mcp_') || name === 'call_mcp_tool' || name.startsWith('mcp(')
    ? 'mcp'
    : ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch'].includes(String(kind ?? ''))
      ? (kind as ToolKind)
      : toolKindFromName(name);

export const acpStatus = (s: unknown): ToolStatus =>
  s === 'pending' || s === 'in_progress' || s === 'completed' || s === 'failed' ? s : 'in_progress';

export function pickOption(options: ApprovalOption[], d: ApprovalDecision): { optionId: string | null; refusedAllow: boolean } {
  const find = (...kinds: ApprovalOption['kind'][]) => kinds.map((k) => options.find((x) => x.kind === k)).find(Boolean)?.id ?? null;
  const reject = () => find('reject_once', 'reject_always');
  if (d.decision !== 'allow') return { optionId: reject(), refusedAllow: false };
  const id = find('allow_once');
  return id ? { optionId: id, refusedAllow: false } : { optionId: reject(), refusedAllow: true };
}

export function parseAgyUsage(stdout: string, now: number, plan: string | null): QuotaSnapshot[] {
  const start = stdout.indexOf('{');
  if (start < 0) return [];
  let doc: unknown;
  try {
    doc = JSON.parse(stdout.slice(start));
  } catch {
    return [];
  }
  const root = asRecord(doc);
  const groups = asRecord(asRecord(root.command).data).groups ?? asRecord(root.data).groups;
  const minutes: Record<string, number> = { '5h': 300, weekly: 10080 };
  return asArray(groups)
    .map(asRecord)
    .map((g) => ({
      backend: 'antigravity' as const,
      group: String(g.name ?? ''),
      plan,
      provenance: 'reported' as const,
      fetchedAt: now,
      windows: asArray(g.buckets)
        .map(asRecord)
        .map((b): QuotaWindow => {
          const rem = num(b.remaining_fraction),
            used = rem === null ? null : clamp01(1 - rem);
          return {
            name: String(b.id ?? b.name),
            windowMinutes: minutes[String(b.window)] ?? null,
            usedFraction: used,
            resetsAt: parseIsoMs(b.reset_time),
            status: quotaStatus(used),
          };
        }),
    }));
}
