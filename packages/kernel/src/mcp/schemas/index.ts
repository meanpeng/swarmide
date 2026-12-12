import type { z } from 'zod';
import { BOARD_TOOL_SPECS } from './board';
import { KNOWLEDGE_TOOL_SPECS } from './knowledge';
import { OPS_TOOL_SPECS } from './ops';
import { REVIEW_TOOL_SPECS } from './review';
import type { McpToolSpec } from './shared';
import { STAFFING_TOOL_SPECS } from './staffing';

export const MCP_TOOL_SPECS = [
  ...BOARD_TOOL_SPECS,
  ...REVIEW_TOOL_SPECS,
  ...STAFFING_TOOL_SPECS,
  ...KNOWLEDGE_TOOL_SPECS,
  ...OPS_TOOL_SPECS,
];

type AnyMcpToolSpec = (typeof MCP_TOOL_SPECS)[number];
export type McpToolName = AnyMcpToolSpec['name'];
type NamesOf<T extends readonly { name: string }[]> = T[number]['name'];
export type BoardToolName = NamesOf<typeof BOARD_TOOL_SPECS>;
export type ReviewToolName = NamesOf<typeof REVIEW_TOOL_SPECS>;
export type StaffingToolName = NamesOf<typeof STAFFING_TOOL_SPECS>;
export type KnowledgeToolName = NamesOf<typeof KNOWLEDGE_TOOL_SPECS>;
export type OpsToolName = NamesOf<typeof OPS_TOOL_SPECS>;
type RuntimeSchemaOf<T> = T extends McpToolSpec<string, z.ZodType, infer R> ? R : never;

/** What a tool's handler receives: the parsed output of its runtime schema (or of its advertised schema if it has none). */
export type McpArgs<N extends McpToolName> = z.output<RuntimeSchemaOf<Extract<AnyMcpToolSpec, { name: N }>>>;
