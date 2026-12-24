import { PROJECT_ENV_COMMAND_MAX, PROJECT_ENV_FILES_MAX } from '@swarmide/shared';
import { z } from 'zod';
import { absPathSchema, seatIdSchema, taskIdSchema } from './shared';

const project = z.object({ projectDir: absPathSchema });
const seat = z.object({ taskId: taskIdSchema, seatId: seatIdSchema });

export const PROJECT_ENV_RPC_SCHEMAS = {
  'projectEnv/get': project,
  'projectEnv/set': z.object({
    projectDir: absPathSchema,
    initCommand: z.string().max(PROJECT_ENV_COMMAND_MAX),
    files: z.array(z.string().min(1).max(1024)).max(PROJECT_ENV_FILES_MAX),
  }),
  'projectEnv/trial': project,
  'projectEnv/worktree': seat,
  'projectEnv/run': seat,
  'projectEnv/cancel': z.object({ runId: z.string().min(1).max(64) }),
} as const;
