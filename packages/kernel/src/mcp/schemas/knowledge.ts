import { z } from 'zod';
import {
  BACKEND_SCHEMA,
  defineMcpTool,
  EXP_CATEGORY_SCHEMA,
  experienceIdStr,
  str,
  strArr,
  taskIdStr,
  trimmedExperienceIdStr,
} from './shared';

export const KNOWLEDGE_TOOL_SPECS = [
  defineMcpTool({
    name: 'experience_search',
    description: 'Search workspace experiences (lead: seatHandle="*" for all).',
    auth: 'any',
    schema: z.object({
      query: str().optional(),
      scope: z.enum(['all', 'shared', 'seat']).optional(),
      seatHandle: str().optional(),
      category: EXP_CATEGORY_SCHEMA.optional(),
      currentTaskOnly: z.boolean().optional(),
      sourceTaskId: taskIdStr().optional(),
      includeExpired: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).optional(),
      offset: z.number().int().min(0).optional(),
    }),
  }),
  defineMcpTool({
    name: 'experience_get',
    description: 'Read workspace experience entries by ID.',
    auth: 'any',
    schema: z.object({
      ids: z.array(experienceIdStr()).min(1).max(10),
    }),
  }),
  defineMcpTool({
    name: 'experience_record',
    description: 'Create/update/expire experience. Paths require maintainer confirmation.',
    auth: 'any',
    schema: z.object({
      action: z.enum(['create', 'update', 'expire']),
      scope: z.enum(['seat', 'shared']).optional(),
      seatHandle: str().optional(),
      entryId: trimmedExperienceIdStr().optional(),
      category: EXP_CATEGORY_SCHEMA.optional(),
      title: str().max(60).optional(),
      detail: str().max(600).optional(),
      paths: strArr().max(10).optional(),
    }),
  }),
  defineMcpTool({
    name: 'experience_promote',
    description: 'Promote a seat experience entry to workspace shared scope.',
    auth: 'lead',
    schema: z.object({
      entryId: trimmedExperienceIdStr(),
    }),
  }),
  defineMcpTool({
    name: 'model_scorecard_get',
    description: 'Read automatic model execution scorecards. Omit both fields for summaries; supply both for execution slices.',
    auth: 'lead',
    schema: z
      .object({ backend: BACKEND_SCHEMA.optional(), modelId: str().optional() })
      .refine((data) => (data.backend === undefined) === (data.modelId === undefined), 'provide backend and modelId together'),
  }),
];
