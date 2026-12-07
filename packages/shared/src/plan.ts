import type { BackendKind, EpochMs, SeatId } from './core';

export type PlanStatus = 'pending' | 'in_progress' | 'completed';

export interface PlanEntry {
  content: string;
  status: PlanStatus;
}

export type PlanMemberState = 'running' | 'done' | 'pending';

export interface PlanStepMember {
  seatId: SeatId | null;
  label: string;
  state: PlanMemberState;
}

export interface PlanStepView {
  key: string;
  title: string;
  status: PlanStatus;
  startedAt: EpochMs | null;
  completedAt: EpochMs | null;
  members?: PlanStepMember[];
}

export interface SeatPlanView {
  seatId: SeatId;
  backend: BackendKind;
  steps: PlanStepView[];
  updatedAt: EpochMs;
  stale: boolean;
}

export function currentStepIndex(steps: readonly PlanStepView[]): number {
  if (steps.length === 0) return -1;
  const inProgress = steps.findIndex((s) => s.status === 'in_progress');
  if (inProgress >= 0) return inProgress;
  const pending = steps.findIndex((s) => s.status === 'pending');
  if (pending >= 0) return pending;
  return steps.length - 1;
}

const SHORT_TITLE_MAX = 16;
const TITLE_SPLIT_RE = /[:：]|——|—|–|--|\s+-\s+/;

export function shortStepTitle(title: string): string {
  const clean = title.trim().replace(/\s+/g, ' ');
  if (!clean) return '';
  const match = TITLE_SPLIT_RE.exec(clean);
  const head = match && match.index > 0 ? clean.slice(0, match.index).trim() : clean;
  const base = head || clean;
  return base.length <= SHORT_TITLE_MAX ? base : `${base.slice(0, SHORT_TITLE_MAX - 1)}…`;
}
