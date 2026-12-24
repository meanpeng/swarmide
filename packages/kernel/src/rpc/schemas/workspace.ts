import { z } from 'zod';
import { absPathSchema, seatIdSchema, taskIdSchema, terminalIdSchema } from './shared';

const branchChange = z.object({
  projectDir: absPathSchema,
  branch: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^-\0][^\0]*$/),
});

export const WORKSPACE_RPC_SCHEMAS = {
  'workspace/files': z.object({
    projectDir: absPathSchema,
    limit: z.number().optional(),
  }),
  'git/status': z.object({
    projectDir: absPathSchema,
  }),
  'git/commit': z.object({
    projectDir: absPathSchema,
    message: z.string(),
    paths: z.array(z.string()).optional(),
  }),
  'git/revert': z.object({
    projectDir: absPathSchema,
    path: z.string(),
    expectedFingerprint: z.string().optional(),
  }),
  'git/initPreview': z.object({
    projectDir: absPathSchema,
  }),
  'git/initApply': z.object({
    projectDir: absPathSchema,
    previewToken: z.string().min(1).max(256),
    includeLargeFiles: z.array(z.string().min(1).max(4096)).max(500).optional(),
  }),
  'terminal/open': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema.nullable().optional(),
    cols: z.number().optional(),
    rows: z.number().optional(),
  }),
  'terminal/list': z
    .object({
      taskId: taskIdSchema.optional(),
    })
    .optional()
    .transform((v) => v ?? {}),
  'terminal/history': z.object({
    terminalId: terminalIdSchema,
  }),
  'terminal/write': z.object({
    terminalId: terminalIdSchema,
    data: z.string(),
  }),
  'terminal/resize': z.object({
    terminalId: terminalIdSchema,
    cols: z.number(),
    rows: z.number(),
  }),
  'terminal/close': z.object({
    terminalId: terminalIdSchema,
  }),
  'git/branches': z.object({ projectDir: absPathSchema }),
  'git/switchBranch': branchChange,
  'git/createBranch': branchChange,
  'git/pull': z.object({ projectDir: absPathSchema }),
  'git/history': z.object({ projectDir: absPathSchema }),
  'git/patch': z.object({ projectDir: absPathSchema, sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/) }),
  'git/push': z.object({
    projectDir: absPathSchema,
    remote: z.string().optional(),
  }),
  'git/prCreate': z.object({
    projectDir: absPathSchema,
    title: z.string(),
    body: z.string().optional(),
    base: z.string().optional(),
    draft: z.boolean().optional(),
  }),
  'git/checks': z.object({
    projectDir: absPathSchema,
  }),
  'workspace/readFile': z.object({
    projectDir: absPathSchema,
    path: z.string(),
  }),
  'workspace/listDir': z.object({
    projectDir: absPathSchema,
    path: z.string(),
  }),
} as const;
