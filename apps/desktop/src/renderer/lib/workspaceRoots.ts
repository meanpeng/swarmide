import type { ActiveSnapshot } from '../store/taskState';
import { toProjectRelative } from './fileTree';

export interface WorkspaceRoot {
  path: string;
  label: string;
}

/** Folders whose files belong to a task: its project first, then the integration and member worktrees that still exist. */
export function workspaceRoots(snapshot: Pick<ActiveSnapshot, 'task' | 'seats' | 'worktrees'> | null | undefined): WorkspaceRoot[] {
  if (!snapshot?.task.projectDir) return [];
  const live = snapshot.worktrees.filter((w) => w.state !== 'removed' && w.state !== 'creating');
  return [
    { path: snapshot.task.projectDir, label: '主工作区' },
    ...live.map((w) => {
      const handle = snapshot.seats.find((s) => s.id === w.seatId)?.handle;
      return { path: w.path, label: w.seatId === null ? '集成工作树' : `${handle ?? '成员'} 的工作树` };
    }),
  ];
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
