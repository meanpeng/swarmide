import type { Assignment, Seat, SeatAccess, SeatRole } from '@swarmide/shared';
import type { z } from 'zod';
import { effectiveSeatPermission } from '../orchestrator/context-helpers';
import { zodToMcpInputSchema } from './schema-normalize';
import { MCP_TOOL_SPECS, type McpArgs, type McpToolName } from './schemas';
import type { McpToolAuth, McpToolSpec } from './schemas/shared';

export type { McpToolAuth };

export interface McpToolDefinition<N extends McpToolName = McpToolName> {
  name: N;
  description: string;
  inputSchema: Record<string, unknown>;
  schema: z.ZodType;
  runtimeSchema: z.ZodType<McpArgs<N>>;
  auth: McpToolAuth;
  leadOnly: boolean;
}

export interface SeatToolProfile {
  role: SeatRole;
  access?: SeatAccess;
  canReview?: boolean;
  hasCheckedAssignment?: boolean;
  /** The seat's CLI cannot list directories itself (read-only Antigravity denies every command). */
  listFiles?: boolean;
}

const REVIEW_TOOLS = new Set(['review_verdict', 'read_review_candidate']);
/** Only writable members run commands, so only they may request one. */
const WRITE_MEMBER_TOOLS = new Set(['request_command']);
/** Only for seats whose CLI has no way to list a directory; Claude (Glob) and Codex (sandboxed shell) already can. */
const FILE_LISTING_TOOLS = new Set(['list_files']);

export function needsKernelFileListing(seat: Pick<Seat, 'role' | 'permission' | 'access' | 'model'>): boolean {
  return seat.model.backend === 'antigravity' && effectiveSeatPermission(seat) === 'read_only';
}

function toDefinition<N extends McpToolName>(spec: McpToolSpec<N>): McpToolDefinition<N> {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: zodToMcpInputSchema(spec.schema),
    schema: spec.schema,
    // McpArgs is derived from the same spec and prefers the same runtime override.
    runtimeSchema: (spec.runtimeSchema ?? spec.schema) as z.ZodType<McpArgs<N>>,
    auth: spec.auth,
    leadOnly: spec.auth !== 'any',
  };
}

const BUILT_DEFS: readonly McpToolDefinition[] = MCP_TOOL_SPECS.map(toDefinition);
const WORKER_TOOLS: readonly McpToolDefinition[] = BUILT_DEFS.filter((t) => !t.leadOnly);
const LEAD_ONLY_TOOLS: readonly McpToolDefinition[] = BUILT_DEFS.filter((t) => t.leadOnly);

export const ALL_MCP_TOOLS: readonly McpToolDefinition[] = [...WORKER_TOOLS, ...LEAD_ONLY_TOOLS];
const BY_NAME = new Map<string, McpToolDefinition>(ALL_MCP_TOOLS.map((t) => [t.name, t]));

export function getToolDefinition(name: string): McpToolDefinition | undefined {
  return BY_NAME.get(name);
}

export function resolveSeatToolProfile(
  seat: Pick<Seat, 'id' | 'role' | 'access' | 'checks' | 'permission' | 'model'>,
  assignments: readonly Pick<Assignment, 'seatId' | 'state' | 'checkerSeatIds'>[],
): SeatToolProfile {
  const listing = needsKernelFileListing(seat) ? { listFiles: true } : {};
  if (seat.role === 'lead') return { role: 'lead', ...listing };
  const active = assignments.filter((a) => a.state !== 'cancelled' && a.state !== 'accepted');
  if (seat.access === 'read') {
    const hasCheckedAssignment = active.some((a) => a.seatId === seat.id && a.checkerSeatIds.length > 0);
    return { role: 'member', access: 'read', canReview: true, hasCheckedAssignment, ...listing };
  }
  const hasReviewAssignment = active.some((a) => a.checkerSeatIds.includes(seat.id));
  return { role: 'member', access: 'write', canReview: seat.checks.length > 0 || hasReviewAssignment, ...listing };
}

export function toolsForSeat(profile: SeatToolProfile): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  let list: readonly McpToolDefinition[];
  if (profile.role === 'lead') {
    list = ALL_MCP_TOOLS.filter((t) => !WRITE_MEMBER_TOOLS.has(t.name));
  } else if (profile.access === 'read') {
    list = WORKER_TOOLS.filter((t) => !WRITE_MEMBER_TOOLS.has(t.name) && (profile.hasCheckedAssignment || t.name !== 'submit_for_review'));
  } else if (profile.access === 'write' && profile.canReview === false) {
    list = WORKER_TOOLS.filter((t) => !REVIEW_TOOLS.has(t.name));
  } else {
    list = WORKER_TOOLS;
  }
  if (!profile.listFiles) list = list.filter((t) => !FILE_LISTING_TOOLS.has(t.name));
  return list.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export function toolsForRole(role: SeatRole): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  return toolsForSeat({ role });
}

export function isToolAllowedForRole(name: string, role: SeatRole): boolean {
  const def = BY_NAME.get(name);
  return Boolean(def && (!def.leadOnly || role === 'lead'));
}

export const isKnownTool = (name: string): boolean => BY_NAME.has(name);
