import { z } from 'zod';
import { posInt, str, type McpToolSchemaSpec } from './shared';

export const OPS_TOOL_SPECS: readonly McpToolSchemaSpec[] = [
  {
    name: 'seat_context',
    description: 'Inspect member context usage, or compact/reset an idle member session.',
    auth: 'lead',
    schema: z.object({
      action: z.enum(['inspect', 'compact', 'reset']),
      seatHandle: str().optional(),
    }),
  },
  {
    name: 'rollback_seat',
    description: 'Rewind an idle write member to before a turn (keep_changes or restore_files).',
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      turnSeq: posInt().optional(),
      mode: z.enum(['keep_changes', 'restore_files']),
    }),
  },
  {
    name: 'fork_seat',
    description: 'Fork an isolated task from a member worktree checkpoint.',
    auth: 'lead',
    schema: z.object({
      seatHandle: str(),
      turnSeq: posInt().optional(),
      phase: z.enum(['before', 'after']).optional(),
    }),
  },
  {
    name: 'check_resources',
    description: 'Check backend quotas, available models with empirical profiles, subscription tiers, and active seats (set includeRoster=true before governance).',
    auth: 'lead',
    schema: z.object({
      refresh: z.boolean().optional(),
      includeScorecards: z.boolean().optional(),
      includeRoster: z.boolean().optional(),
    }),
  },
];
