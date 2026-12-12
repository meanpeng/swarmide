import type { AbsPath } from '@swarmide/shared';
import type { GitExecFn, MergeApplyOutcome, MergeApplyTestHooks } from './merge-apply';

export interface ProjectInspection {
  isGit: boolean;
  repoRoot: AbsPath | null;
  repoHash: string | null;
  targetBranch: string | null;
  baseSha: string | null;
  dirty: boolean;
}
export interface AutoCommitResult {
  committed: boolean;
  sha: string;
  diffStat: string;
}
export interface IntegrateResult {
  status: 'merged' | 'conflict' | 'up_to_date';
  integrationHead: string;
  conflictFiles: string[];
}
export type MergeApplyResult = MergeApplyOutcome;
export interface SyncResult {
  status: 'up_to_date' | 'fast_forward' | 'merged' | 'conflict' | 'skipped';
  head: string | null;
  conflictFiles: string[];
  reason: string | null;
  stashed?: boolean;
}
export interface WorktreeManagerOptions {
  worktreeRoot?: AbsPath;
  cloneDepDirs?: string[];
  now?: () => number;
  mergeTestHooks?: MergeApplyTestHooks;
  gitRunner?: GitExecFn;
}
