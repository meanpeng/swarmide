import { z } from 'zod';
import { BACKEND_SCHEMA, defineMcpTool, str } from './shared';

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
      'Before hiring check quotas, models, execution scorecards and staffingGuide. Filter by backend/modelId when known. includeRoster=true for governance.',
    auth: 'lead',
    schema: z.object({
      backend: BACKEND_SCHEMA.optional(),
      modelId: str().trim().min(1).optional(),
      refresh: z.boolean().optional(),
      includeScorecards: z.boolean().optional(),
      includeRoster: z.boolean().optional(),
    }),
  }),
];
