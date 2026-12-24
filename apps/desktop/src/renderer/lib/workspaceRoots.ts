import type { WorktreeInfo } from '@swarmide/shared';
import type { ActiveSnapshot } from '../store/taskState';
import { toProjectRelative } from './fileTree';

export interface WorkspaceRoot {
  path: string;
  label: string;
}

/** The live integration worktree (`seatId === null`) of a task, if present on disk / active. */
export function liveIntegrationWorktree(snapshot: Pick<ActiveSnapshot, 'worktrees'> | null | undefined): WorktreeInfo | null {
  return snapshot?.worktrees.find((w) => w.seatId === null && w.state !== 'removed' && w.state !== 'creating') ?? null;
}

/**
 * Working directory the lead actually edits in: its isolated integration worktree while live, or `task.projectDir`
 * for non-isolated tasks. Never falls back to `task.projectDir` when an isolated task's worktree is unavailable.
 */
export function leadWorkingDir(snapshot: Pick<ActiveSnapshot, 'task' | 'worktrees'> | null | undefined): string | null {
  if (!snapshot) return null;
  if (snapshot.task.isolatedWorktree) {
    return liveIntegrationWorktree(snapshot)?.path ?? null;
  }
  return snapshot.task.projectDir;
}

/**
 * Folders whose files belong to a task. Isolated tasks list their own worktree first and never silently fall back
 * to `主工作区` while unmerged with a missing integration worktree.
 */
export function workspaceRoots(snapshot: Pick<ActiveSnapshot, 'task' | 'seats' | 'worktrees'> | null | undefined): WorkspaceRoot[] {
  if (!snapshot?.task.projectDir) return [];
  const live = snapshot.worktrees.filter((w) => w.state !== 'removed' && w.state !== 'creating');
  const mainRoot: WorkspaceRoot = { path: snapshot.task.projectDir, label: '主工作区' };
  const integration = live.find((w) => w.seatId === null) ?? null;
  const memberRoots = live
    .filter((w) => w.seatId !== null)
    .map((w) => {
      const handle = snapshot.seats.find((s) => s.id === w.seatId)?.handle;
      return { path: w.path, label: `${handle ?? '成员'} 的工作树` };
    });
  if (snapshot.task.isolatedWorktree) {
    if (integration) return [{ path: integration.path, label: '独立工作树' }, ...memberRoots, mainRoot];
    return snapshot.task.status === 'completed' ? [...memberRoots, mainRoot] : memberRoots;
  }
  return [mainRoot, ...(integration ? [{ path: integration.path, label: '集成工作树' }] : []), ...memberRoots];
}

/** The innermost root containing `abs` and the path inside it. A worktree may itself sit under the project folder. */
export function locateInRoots(roots: readonly WorkspaceRoot[], abs: string): { root: string; rel: string } | null {
  let best: { root: string; rel: string } | null = null;
  for (const { path: root } of roots) {
    const rel = toProjectRelative(root, abs);
    if (rel && (!best || rel.length < best.rel.length)) best = { root, rel };
  }
  return best;
}
