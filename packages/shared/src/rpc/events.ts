import type { ApprovalRequest, EngineSession, QueuedMessage, Seat, Task, WorktreeInfo } from '../domain';
import type { BoardEvent } from '../board/events';
import type { SeatId, TaskId } from '../core';
import type { ExperienceUpdatedEvent } from '../experience';
import type { TalentUpdatedEvent } from '../talent';
import type { QuotaSnapshot } from '../metrics';
import type { EngineEvent, TurnItemEvent } from '../norm-event';
import type { SeatPlanView } from '../plan';
import type { AssignmentView } from '../views/assignment';
import type { AttentionItem } from '../views/attention';
import type { TurnSummary } from '../views/turn';
import type { TaskSummary } from '../views/task';
import type { TerminalId } from './commands';

export interface RpcEvents {
  'task/updated': { task: Task };
  'seat/updated': { seat: Seat };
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
  'worktree/updated': { worktree: WorktreeInfo };
  'merge/checkUpdated': { taskId: TaskId };
  'kernel/notice': { level: 'info' | 'warn' | 'error'; message: string; taskId: TaskId | null };
  'queue/updated': { taskId: TaskId; queue: QueuedMessage[] };
  'experience/updated': ExperienceUpdatedEvent;
  'talent/updated': TalentUpdatedEvent;
  'terminal/output': { terminalId: TerminalId; data: string; offset?: number; endOffset?: number };
  'terminal/exit': { terminalId: TerminalId; exitCode: number | null };
  'taskSummary/updated': { taskId: TaskId; summary: TaskSummary | null };
  'idleRoster/updated': { taskId: TaskId; idleSeatIds: SeatId[] };
  'seatPlan/updated': { taskId: TaskId; seatId: SeatId; plan: SeatPlanView | null };
}
