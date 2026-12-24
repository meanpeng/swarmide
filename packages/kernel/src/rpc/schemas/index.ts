import type { CommandName, CommandParams } from '@swarmide/shared';
import type { z } from 'zod';
import { KernelError } from '../../errors';
import { formatZodValidationError } from '../../mcp/schema-normalize';
import { BOARD_RPC_SCHEMAS } from './board';
import { CODEX_ACCOUNTS_RPC_SCHEMAS } from './codex-accounts';
import { GATE_RPC_SCHEMAS } from './gate';
import { KNOWLEDGE_RPC_SCHEMAS } from './knowledge';
import { PROJECT_ENV_RPC_SCHEMAS } from './project-env';
import { REVIEW_RPC_SCHEMAS } from './review';
import { SESSION_RPC_SCHEMAS } from './session';
import type { ExactRpcSchemaMap } from './shared';
import { TASK_RPC_SCHEMAS } from './task';
import { TEAM_RPC_SCHEMAS } from './team';
import { WORKSPACE_RPC_SCHEMAS } from './workspace';

const RAW_RPC_SCHEMAS = {
  ...TASK_RPC_SCHEMAS,
  ...BOARD_RPC_SCHEMAS,
  ...TEAM_RPC_SCHEMAS,
  ...SESSION_RPC_SCHEMAS,
  ...REVIEW_RPC_SCHEMAS,
  ...GATE_RPC_SCHEMAS,
  ...KNOWLEDGE_RPC_SCHEMAS,
  ...WORKSPACE_RPC_SCHEMAS,
  ...PROJECT_ENV_RPC_SCHEMAS,
  ...CODEX_ACCOUNTS_RPC_SCHEMAS,
} as const;

export const RPC_COMMAND_SCHEMAS: ExactRpcSchemaMap<typeof RAW_RPC_SCHEMAS> = RAW_RPC_SCHEMAS;

/**
 * Synchronous validation lets snapshot handlers sample `asOfEventSeq` with the read.
 */
export function parseRpcParams<M extends CommandName>(method: M, rawParams: unknown): CommandParams<M> {
  const schema = RPC_COMMAND_SCHEMAS[method] as z.ZodType | undefined;
  if (!schema) throw new KernelError('bad_request', `unknown RPC method: ${String(method)}`);
  const res = schema.safeParse(rawParams);
  if (!res.success) {
    throw new KernelError('bad_request', formatZodValidationError(res.error, String(method)));
  }
  return res.data as CommandParams<M>;
}
