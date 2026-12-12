import type { BackendKind, BoardSeq, EngineSessionId, EpochMs, SeatId, TaskId, TurnId } from './core';

export interface TurnStepIdentity {
  /** Kernel-assigned stable item ID (`${kernelTurnId}:${seq}`) across live stream and persisted segments. */
  itemId?: string;
}

export interface TurnStepTiming {
  startedAt?: EpochMs;
  endedAt?: EpochMs;
}

export type TurnStep =
  | ({ kind: 'thought'; text: string } & TurnStepIdentity & TurnStepTiming)
  | ({ kind: 'text'; text: string } & TurnStepIdentity & TurnStepTiming)
  | ({
      kind: 'tool';
      toolCallId: string;
      name: string;
      toolKind: string;
      title: string;
      status: string;
      input?: unknown;
      output?: string;
      error?: string;
    } & TurnStepIdentity &
      TurnStepTiming);

export function isRunningToolStatus(status: string): boolean {
  return status === 'pending' || status === 'awaiting_approval' || status === 'in_progress';
}

export function finalizeToolSteps(steps: TurnStep[]): TurnStep[] {
  return steps.map((step) => (step.kind === 'tool' && isRunningToolStatus(step.status) ? { ...step, status: 'unconfirmed' } : step));
}

export interface ActiveTurnSnapshot {
  kernelTurnId?: string;
  taskId: TaskId;
  seatId: SeatId;
  backend: BackendKind;
  sessionId: EngineSessionId | null;
  turnId: TurnId | null;
  deliveredSeqs: BoardSeq[];
  steps: TurnStep[];
  startedAt: EpochMs;
  updatedAt: EpochMs;
}

export interface TurnWorkCounts {
  read: number;
  edit: number;
  shell: number;
  other: number;
  failed: number;
  thought: boolean;
}

/** Positions in the message body and the step array for this board event. */
export type TurnMessagePart =
  | { kind: 'text'; from: number; to: number }
  | { kind: 'work'; from: number; to: number; counts: TurnWorkCounts; startedAt?: number; endedAt?: number };

export type PersistedTurnStep = TurnStep & { boardSeq: BoardSeq };

export interface TurnCheckpointMarker {
  key: string;
  scope?: 'task' | 'seat';
  contextBeforeSeq: BoardSeq;
  before: boolean;
  after: boolean;
}
