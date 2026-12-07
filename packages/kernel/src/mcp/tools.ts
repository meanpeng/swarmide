import type { Assignment, Seat, SeatAccess, SeatRole } from '@swarmide/shared';
import type { z } from 'zod';
import { zodToMcpInputSchema } from './schema-normalize';
import { BOARD_TOOL_SPECS } from './schemas/board';
import { KNOWLEDGE_TOOL_SPECS } from './schemas/knowledge';
import { OPS_TOOL_SPECS } from './schemas/ops';
import { REVIEW_TOOL_SPECS } from './schemas/review';
import type { McpToolAuth, McpToolSchemaSpec } from './schemas/shared';
import { STAFFING_TOOL_SPECS } from './schemas/staffing';

export type { McpToolAuth };

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schema: z.ZodType;
  runtimeSchema: z.ZodType;
  auth: McpToolAuth;
  leadOnly: boolean;
}

export interface SeatToolProfile {
  role: SeatRole;
  access?: SeatAccess;
  canReview?: boolean;
  hasCheckedAssignment?: boolean;
}

const REVIEW_TOOLS = new Set(['review_verdict', 'run_review_check']);
const PROFILE_WRITE_TOOLS = new Set(['submit_field_records', 'revoke_field_records', 'propose_profile_update']);

const ALL_SPECS: readonly McpToolSchemaSpec[] = [
  ...BOARD_TOOL_SPECS,
  ...REVIEW_TOOL_SPECS,
  ...STAFFING_TOOL_SPECS,
  ...KNOWLEDGE_TOOL_SPECS,
  ...OPS_TOOL_SPECS,
];

function toDefinition(spec: McpToolSchemaSpec): McpToolDefinition {
  return {
    name: spec.name,
    description: spec.description,
    inputSchema: zodToMcpInputSchema(spec.schema),
    schema: spec.schema,
    runtimeSchema: spec.runtimeSchema ?? spec.schema,
    auth: spec.auth,
    leadOnly: spec.auth !== 'any',
  };
}

const BUILT_DEFS: readonly McpToolDefinition[] = ALL_SPECS.map(toDefinition);
const WORKER_TOOLS: readonly McpToolDefinition[] = BUILT_DEFS.filter((t) => !t.leadOnly);
const LEAD_ONLY_TOOLS: readonly McpToolDefinition[] = BUILT_DEFS.filter((t) => t.leadOnly);

export const ALL_MCP_TOOLS: readonly McpToolDefinition[] = [...WORKER_TOOLS, ...LEAD_ONLY_TOOLS];
const BY_NAME = new Map<string, McpToolDefinition>(ALL_MCP_TOOLS.map((t) => [t.name, t]));

export function getToolDefinition(name: string): McpToolDefinition | undefined {
  return BY_NAME.get(name);
}

export function resolveSeatToolProfile(
  seat: Pick<Seat, 'id' | 'role' | 'access' | 'checks'>,
  assignments: readonly Pick<Assignment, 'seatId' | 'state' | 'checkerSeatIds'>[],
): SeatToolProfile {
  if (seat.role === 'lead') return { role: 'lead' };
  const active = assignments.filter((a) => a.state !== 'cancelled' && a.state !== 'accepted');
  if (seat.access === 'read') {
    const hasCheckedAssignment = active.some((a) => a.seatId === seat.id && a.checkerSeatIds.length > 0);
    return { role: 'member', access: 'read', canReview: true, hasCheckedAssignment };
  }
  const hasReviewAssignment = active.some((a) => a.checkerSeatIds.includes(seat.id));
  return { role: 'member', access: 'write', canReview: seat.checks.length > 0 || hasReviewAssignment };
}

export function toolsForSeat(profile: SeatToolProfile): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
  let list: readonly McpToolDefinition[];
  if (profile.role === 'lead') {
    list = ALL_MCP_TOOLS.filter(({ name }) => !PROFILE_WRITE_TOOLS.has(name));
  } else if (profile.access === 'read') {
    list = WORKER_TOOLS.filter((t) => t.name !== 'prepare_delivery_check' && (profile.hasCheckedAssignment || t.name !== 'submit_for_review'));
  } else if (profile.access === 'write' && profile.canReview === false) {
    list = WORKER_TOOLS.filter((t) => !REVIEW_TOOLS.has(t.name));
  } else {
    list = WORKER_TOOLS;
  }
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
