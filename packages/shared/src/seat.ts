import type { AbsPath, BackendKind, BoardSeq, Effort, EngineSessionId, EpochMs, MemberId, ModelRef, PermissionProfile, SeatAccess, SeatId, TaskId } from './core';

export type SeatLifecycle = 'proposed' | 'approved' | 'provisioning' | 'failed_provisioning' | 'active' | 'dismissed';
export type SeatRuntime = 'idle' | 'queued' | 'running' | 'awaiting_approval' | 'quota_blocked' | 'interrupted' | 'failed';
export type SeatRole = 'lead' | 'member';

export interface SeatCharter {
  responsibility: string;
  deliverables: string[];
  ownedPaths: string[];
  forbidden: string[];
  autoApproveCommands: string[];
}

export interface Seat {
  memberId?: MemberId | null;
  id: SeatId;
  taskId: TaskId;
  handle: string;
  role: SeatRole;
  charter: SeatCharter;
  model: ModelRef;
  permission: PermissionProfile;
  access: SeatAccess;
  ephemeral?: boolean;
  lifecycle: SeatLifecycle;
  runtime: SeatRuntime;
  checks: SeatId[];
  currentSessionId: EngineSessionId | null;
  worktree: WorktreeInfo | null;
  lastReadSeq: BoardSeq | null;
  statusReason: string | null;
  createdAt: EpochMs;
  dismissedAt: EpochMs | null;
}

export interface MentionCandidate {
  taskId: TaskId;
  seatId: SeatId;
  handle: string;
  backend: BackendKind;
  modelId: string;
  effort: Effort | null;
  runtime: SeatRuntime;
}

export interface WorktreeInfo {
  taskId: TaskId;
  seatId: SeatId | null;
  repoRoot: AbsPath;
  path: AbsPath;
  branch: string;
  baseSha: string;
  headSha: string | null;
  dirty: boolean;
  clonedDeps: string[];
  state: 'creating' | 'ready' | 'merging' | 'conflicted' | 'merged' | 'removed';
  createdAt: EpochMs;
}
