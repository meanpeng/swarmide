import { z } from 'zod';
import { intArr, nonNegInt, posInt, str, strArr, type McpToolSchemaSpec } from './shared';

const verificationSchema = z.object({
  preparedSeq: posInt(),
  checks: z.array(z.object({
    command: str().max(500),
    exitCode: z.number().int().min(0).max(255),
    output: str().describe('Short log excerpt, no secrets.'),
  })).min(1).max(8),
});

export const REVIEW_TOOL_SPECS: readonly McpToolSchemaSpec[] = [
  {
    name: 'prepare_delivery_check',
    description: 'Commit candidate in your Git worktree before running checks; returns preparedSeq and worktree path.',
    auth: 'any',
    schema: z.object({
      assignmentId: str(),
      summary: str().optional(),
    }),
  },
  {
    name: 'submit_for_review',
    description: 'Submit assignment for review. For prepared Git candidates include preparedSeq and passing check excerpts (non-zero rejects).',
    auth: 'any',
    schema: z.object({
      checker: str().optional(),
      summary: str().optional(),
      title: str().max(60).optional(),
      assignmentId: str().optional(),
      verification: verificationSchema.optional(),
    }),
    runtimeSchema: z.object({
      checker: str().optional(),
      summary: str().optional(),
      title: str().max(60).optional(),
      assignmentId: str().optional(),
      verification: z.unknown().optional(),
    }),
  },
  {
    name: 'run_review_check',
    description: 'List or sandbox-run npm checks. Optional workspace/filter. Board results.',
    auth: 'any',
    schema: z.object({
      assignmentId: str(),
      round: posInt(),
      reviewedSha: str(),
      script: str().max(100).optional(),
      workspace: str().max(100).optional(),
      filter: str().max(200).optional(),
    }),
  },
  {
    name: 'review_verdict',
    description: 'Submit review verdict. Blockers require a concrete failure path triggerable in real use or normal maintenance within the stated architecture, causing functional breakage, data loss/corruption, state corruption, security bypass, or build/test failures. Put style preferences, synthetic edge cases, or out-of-scope hypotheticals in suggestions.',
    auth: 'any',
    schema: z.object({
      assignmentId: str(),
      round: posInt(),
      reviewedSha: str(),
      verdict: z.enum(['approve', 'changes_requested']),
      stopReview: z.boolean().describe('Return early only if candidate is unusable.').optional(),
      blockers: z.array(z.object({
        file: str(),
        line: z.number().int().nullable().optional().describe('Positive source line.'),
        repro: str().describe('Realistic trigger path.'),
        why: str().describe('Concrete impact.'),
      })).optional(),
      suggestions: strArr().optional(),
    }),
    // Allow incomplete blockers through so `sanitizeReviewFindings` auto-demotes them to suggestions.
    runtimeSchema: z.object({
      assignmentId: str(),
      round: posInt(),
      reviewedSha: str(),
      verdict: z.enum(['approve', 'changes_requested']),
      stopReview: z.boolean().optional(),
      blockers: z.array(z.unknown()).optional(),
      suggestions: z.array(z.unknown()).optional(),
    }),
  },
  {
    name: 'dispute',
    description: 'Appeal an invalid review blocker or decision to lead/user with counter-evidence (prefer blockerIds).',
    auth: 'any',
    schema: z.object({
      item: str(),
      reason: str(),
      assignmentId: str().optional(),
      round: posInt().optional(),
      blockerIds: strArr().max(20).optional(),
      blockerIndices: z.array(nonNegInt()).max(20).optional(),
    }),
    runtimeSchema: z.object({
      item: str(),
      reason: str(),
      assignmentId: str().optional(),
      round: z.unknown().optional(),
      blockerIds: z.unknown().optional(),
      blockerIndices: z.unknown().optional(),
    }),
  },
  {
    name: 'report_done',
    description: 'Auto-commit pending worktree changes and report completion to lead (pass assignmentId if multiple read-only assignments).',
    auth: 'any',
    schema: z.object({
      summary: str(),
      assignmentId: str().optional(),
    }),
  },
  {
    name: 'set_task_contract',
    description: 'Set task criteria and optional npm deliveryChecks and integrationChecks.',
    auth: 'lead',
    schema: z.object({
      doneCriteria: strArr(),
      constraints: strArr().optional(),
      outOfScope: strArr().optional(),
      integrationChecks: strArr().min(1).max(8).optional(),
      deliveryChecks: strArr().max(8).optional(),
    }),
    runtimeSchema: z.object({
      doneCriteria: strArr(),
      constraints: strArr().optional(),
      outOfScope: strArr().optional(),
      integrationChecks: z.unknown().optional(),
      deliveryChecks: z.unknown().optional(),
    }),
  },
  {
    name: 'assign',
    description: 'Assign a work brief to an active seat (goal, scope, constraints, acceptance evidence).',
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      title: str().max(60),
      brief: str(),
      checkers: strArr().optional(),
      refs: intArr().max(10).optional(),
      allowExtraReviewRound: z.boolean().optional(),
    }),
  },
  {
    name: 'arbitrate_review',
    description: 'Demote invalid/premise-violating blockers in a review round to suggestions with audited rationale (prefer disputeSeq or demoteIds).',
    auth: 'lead',
    schema: z.object({
      assignmentId: str(),
      round: posInt(),
      disputeSeq: posInt().optional(),
      demoteIds: strArr().optional(),
      demoteIndices: z.array(nonNegInt()).optional(),
      demoteAll: z.boolean().optional(),
      rationale: str().min(6),
    }),
    runtimeSchema: z.object({
      assignmentId: str(),
      round: z.number(),
      disputeSeq: z.number().optional(),
      demoteIds: z.array(z.unknown()).optional(),
      demoteIndices: z.array(z.unknown()).optional(),
      demoteAll: z.boolean().optional(),
      rationale: str(),
    }),
  },
  {
    name: 'accept_and_merge',
    description: 'Integrate an approved/waived delivery commit into the task integration branch.',
    auth: 'lead',
    schema: z.object({
      seatHandle: str().optional(),
      assignmentId: str().optional(),
    }),
  },
  {
    name: 'run_integration_checks',
    description: 'Run npm check scripts in the task integration worktree (defaults to contract integrationChecks).',
    auth: 'lead',
    schema: z.object({
      scripts: z.array(str().max(100)).min(1).max(8).optional(),
    }),
    runtimeSchema: z.object({
      scripts: z.unknown().optional(),
    }),
  },
  {
    name: 'sync_worktree',
    description: 'Sync integration commits into write worktree(s); pass stashDirty=true to stash/merge/restore dirty worktrees.',
    auth: 'lead',
    schema: z.object({
      seatHandle: str().optional(),
      stashDirty: z.boolean().optional(),
    }),
  },
];
