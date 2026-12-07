import { z } from 'zod';
import { intArr, nonNegInt, posInt, str, strArr, type McpToolSchemaSpec } from './shared';

const askQuestionSchema = z.object({
  question: str(),
  options: strArr().optional(),
  multiSelect: z.boolean().optional(),
  recommendedIndex: nonNegInt().optional(),
});

const askUserRuntimeSchema = z.object({
  questions: z.array(z.looseObject({
    question: z.unknown().optional(),
    options: z.unknown().optional(),
    multiSelect: z.unknown().optional(),
    recommendedIndex: z.unknown().optional(),
  })).optional(),
  timeoutSeconds: z.number().int().optional(),
  question: z.unknown().optional(),
  options: z.unknown().optional(),
  multiSelect: z.unknown().optional(),
});

export const BOARD_TOOL_SPECS: readonly McpToolSchemaSpec[] = [
  {
    name: 'board_post',
    description: 'Post to active seats; set silent=true for log-only updates.',
    auth: 'any',
    schema: z.object({
      to: strArr().optional(),
      text: str(),
      refs: intArr().optional(),
      silent: z.boolean().optional(),
    }),
  },
  {
    name: 'board_read',
    description: 'Read task board events. Prefer exact seqs; cursor queries skip UI-noise system events unless includeSystem=true.',
    auth: 'any',
    schema: z.object({
      seqs: intArr().optional(),
      since: z.number().int().optional(),
      limit: z.number().int().min(1).max(200).optional(),
      includeSteps: z.boolean().optional(),
      includeSystem: z.boolean().optional(),
    }),
  },
  {
    name: 'handoff',
    description: 'Hand off work to another active seat.',
    auth: 'any',
    schema: z.object({
      to: str(),
      summary: str(),
      refs: intArr().optional(),
    }),
  },
  {
    name: 'ask_user',
    description: 'Ask 1-6 option questions (prefer 1-4; recommended first). Member asks go to full-access lead; lead asks go to user (auto-adopts recommended after timeoutSeconds in full-access).',
    auth: 'any',
    schema: z.object({
      questions: z.array(askQuestionSchema).min(1).max(6).optional(),
      timeoutSeconds: z.number().int().min(30).max(600).optional(),
      question: str().optional(),
      options: strArr().optional(),
      multiSelect: z.boolean().optional(),
    }),
    runtimeSchema: askUserRuntimeSchema,
  },
  {
    name: 'pending_decisions',
    description: 'List unresolved decisions delegated to a full-access lead.',
    auth: 'leadFullAccess',
    schema: z.object({}),
  },
  {
    name: 'resolve_decision',
    description: 'Full-access lead: resolve a delegated gate (answer/reopen/waive/approve/reject/wait; rationale required for review).',
    auth: 'leadFullAccess',
    schema: z.object({
      gateSeq: posInt(),
      decision: z.enum(['answer', 'reopen', 'waive', 'approve', 'reject', 'wait']),
      answer: str().optional(),
      selectedOption: str().optional(),
      answers: z.array(z.object({
        questionIndex: nonNegInt(),
        selectedOptions: strArr(),
        customText: str().optional(),
        skipped: z.boolean().optional(),
      })).optional(),
      rationale: str().optional(),
    }),
  },
  {
    name: 'resume_collaboration',
    description: 'Full-access lead: resume scheduling after pingpong pause.',
    auth: 'leadFullAccess',
    schema: z.object({}),
  },
];
