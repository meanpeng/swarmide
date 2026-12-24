import { CONCURRENCY_LIMIT_MAX, CONCURRENCY_LIMIT_MIN, type SubscriptionTier } from '@swarmide/shared';
import { z } from 'zod';
import {
  absPathSchema,
  approvalDecisionSchema,
  approvalIdSchema,
  backendSchema,
  emptyParamsSchema,
  seatIdSchema,
  taskIdSchema,
} from './shared';

const concurrencyBoundMsg = `并发上限必须为 ${CONCURRENCY_LIMIT_MIN}–${CONCURRENCY_LIMIT_MAX} 的整数`;
const concurrencyBound = z
  .number({ error: concurrencyBoundMsg })
  .int({ error: concurrencyBoundMsg })
  .min(CONCURRENCY_LIMIT_MIN, { error: concurrencyBoundMsg })
  .max(CONCURRENCY_LIMIT_MAX, { error: concurrencyBoundMsg });

const partialBackendBool = z.object({
  'claude-code': z.boolean().optional(),
  codex: z.boolean().optional(),
  antigravity: z.boolean().optional(),
});

const partialBackendStrArr = z.object({
  'claude-code': z.array(z.string()).optional(),
  codex: z.array(z.string()).optional(),
  antigravity: z.array(z.string()).optional(),
});

export const SESSION_RPC_SCHEMAS = {
  'session/interrupt': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
  }),
  'session/compact': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
  }),
  'session/reset': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
  }),
  'approval/respond': z.object({
    approvalId: approvalIdSchema,
    decision: approvalDecisionSchema,
  }),
  'approval/respondBatch': z.object({
    approvalIds: z.array(approvalIdSchema),
    decision: approvalDecisionSchema,
  }),
  'taskAllowlist/list': z.object({
    taskId: taskIdSchema,
  }),
  'taskAllowlist/revoke': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
    pattern: z.string(),
  }),
  'permissionSettings/get': emptyParamsSchema,
  'permissionSettings/set': z
    .object({
      sandboxFallback: partialBackendBool.optional(),
      projectScripts: z.boolean().optional(),
      aiAutoApproval: z
        .object({
          enabled: z.boolean().optional(),
          threshold: z.number().optional(),
          apiKey: z.string().nullable().optional(),
        })
        .optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'permissionSettings/testAi': z
    .object({
      apiKey: z.string().optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'hiringModels/get': emptyParamsSchema,
  'hiringModels/set': z
    .object({
      disabled: partialBackendStrArr,
    })
    .optional()
    .transform((v) => v ?? { disabled: {} }),
  'subscriptionTiers/get': emptyParamsSchema,
  'subscriptionTiers/set': z
    .object({
      tiers: z.record(z.string(), z.string()).transform((rec) => {
        const clean: Record<string, SubscriptionTier> = {};
        for (const [k, v] of Object.entries(rec)) {
          if (v === '1X' || v === '5X' || v === '20X') clean[k] = v;
        }
        return clean;
      }),
    })
    .optional()
    .transform((v) => v ?? { tiers: {} }),
  'concurrencySettings/get': emptyParamsSchema,
  'concurrencySettings/set': z
    .object({
      maxGlobalConcurrent: concurrencyBound.optional(),
      maxPerBackendConcurrent: concurrencyBound.optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'recoverySettings/get': emptyParamsSchema,
  'recoverySettings/set': z
    .object({
      autoResumeOnRestart: z.boolean().optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'slash/list': z
    .object({
      projectDir: absPathSchema.nullable().optional(),
      backend: backendSchema.optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'quota/refresh': z
    .object({
      backend: backendSchema.optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'models/list': z
    .object({
      backend: backendSchema.optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
} as const;
