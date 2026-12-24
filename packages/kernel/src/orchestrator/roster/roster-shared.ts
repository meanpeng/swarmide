import type { ExperienceService } from '../../experience/service';
import type { TerminalManager } from '../../terminal/manager';
import type { AssignmentFlow } from '../assignments/assignment-flow';
import type { SteerRequests } from '../mailbox/steer-requests';
import type { BackgroundChecks } from '../checks/background-checks';
import type { AbsPath, EngineSessionId, MemberRoleCategory, RoleCategory, Seat, SeatId, StaffingRow, TaskId } from '@swarmide/shared';
import { emptyCharter } from '../../db/store';
import { KernelError } from '../../errors';
import { KeyedMutex } from '../../util/emitter';
import { newId } from '../../util/ids';
import { defaultMemberRoleCategory, roleCategoryOf } from '../../util/role-category';
import { findInvalidAllowlistPattern } from '../shell-safety';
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
    revokeTaskMcp(taskId: TaskId): void;
    revokeSeatMcp(seatId: SeatId): void;
  };
  readonly assignments: Pick<AssignmentFlow, 'isAssigning' | 'reconcileEscalations' | 'runSeatExclusive'>;
  readonly checks: BackgroundChecks;
  readonly steer: SteerRequests;
  readonly terminals: Pick<TerminalManager, 'closeTask' | 'closeSeat'>;
  readonly experience: Pick<ExperienceService, 'publishMemberRename'>;
  readonly rewinding: Set<TaskId>;
}

export const IDLE_ROSTER_CLEARED = 'idle_roster_cleared';
export const OPEN_ASSIGNMENT_STATES = new Set(['working', 'verifying', 'in_review', 'changes_requested', 'arbitrating', 'needs_user']);

export const rosterKey = (projectDir: AbsPath, handle: string): string => `${projectDir}\u0000${handle}`;

export const resolveCheckTargets = (handles: string[], idByHandle: Map<string, SeatId>, selfId: SeatId): SeatId[] => [
  ...new Set(handles.map((h) => idByHandle.get(h)).filter((id): id is SeatId => Boolean(id) && id !== selfId)),
];

export function assertValidAutoApproveCommands(patterns: readonly string[], label = 'autoApproveCommands'): void {
  const bad = findInvalidAllowlistPattern(patterns);
  if (bad !== null) {
    throw new KernelError(
      'bad_request',
      `${label} 包含无效的命令白名单规则「${bad}」；仅支持显式语法：完整命令 "=命令" 或参数前缀 "命令 *"`,
    );
  }
}

export function makeSeat(
  p: Pick<Seat, 'taskId' | 'handle' | 'role' | 'charter' | 'model' | 'permission' | 'access' | 'lifecycle' | 'createdAt'> & {
    id?: SeatId;
    ephemeral?: boolean;
    roleCategory?: RoleCategory;
  },
): Seat {
  return {
    id: p.id ?? (newId('seat') as SeatId),
    taskId: p.taskId,
    handle: p.handle,
    role: p.role,
    roleCategory: roleCategoryOf(p),
    charter: p.charter,
    model: p.model,
    permission: p.permission,
    access: p.access,
    ephemeral: Boolean(p.ephemeral),
    lifecycle: p.lifecycle,
    runtime: 'idle',
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: p.createdAt,
    dismissedAt: null,
  };
}

export function normalizeStaffingRow(r: StaffingRow): StaffingRow & { roleCategory: MemberRoleCategory } {
  const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  const access = r.access === 'write' ? 'write' : 'read';
  return {
    handle: String(r.handle ?? '').trim(),
    roleCategory: r.roleCategory ?? defaultMemberRoleCategory(access),
    charter: {
      ...emptyCharter(),
      ...(r.charter ?? {}),
      responsibility: String(r.charter?.responsibility ?? '').trim(),
      deliverables: arr(r.charter?.deliverables),
      ownedPaths: arr(r.charter?.ownedPaths),
      forbidden: arr(r.charter?.forbidden),
      autoApproveCommands: arr(r.charter?.autoApproveCommands).map((s) => s.trim()),
    },
    model: { backend: r.model.backend, modelId: String(r.model.modelId ?? '').trim(), effort: r.model.effort ?? null },
    access,
    checks: arr(r.checks),
    ...(r.ephemeral ? { ephemeral: true } : {}),
  };
}

export class RosterState {
  readonly rosterLocks = new KeyedMutex();
  readonly hiringClaims = new Set<string>();
  readonly retiring = new Set<SeatId>();

  isHandleClaimed(projectDir: AbsPath, handle: string): boolean {
    return this.hiringClaims.has(rosterKey(projectDir, handle));
  }

  withRosterLock<T>(projectDir: AbsPath, handle: string, fn: () => Promise<T>): Promise<T> {
    return this.rosterLocks.run(rosterKey(projectDir, handle), fn);
  }
}
