import type {
  AbsPath, MemberId, BoardSeq, EngineSessionId, Seat, SeatId, StaffingRow, TaskId, TaskSnapshot,
} from '@swarmide/shared';
import { emptyCharter } from '../db/store';
import type { RosterSync } from '../roster/roster';
import { KeyedMutex } from '../util/emitter';
import { newId } from '../util/ids';
import type { DecisionGates } from './gates';
import type { TurnStream } from './turn-stream';
import type { WorktreeFlow } from './worktree-flow';

export interface RosterServiceDeps {
  readonly turns: TurnStream;
  readonly gates: DecisionGates;
  readonly wtFlow: WorktreeFlow;
  readonly roster: RosterSync;
  readonly sessions: {
    closeSession(sessionId: EngineSessionId): Promise<void>;
    dropSeatSession(seat: Seat): Promise<void>;
    hasActiveContextAction(seatId: SeatId): boolean;
    hasOpeningSession(seatId: SeatId): boolean;
    reconcileDeadSessions(now: number): void;
    revokeTaskMcp(taskId: TaskId): void;
    revokeSeatMcp(seatId: SeatId): void;
  };
  isAssigning(seatId: SeatId): boolean;
  hasReviewCheckForSeat(taskId: TaskId, seatId: SeatId): boolean;
  cancelReviewChecks(taskId: TaskId, checkerId?: SeatId): Promise<void>;
  clearSteerLock(seatId: SeatId): void;
  reconcileEscalations(taskId: TaskId): BoardSeq[];
  getTaskSnapshot(taskId: TaskId): TaskSnapshot;
  touchSeatPlans?(taskId: TaskId): void;
  /** Stop terminals of a task (or one seat) before their worktree directories are removed. */
  closeTerminals(taskId: TaskId, seatId?: SeatId): Promise<void>;
  publishMemberRename(dirs: AbsPath[], handle: string, taskId: TaskId): Promise<string | null>;
  mergeSeatExperiencesInTx(projectDir: AbsPath, sourceId: MemberId, targetId: MemberId, targetHandle: string, now: number, repoKey: string | null): { migrated: number; deduplicated: number; dirs: AbsPath[] };
  publishSeatMerge(dirs: readonly AbsPath[], sourceHandle: string, targetHandle: string, taskId: TaskId | null): Promise<void>;
  countSeatExperiences(memberId: MemberId): number;
}

export const IDLE_ROSTER_CLEARED = 'idle_roster_cleared';
export const OPEN_ASSIGNMENT_STATES = new Set(['briefed', 'working', 'in_review', 'changes_requested', 'escalated']);

export const rosterKey = (projectDir: AbsPath, handle: string): string => `${projectDir}\u0000${handle}`;

export const resolveCheckTargets = (handles: string[], idByHandle: Map<string, SeatId>, selfId: SeatId): SeatId[] =>
  [...new Set(handles.map((h) => idByHandle.get(h)).filter((id): id is SeatId => Boolean(id) && id !== selfId))];

export function makeSeat(
  p: Pick<Seat, 'taskId' | 'handle' | 'role' | 'charter' | 'model' | 'permission' | 'access' | 'lifecycle' | 'candidateId' | 'createdAt'> & { id?: SeatId; ephemeral?: boolean },
): Seat {
  return {
    id: p.id ?? (newId('seat') as SeatId),
    taskId: p.taskId, handle: p.handle, role: p.role, charter: p.charter, model: p.model,
    permission: p.permission, access: p.access, ephemeral: Boolean(p.ephemeral), lifecycle: p.lifecycle, runtime: 'idle',
    checks: [], candidateId: p.candidateId, currentSessionId: null, worktree: null,
    lastReadSeq: null, statusReason: null, createdAt: p.createdAt, dismissedAt: null,
  };
}

export function normalizeStaffingRow(r: StaffingRow): StaffingRow {
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const access = r.access === 'write' ? 'write' : 'read';
  return {
    handle: String(r.handle ?? '').trim(),
    charter: { ...emptyCharter(), ...(r.charter ?? {}), responsibility: String(r.charter?.responsibility ?? '').trim(), deliverables: arr(r.charter?.deliverables), ownedPaths: arr(r.charter?.ownedPaths), forbidden: arr(r.charter?.forbidden), autoApproveCommands: arr(r.charter?.autoApproveCommands) },
    model: { backend: r.model.backend, modelId: String(r.model.modelId ?? '').trim(), effort: r.model.effort ?? null },
    permission: access === 'read' ? 'read_only' : r.permission, access, checks: arr(r.checks), candidateId: r.candidateId ?? null,
    ...(r.ephemeral ? { ephemeral: true } : {}),
  };
}

export class RosterState {
  readonly rosterLocks = new KeyedMutex();
  readonly hiringClaims = new Set<string>();
  readonly retiring = new Set<SeatId>();

  isRetiring(seatId: SeatId): boolean { return this.retiring.has(seatId); }
  isHandleClaimed(projectDir: AbsPath, handle: string): boolean { return this.hiringClaims.has(rosterKey(projectDir, handle)); }

  withRosterLock<T>(projectDir: AbsPath, handle: string, fn: () => Promise<T>): Promise<T> {
    return this.rosterLocks.run(rosterKey(projectDir, handle), fn);
  }

  withRosterLocks<T>(projectDir: AbsPath | null, taskId: TaskId, handles: Iterable<string>, fn: () => Promise<T>): Promise<T> {
    const keys = projectDir
      ? [...new Set([...handles].filter(Boolean))].sort().map((h) => rosterKey(projectDir, h))
      : [`task\u0000${taskId}`];
    if (keys.length === 0) keys.push(projectDir ? rosterKey(projectDir, '') : `task\u0000${taskId}`);
    const runAt = (idx: number): Promise<T> =>
      idx >= keys.length ? fn() : this.rosterLocks.run(keys[idx]!, () => runAt(idx + 1));
    return runAt(0);
  }
}
