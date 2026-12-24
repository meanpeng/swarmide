import type { ReactNode } from 'react';
import type { SeatId } from '@swarmide/shared';
import { liveIntegrationWorktree } from '../lib/workspaceRoots';
import { useSwarmSelector } from '../store/SwarmContext';
import { LinkBaseDirContext } from './MarkdownContent';

/** Relative file links written by a seat point into its own worktree (or the integration worktree for an isolated lead). */
export function SeatLinkBase({ seatId, children }: { seatId: SeatId | null; children: ReactNode }) {
  const dir = useSwarmSelector((s) => {
    if (!seatId || !s.snapshot) return null;
    const memberWt = s.snapshot.worktrees.find((w) => w.seatId === seatId && w.state !== 'removed' && w.state !== 'creating');
    if (memberWt) return memberWt.path;
    if (s.snapshot.task.isolatedWorktree && seatId === s.snapshot.task.leadSeatId) {
      return liveIntegrationWorktree(s.snapshot)?.path ?? null;
    }
    return null;
  });
  return dir ? <LinkBaseDirContext.Provider value={dir}>{children}</LinkBaseDirContext.Provider> : <>{children}</>;
}
