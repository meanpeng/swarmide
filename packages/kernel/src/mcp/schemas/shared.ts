import type { AssignmentId, BoardSeq, ExperienceId, TaskId } from '@swarmide/shared';
import { z } from 'zod';

export type McpToolAuth = 'any' | 'lead';

/**
 * One MCP tool. `schema` is advertised to models (JSON Schema) and drives null-stripping; `runtimeSchema`, when a tool
 * needs one, validates instead and carries the tolerance for model sloppiness (coercion, demotion, clamping) so the
 * handler gets clean values. The handler's `args` is `z.output` of the runtime schema (see `McpArgs`).
 */
export interface McpToolSpec<N extends string = string, S extends z.ZodType = z.ZodType, R extends z.ZodType = S> {
  readonly name: N;
  readonly description: string;
  readonly schema: S;
  readonly runtimeSchema?: R;
  readonly auth: McpToolAuth;
}

/** Keeps the tool's literal name and both schema types so `McpArgs<name>` can be derived. */
export const defineMcpTool = <const N extends string, S extends z.ZodType, R extends z.ZodType = S>(
  spec: McpToolSpec<N, S, R>,
): McpToolSpec<N, S, R> => spec;

export const BACKEND_SCHEMA = z.enum(['claude-code', 'codex', 'antigravity']);
export const EFFORT_SCHEMA = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], {
  error: '无效的推理档位 effort（仅支持 none / low / medium / high / xhigh / max / ultra 或 null）',
});
export const EXP_CATEGORY_SCHEMA = z.enum(['convention', 'pitfall', 'playbook', 'preference']);
export const ACCESS_SCHEMA = z.enum(['read', 'write']);
export const MEMBER_ROLE_CATEGORY_SCHEMA = z.enum(['impl', 'review', 'design', 'verify', 'debug']);

export const posInt = () => z.number().int().min(1);
export const nonNegInt = () => z.number().int().min(0);
export const str = () => z.string();
export const strArr = () => z.array(z.string());

/** Re-types a string schema's output as a branded id; no runtime or JSON Schema change. */
export const asId = <T extends string>(schema: z.ZodType<string, string>) => schema as unknown as z.ZodType<T, string>;
/** A branded id with surrounding whitespace trimmed; its JSON Schema stays `{ "type": "string" }`. */
const brandedId = <T extends string>() => asId<T>(z.string().trim());
export const assignmentIdStr = () => asId<AssignmentId>(str());
export const trimmedAssignmentIdStr = () => brandedId<AssignmentId>();
export const experienceIdStr = () => asId<ExperienceId>(str());
export const trimmedExperienceIdStr = () => brandedId<ExperienceId>();
export const taskIdStr = () => brandedId<TaskId>();
/** Board sequence numbers; JSON Schema stays `{ "type": "integer" }` (plus `minimum` for `posSeq`). */
export const seqArr = () => z.array(z.number().int() as unknown as z.ZodType<BoardSeq, number>);
export const posSeq = () => posInt() as unknown as z.ZodType<BoardSeq, number>;
