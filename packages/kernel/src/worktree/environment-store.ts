/**
 * Project environment settings and the initialization state of each worktree, kept in the `meta` table like the other
 * user settings. Only RPC handlers write the settings; agents have no tool for it and cannot read the database.
 */
import type { AbsPath, EnvironmentRun, ProjectEnvironmentConfig, WorktreeInfo } from '@swarmide/shared';
import type { Store } from '../db/store';
import { newId } from '../util/ids';

const PROJECTS_KEY = 'project_environments_v1';
const WORKTREES_KEY = 'worktree_environments_v1';

export interface ProjectEnvironmentRecord {
  config: ProjectEnvironmentConfig;
  /** Last trial; `path` is set while its throwaway worktree may still exist. */
  trial: { run: EnvironmentRun; path: AbsPath | null } | null;
}

export interface WorktreeEnvironmentRecord {
  run: EnvironmentRun;
  /** Paths the kernel put here that must never be delivered. Only grows while the worktree exists. */
  localPaths: string[];
  /** The seat still has to be told about this run in its next turn. */
  noticeDue: boolean;
  /** The lead was told the environment is broken and not yet that it recovered. */
  failureReported: boolean;
}

function readMap<T>(store: Store, key: string): Record<string, T> {
  const raw = store.getMeta(key);
  return raw ? (JSON.parse(raw) as Record<string, T>) : {};
}

export function projectEnvironment(store: Store, repoRoot: AbsPath): ProjectEnvironmentRecord {
  return readMap<ProjectEnvironmentRecord>(store, PROJECTS_KEY)[repoRoot] ?? { config: { initCommand: '', files: [] }, trial: null };
}

export const projectEnvironments = (store: Store) => Object.entries(readMap<ProjectEnvironmentRecord>(store, PROJECTS_KEY));

export function patchProjectEnvironment(store: Store, repoRoot: AbsPath, patch: Partial<ProjectEnvironmentRecord>): void {
  const all = readMap<ProjectEnvironmentRecord>(store, PROJECTS_KEY);
  all[repoRoot] = { ...projectEnvironment(store, repoRoot), ...patch };
  store.setMeta(PROJECTS_KEY, JSON.stringify(all));
}

export const isConfigured = (config: ProjectEnvironmentConfig): boolean => Boolean(config.initCommand) || config.files.length > 0;

export const worktreeEnvironments = (store: Store) => Object.entries(readMap<WorktreeEnvironmentRecord>(store, WORKTREES_KEY));

export function worktreeEnvironment(store: Store, wtPath: AbsPath): WorktreeEnvironmentRecord | null {
  return readMap<WorktreeEnvironmentRecord>(store, WORKTREES_KEY)[wtPath] ?? null;
}

/** Writes (or with null removes) one record and forgets worktrees that no longer exist. */
export function setWorktreeEnvironment(store: Store, wtPath: AbsPath, record: WorktreeEnvironmentRecord | null): void {
  const all = readMap<WorktreeEnvironmentRecord>(store, WORKTREES_KEY);
  if (!record && !all[wtPath]) return;
  for (const known of Object.keys(all)) {
    const wt = store.runtime.worktreeByPath(known);
    if (!wt || wt.state === 'removed') delete all[known];
  }
  if (record) all[wtPath] = record;
  else delete all[wtPath];
  store.setMeta(WORKTREES_KEY, JSON.stringify(all));
}

export const localPathsOf = (store: Store, wtPath: AbsPath): string[] => worktreeEnvironment(store, wtPath)?.localPaths ?? [];

export const newEnvironmentRun = (projectDir: AbsPath, owner: Pick<EnvironmentRun, 'taskId' | 'seatId'>): EnvironmentRun => ({
  runId: newId('env'),
  projectDir,
  taskId: owner.taskId,
  seatId: owner.seatId,
  status: 'pending',
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  reason: null,
  log: '',
  warnings: [],
});

/**
 * Called in the transaction that registers a new worktree, so a crash right after creation still leaves the
 * initialization due. A worktree of a project without settings gets no record and behaves as before.
 */
export function markEnvironmentPending(store: Store, wt: WorktreeInfo): void {
  const configured = isConfigured(projectEnvironment(store, wt.repoRoot).config);
  setWorktreeEnvironment(
    store,
    wt.path,
    configured ? { run: newEnvironmentRun(wt.repoRoot, wt), localPaths: [], noticeDue: false, failureReported: false } : null,
  );
}
