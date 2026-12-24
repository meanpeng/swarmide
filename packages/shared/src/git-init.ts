import type { TaskId } from './core';

/** Default size threshold (10 MiB) above which files are excluded from initial commit unless opted in. */
export const DEFAULT_LARGE_FILE_THRESHOLD_BYTES = 10 * 1024 * 1024;

export type GitInitDirectoryState = 'not_git' | 'unborn_repo' | 'ready_repo' | 'blocked';

export type GitInitBlockCode =
  | 'not_found'
  | 'git_missing'
  | 'unsafe_dir'
  | 'inside_parent_repo'
  | 'not_writable'
  | 'active_writer'
  | 'scan_truncated'
  | 'already_ready';

export interface GitInitExcludedFile {
  path: string;
  sizeBytes: number;
}

export interface GitInitNestedRepo {
  path: string;
}

export interface GitInitPreviewResult {
  state: GitInitDirectoryState;
  canEnable: boolean;
  blockedCode?: GitInitBlockCode;
  blockedReason?: string;
  largeFileThresholdBytes: number;
  includedFileCount: number;
  includedTotalBytes: number;
  emptyInitialCommit: boolean;
  scanTruncated: boolean;
  scanTruncatedReason?: string;
  excludedCredentials: string[];
  excludedArtifacts: string[];
  largeFiles: GitInitExcludedFile[];
  nestedRepos: GitInitNestedRepo[];
  hasExistingGitignore: boolean;
  suggestedGitignoreEntries: string[];
  usesFallbackIdentity: boolean;
  notes: string[];
  /** Snapshot fingerprint of the directory at preview time; must match during git/initApply. */
  previewToken: string;
}

export interface GitInitApplyResult {
  branch: string;
  commitSha: string;
  emptyCommit: boolean;
  gitignoreUpdated: boolean;
  addedGitignoreEntries: string[];
  recoveredTaskIds: TaskId[];
}
