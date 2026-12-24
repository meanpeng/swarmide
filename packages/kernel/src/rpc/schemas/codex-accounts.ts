import { z } from 'zod';
import { emptyParamsSchema } from './shared';

const accountId = z.string().min(1).max(64);

export const CODEX_ACCOUNTS_RPC_SCHEMAS = {
  'codexAccounts/get': emptyParamsSchema,
  'codexAccounts/login': z.object({ accountId: accountId.optional() }),
  'codexAccounts/cancelLogin': emptyParamsSchema,
  'codexAccounts/update': z.object({ accountId, enabled: z.boolean().optional(), move: z.enum(['up', 'down']).optional() }),
  'codexAccounts/setCurrent': z.object({ accountId }),
  'codexAccounts/remove': z.object({ accountId }),
  'codexAccounts/setAutoSwitch': z.object({ enabled: z.boolean() }),
} as const;
