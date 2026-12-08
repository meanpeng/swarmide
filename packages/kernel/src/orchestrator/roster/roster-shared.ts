import type { ExperienceService } from '../../experience/service';
import type { TerminalManager } from '../../terminal/manager';
import type { AssignmentFlow } from '../assignments/assignment-flow';
import type { SteerRequests } from '../mailbox/steer-requests';
import type { BackgroundChecks } from '../checks/background-checks';
import type {
  AbsPath, EngineSessionId, Seat, SeatId, StaffingRow, TaskId,
} from '@swarmide/shared';
import { emptyCharter } from '../../db/store';
import { KeyedMutex } from '../../util/emitter';
import { newId } from '../../util/ids';
import type { DecisionGates } from '../gates';
import type { TurnStream } from '../turns/turn-stream';
import type { WorktreeFlow } from '../worktree-flow';

export interface RosterServiceDeps {
  readonly turns: TurnStream;
  readonly gates: DecisionGates;
  readonly wtFlow: WorktreeFlow;
  readonly sessions: {
    closeSession(sessionId: EngineSessionId): Promise<void>;
    dropSeatSession(seat: Seat): Promise<void>;
    hasActiveContextAction(seatId: SeatId): boolean;
    hasOpeningSession(seatId: SeatId): boolean;
    reconcileDeadSessions(now: number): void;
    revokeTaskMcp(taskId: TaskId): void;
    revokeSeatMcp(seatId: SeatId): void;
  };
  readonly assignments: Pick<AssignmentFlow, 'isAssigning' | 'reconcileEscalations'>;
  readonly checks: BackgroundChecks;
  readonly steer: SteerRequests;
  readonly terminals: Pick<TerminalManager, 'closeTask' | 'closeSeat'>;
  readonly experience: Pick<ExperienceService, 'publishMemberRename' | 'mergeSeatExperiencesInTx' | 'publishSeatMerge' | 'countSeatExperiences'>;
}

export const IDLE_ROSTER_CLEARED = 'idle_roster_cleared';
export const OPEN_ASSIGNMENT_STATES = new Set(['briefed', 'working', 'in_review', 'changes_requested', 'escalated']);

export const rosterKey = (projectDir: AbsPath, handle: string): string => `${projectDir}\u0000${handle}`;

export const resolveCheckTargets = (handles: string[], idByHandle: Map<string, SeatId>, selfId: SeatId): SeatId[] =>
  [...new Set(handles.map((h) => idByHandle.get(h)).filter((id): id is SeatId => Boolean(id) && id !== selfId))];

export function makeSeat(
  p: Pick<Seat, 'taskId' | 'handle' | 'role' | 'charter' | 'model' | 'permission' | 'access' | 'lifecycle' | 'createdAt'> & { id?: SeatId; ephemeral?: boolean },
): Seat {
  return {
    id: p.id ?? (newId('seat') as SeatId),
    taskId: p.taskId, handle: p.handle, role: p.role, charter: p.charter, model: p.model,
    permission: p.permission, access: p.access, ephemeral: Boolean(p.ephemeral), lifecycle: p.lifecycle, runtime: 'idle',
    checks: [], currentSessionId: null, worktree: null,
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
    permission: access === 'read' ? 'read_only' : r.permission, access, checks: arr(r.checks),
    ...(r.ephemeral ? { ephemeral: true } : {}),
  };
}

export class RosterState {
  readonly rosterLocks = new KeyedMutex();
  readonly hiringClaims = new Set<string>();
  readonly retiring = new Set<SeatId>();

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
