import type {
  AbsPath, ApprovalDecision, ApprovalId, AssignmentId, BackendKind, BoardSeq,
  CandidateId, CommandName, CommandParams, Effort, ExperienceCategory,
  ExperienceId, ExperienceScope, ExperienceStatus, FieldRecordConfounder, FieldRecordId, FieldRecordStatus,
  FollowUpMode, PermissionProfile, QueuedMessageId, ReviewEscalationDecision, RoleCategory,
  SeatId, TaskId, TerminalId,
} from '@swarmide/shared';
import { z } from 'zod';

export const brandStr = <T extends string>() => z.string() as unknown as z.ZodType<T, string>;
export const taskIdSchema = brandStr<TaskId>();
export const seatIdSchema = brandStr<SeatId>();
export const assignmentIdSchema = brandStr<AssignmentId>();
export const approvalIdSchema = brandStr<ApprovalId>();
export const candidateIdSchema = brandStr<CandidateId>();
export const fieldRecordIdSchema = brandStr<FieldRecordId>();
export const experienceIdSchema = brandStr<ExperienceId>();
export const queuedMessageIdSchema = brandStr<QueuedMessageId>();
export const absPathSchema = brandStr<AbsPath>();
export const terminalIdSchema = brandStr<TerminalId>();
export const boardSeqSchema = z.number().int() as unknown as z.ZodType<BoardSeq, number>;

export const backendSchema: z.ZodType<BackendKind, BackendKind> = z.enum(['claude-code', 'codex', 'antigravity']);
export const effortSchema: z.ZodType<Effort, Effort> = z.enum(['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
export const permissionSchema: z.ZodType<PermissionProfile, PermissionProfile> = z.enum(['read_only', 'ask', 'auto_edit', 'full_access']);
export const followUpModeSchema: z.ZodType<FollowUpMode, FollowUpMode> = z.enum(['steer', 'queue']);
export const reviewEscalationDecisionSchema: z.ZodType<ReviewEscalationDecision, ReviewEscalationDecision> = z.enum(['reopen', 'waive']);
export const roleCategorySchema: z.ZodType<RoleCategory, RoleCategory> = z.enum(['impl', 'review', 'design', 'verify', 'debug', 'lead']);
export const fieldRecordStatusSchema: z.ZodType<FieldRecordStatus, FieldRecordStatus> = z.enum(['draft', 'confirmed', 'ignored', 'revoked']);
export const fieldRecordConfounderSchema: z.ZodType<FieldRecordConfounder, FieldRecordConfounder> = z.enum(['spec_change', 'env_infra', 'quota_limit', 'merge_conflict']);
export const experienceScopeSchema: z.ZodType<ExperienceScope, ExperienceScope> = z.enum(['shared', 'seat']);
export const experienceCategorySchema: z.ZodType<ExperienceCategory, ExperienceCategory> = z.enum(['convention', 'pitfall', 'playbook', 'preference']);
export const experienceStatusSchema: z.ZodType<ExperienceStatus, ExperienceStatus> = z.enum(['active', 'expired']);

export const modelRefSchema = z.object({
  backend: backendSchema,
  modelId: z.string(),
  effort: effortSchema.nullable(),
});

export const seatCharterSchema = z.object({
  responsibility: z.string(),
  deliverables: z.array(z.string()),
  ownedPaths: z.array(z.string()),
  forbidden: z.array(z.string()),
  autoApproveCommands: z.array(z.string()),
});

export const staffingRowSchema = z.object({
  handle: z.string(),
  charter: seatCharterSchema,
  model: modelRefSchema,
  permission: permissionSchema,
  access: z.enum(['read', 'write']),
  checks: z.array(z.string()),
  candidateId: candidateIdSchema.nullable(),
  ephemeral: z.boolean().optional(),
});

export const draftMentionSchema = z.object({
  seatId: seatIdSchema,
  handle: z.string(),
  start: z.number(),
  end: z.number(),
});

export const draftAttachmentSchema = z.object({
  id: z.string(),
  kind: z.enum(['image', 'file']),
  name: z.string(),
  path: absPathSchema,
  relativePath: z.string().optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().optional(),
});

export const approvalDecisionSchema: z.ZodType<ApprovalDecision, ApprovalDecision> = z.union([
  z.object({ decision: z.literal('allow'), scope: z.enum(['once', 'session']), updatedInput: z.unknown().optional() }),
  z.object({ decision: z.literal('deny'), message: z.string() }),
]);

export const askUserQuestionAnswerSchema = z.object({
  questionIndex: z.number().int(),
  selectedOptions: z.array(z.string()),
  customText: z.string().optional(),
  skipped: z.boolean().optional(),
});

/** Schema for commands accepting empty object or `undefined`. */
export const emptyParamsSchema = z.object({}).optional().transform(() => ({} as Record<string, never>));

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type NonPlainObject = string | number | boolean | symbol | bigint | readonly unknown[] | ((...args: never[]) => unknown);
type IsPlainObj<T> = NonNullable<T> extends NonPlainObject ? false
  : NonNullable<T> extends object ? string extends keyof NonNullable<T> ? false : true
  : false;

type DeepExactKeys<Input, Expected> =
  Equal<NonNullable<Input>, NonNullable<Expected>> extends true ? true
  : Equal<Expected, Record<string, never>> extends true ? true
  : Equal<keyof NonNullable<Input>, keyof NonNullable<Expected>> extends true
    ? {
        [K in keyof NonNullable<Expected>]-?:
          K extends keyof NonNullable<Input>
            ? IsPlainObj<NonNullable<Expected>[K]> extends true
              ? IsPlainObj<NonNullable<Input>[K]> extends true
                ? DeepExactKeys<NonNullable<Input>[K], NonNullable<Expected>[K]>
                : false
              : NonNullable<NonNullable<Expected>[K]> extends ReadonlyArray<infer EE>
                ? NonNullable<NonNullable<Input>[K]> extends ReadonlyArray<infer IE>
                  ? IsPlainObj<EE> extends true
                    ? IsPlainObj<IE> extends true
                      ? DeepExactKeys<IE, EE>
                      : false
                    : true
                  : false
                : true
            : false;
      }[keyof NonNullable<Expected>] extends true ? true : false
    : false;

/**
 * Compile-time bidirectional contract drift guard for RPC command schemas:
 * - Every command param type `CommandParams<M>` must be accepted by `z.input<S>`
 * - Every parsed output `z.output<S>` must satisfy `CommandParams<M>`
 * - Top-level and nested plain-object keys (including array elements) of `z.input<S>`
 *   must match `CommandParams<M>` exactly so `z.object()` never silently strips fields.
 */
export type RpcSchemaFor<M extends CommandName, S extends z.ZodType> =
  [CommandParams<M>] extends [z.input<S>]
    ? [z.output<S>] extends [CommandParams<M>]
      ? DeepExactKeys<z.input<S>, CommandParams<M>> extends true
        ? S
        : never
      : never
    : never;

export type ExactRpcSchemaMap<T extends Record<CommandName, z.ZodType>> = {
  [M in CommandName]: RpcSchemaFor<M, T[M]>;
};
