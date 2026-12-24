import type { ApprovalRequest } from '../approval';
import type { QueuedMessage } from '../composer';
import type { Seat, WorktreeInfo } from '../seat';
import type { EngineSession, SeatSessionHint } from '../session';
import type { Task } from '../task';
import type { BoardEvent } from '../board/events';
import type { SeatId, TaskId } from '../core';
import type { ExperienceUpdatedEvent } from '../experience';
import type { QuotaSnapshot } from '../metrics';
import type { EngineEvent, TurnItemEvent } from '../norm-event';
import type { SeatPlanView } from '../plan';
import type { TaskActivityView } from '../views/activity';
import type { AssignmentView } from '../views/assignment';
import type { AttentionItem } from '../views/attention';
import type { TurnSummary } from '../views/turn';
import type { TaskSummary } from '../views/task';
import type { EnvironmentRun } from '../project-env';
import type { TerminalId } from './commands';

export interface RpcEvents {
  'task/updated': { task: Task };
  'seat/updated': { seat: Seat };
  'sessionHint/updated': { taskId: TaskId; seatId: SeatId; hint: SeatSessionHint };
  'session/updated': { session: EngineSession };
  'board/appended': { event: BoardEvent };
  'board/updated': { event: BoardEvent };
  'turn/summary': { taskId: TaskId; summary: TurnSummary };
  'assignment/updated': { taskId: TaskId; assignment: AssignmentView };
  'attention/updated': { taskId: TaskId; items: AttentionItem[] };
  'turn/item': TurnItemEvent;
  'engine/event': { taskId: TaskId; seatId: SeatId; event: EngineEvent };
  'approval/updated': { approval: ApprovalRequest };
  'quota/updated': { snapshot: QuotaSnapshot };
  /** Signal only: the account list carries e-mail addresses, so views fetch it with `codexAccounts/get`. */
  'codexAccounts/updated': Record<string, never>;
  'worktree/updated': { worktree: WorktreeInfo };
  'projectEnv/updated': { run: EnvironmentRun };
  'merge/checkUpdated': { taskId: TaskId };
  'kernel/notice': { level: 'info' | 'warn' | 'error'; message: string; taskId: TaskId | null };
  'queue/updated': { taskId: TaskId; queue: QueuedMessage[] };
  'experience/updated': ExperienceUpdatedEvent;
  'terminal/output': { terminalId: TerminalId; data: string; offset?: number; endOffset?: number };
  'terminal/exit': { terminalId: TerminalId; exitCode: number | null };
  'taskSummary/updated': { taskId: TaskId; summary: TaskSummary | null };
  'idleRoster/updated': { taskId: TaskId; idleSeatIds: SeatId[] };
  'activity/updated': { taskId: TaskId; activity: TaskActivityView };
  'seatPlan/updated': { taskId: TaskId; seatId: SeatId; plan: SeatPlanView | null };
}
