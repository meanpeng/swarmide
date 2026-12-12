import { z } from 'zod';
import { defineMcpTool, str } from './shared';

export const OPS_TOOL_SPECS = [
  defineMcpTool({
    name: 'list_files',
    description:
      'List a directory tree (you cannot run commands, so use this to find real paths instead of guessing them). path: absolute or relative to your working directory; depth 1-4 (default 2). Directories end with "/".',
    auth: 'any',
    schema: z.object({
      path: str().optional(),
      depth: z.number().int().min(1).max(4).optional(),
    }),
  }),
  defineMcpTool({
    name: 'seat_context',
    description:
      'Inspect member context usage, or compact/reset an idle member session outside an assignment (assign takes context=… too).',
    auth: 'lead',
    schema: z.object({
      action: z.enum(['inspect', 'compact', 'reset']),
      seatHandle: str().optional(),
    }),
  }),
  defineMcpTool({
    name: 'check_resources',
    description:
      'Check backend quotas, models with execution scorecards, subscription tiers, active seats, and the staffingGuide for model choice. Call before hiring; set includeRoster=true before governance.',
    auth: 'lead',
    schema: z.object({
      refresh: z.boolean().optional(),
      includeScorecards: z.boolean().optional(),
      includeRoster: z.boolean().optional(),
    }),
  }),
];
