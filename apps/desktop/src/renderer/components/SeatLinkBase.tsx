import type { ReactNode } from 'react';
import type { SeatId } from '@swarmide/shared';
import { useSwarmSelector } from '../store/SwarmContext';
import { LinkBaseDirContext } from './MarkdownContent';

/** Relative file links written by a member point into that member's worktree while it exists, not into the project folder. */
export function SeatLinkBase({ seatId, children }: { seatId: SeatId | null; children: ReactNode }) {
  const dir = useSwarmSelector((s) =>
    seatId
      ? (s.snapshot?.worktrees.find((w) => w.seatId === seatId && w.state !== 'removed' && w.state !== 'creating')?.path ?? null)
      : null,
  );
  return dir ? <LinkBaseDirContext.Provider value={dir}>{children}</LinkBaseDirContext.Provider> : <>{children}</>;
}
