import { z } from 'zod';
import {
  boardSeqSchema, modelRefSchema, permissionSchema, seatIdSchema, staffingRowSchema, taskIdSchema,
} from './shared';

export const TEAM_RPC_SCHEMAS = {
  'staffing/decide': z.object({
    taskId: taskIdSchema,
    proposalSeq: boardSeqSchema,
    decision: z.enum(['approve', 'reject']),
    rows: z.array(staffingRowSchema).optional(),
  }),
  'seat/decideRosterChange': z.object({
    taskId: taskIdSchema,
    gateSeq: boardSeqSchema,
    decision: z.enum(['approve', 'reject']),
  }),
  'seat/retry': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
  }),
  'seat/rename': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
    handle: z.string(),
  }),
  'seat/dismiss': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
    discardUnmergedWork: z.boolean(),
    cascadeWorkspaceRoster: z.boolean().optional(),
  }),
  'seat/clearIdleRoster': z.object({
    taskId: taskIdSchema,
    seatIds: z.array(seatIdSchema),
  }),
  'seat/setModel': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
    model: modelRefSchema,
  }),
  'seat/setPermission': z.object({
    taskId: taskIdSchema,
    seatId: seatIdSchema,
    permission: permissionSchema,
    confirmFullAccess: z.boolean().optional(),
  }),
} as const;
