import { z } from 'zod';

export type McpToolAuth = 'any' | 'lead' | 'leadFullAccess';

export interface McpToolSchemaSpec {
  readonly name: string;
  readonly description: string;
  readonly schema: z.ZodType;
  /** Optional runtime validation schema when domain logic intentionally tolerates/demotes or formats specific fields. */
  readonly runtimeSchema?: z.ZodType;
  readonly auth: McpToolAuth;
}

export const BACKEND_SCHEMA = z.enum(['claude-code', 'codex', 'antigravity']);
export const EFFORT_SCHEMA = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], {
  error: '无效的推理档位 effort（仅支持 none / low / medium / high / xhigh / max / ultra 或 null）',
});
export const EXP_CATEGORY_SCHEMA = z.enum(['convention', 'pitfall', 'playbook', 'preference']);
export const ROLE_CATEGORY_MEMBER_SCHEMA = z.enum(['impl', 'review', 'design', 'verify', 'debug']);
export const CONFOUNDER_SCHEMA = z.enum(['spec_change', 'env_infra', 'quota_limit', 'merge_conflict']);
export const CLAIM_KIND_SCHEMA = z.enum(['strengths', 'weaknesses', 'cautions', 'observations']);
export const PERMISSION_SCHEMA = z.enum(['read_only', 'ask', 'auto_edit', 'full_access']);
export const REVISE_PERMISSION_SCHEMA = z.enum(['read_only', 'ask', 'auto_edit']);
export const ACCESS_SCHEMA = z.enum(['read', 'write']);

export const posInt = () => z.number().int().min(1);
export const nonNegInt = () => z.number().int().min(0);
export const str = () => z.string();
export const strArr = () => z.array(z.string());
export const intArr = () => z.array(z.number().int());
