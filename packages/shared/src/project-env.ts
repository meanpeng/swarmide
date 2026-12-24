import type { AbsPath, EpochMs, SeatId, TaskId } from './core';

/** What the user saved for one project (keyed by its Git root). Both empty = nothing happens, as before. */
export interface ProjectEnvironmentConfig {
  /** Shell lines run in every new member worktree. */
  initCommand: string;
  /** Git-ignored files or directories, relative to the project root, copied into new member worktrees. */
  files: string[];
}

export const PROJECT_ENV_COMMAND_MAX = 8_000;
export const PROJECT_ENV_FILES_MAX = 50;

/**
 * `pending` / `interrupted` run automatically before the next turn; `failed` / `timed_out` / `cancelled` wait for a
 * manual retry and the member works with an explanation instead.
 */
export type EnvironmentRunStatus = 'pending' | 'running' | 'ready' | 'failed' | 'timed_out' | 'cancelled' | 'interrupted';

export interface EnvironmentRun {
  runId: string;
  projectDir: AbsPath;
  /** Null for a trial run from the settings page. */
  taskId: TaskId | null;
  /** Null for a trial run, or for the integration worktree a forked task's lead works in. */
  seatId: SeatId | null;
  status: EnvironmentRunStatus;
  startedAt: EpochMs | null;
  finishedAt: EpochMs | null;
  exitCode: number | null;
  /** Why the environment is not ready. */
  reason: string | null;
  /** Redacted tail of the output. */
  log: string;
  /** Things the user should know although the run may have succeeded. */
  warnings: string[];
}

export interface EnvironmentSuggestion {
  command: string;
  /** The project file the suggestion is based on. */
  source: string;
}

export interface ProjectEnvironment {
  projectDir: AbsPath;
  /** Set when the setting has no effect here (not a Git repository). */
  unavailableReason: string | null;
  config: ProjectEnvironmentConfig;
  /** Saved entries that can no longer be copied. */
  fileIssues: { path: string; reason: string }[];
  suggestions: EnvironmentSuggestion[];
  /** Ignored local files that look like configuration; names only. */
  fileCandidates: string[];
  trial: EnvironmentRun | null;
}

export interface WorktreeEnvironment {
  /** The seat works in its own worktree and the project has something configured. */
  configured: boolean;
  run: EnvironmentRun | null;
}
