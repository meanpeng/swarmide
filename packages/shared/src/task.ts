import type { AbsPath, EpochMs, ProjectId, SeatId, TaskId } from './core';

export type TaskStatus = 'active' | 'paused' | 'completed' | 'archived';

export interface TaskContract {
  doneCriteria: string[];
  constraints: string[];
  outOfScope: string[];
  integrationChecks?: string[];
  /** Root npm checks that run on each Git delivery before review. */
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
  leadSeatId: SeatId;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}
