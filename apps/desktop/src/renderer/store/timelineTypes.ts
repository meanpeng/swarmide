import type {
  ActiveTurnSnapshot,
  QueuedMessage,
  TurnStep,
} from '@swarmide/shared';

export type ToolStep = Extract<TurnStep, { kind: 'tool' }>;
export type WorkStep = Exclude<TurnStep, { kind: 'text' }>;

export interface ToolTiming {
  startedAt: number;
  completedAt?: number;
}

export interface InspectedToolTarget {
  tool: ToolStep;
  timing?: ToolTiming;
  seatHandle?: string;
}

export type QueuedMessageItem = QueuedMessage;
export type { ActiveTurnSnapshot };
