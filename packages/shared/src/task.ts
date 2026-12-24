import type { AbsPath, EpochMs, ProjectId, SeatId, TaskId } from './core';

export type TaskStatus = 'active' | 'paused' | 'completed' | 'archived';

export interface TaskContract {
  doneCriteria: string[];
  constraints: string[];
  outOfScope: string[];
  /** Root npm checks that run on Git delivery and integration candidates. */
  deliveryChecks?: string[];
}

export interface Task {
  id: TaskId;
  title: string;
  projectId: ProjectId | null;
  projectDir: AbsPath | null;
  status: TaskStatus;
  contract: TaskContract | null;
  integrationBranch: string | null;
  baseSha: string | null;
  /** User branch the task's integration worktree targets for merge (null when non-Git or detached). */
  targetBranch?: string | null;
  /** True when the lead works inside the task's integration worktree instead of `projectDir`. */
  isolatedWorktree?: boolean;
  leadSeatId: SeatId;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}
