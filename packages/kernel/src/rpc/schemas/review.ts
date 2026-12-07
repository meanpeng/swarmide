import { z } from 'zod';
import { assignmentIdSchema, boardSeqSchema, reviewEscalationDecisionSchema, taskIdSchema } from './shared';

export const REVIEW_RPC_SCHEMAS = {
  'review/decideEscalation': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
    decision: reviewEscalationDecisionSchema,
  }),
  'merge/preview': z.object({
    taskId: taskIdSchema,
  }),
  'merge/check': z.object({
    taskId: taskIdSchema,
    expectedTargetHead: z.string(),
    expectedCandidateSha: z.string(),
  }),
  'merge/apply': z.object({
    taskId: taskIdSchema,
    expectedTargetHead: z.string(),
    expectedCandidateSha: z.string(),
  }),
  'delivery/list': z.object({
    taskId: taskIdSchema,
  }),
  'delivery/diff': z.object({
    taskId: taskIdSchema,
    assignmentId: assignmentIdSchema,
  }),
} as const;
