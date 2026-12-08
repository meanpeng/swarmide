import type { BoardActor, BoardRecord } from './record';
import type { BoardSeq, EpochMs, TaskId } from '../core';

export type DecisionGateKind = 'staffing_proposal' | 'roster_change' | 'review_escalation' | 'ask_user' | 'quota_blocked';
export const DECISION_GATE_KINDS: readonly DecisionGateKind[] = ['staffing_proposal', 'roster_change', 'review_escalation', 'ask_user', 'quota_blocked'];

export type GateKind = DecisionGateKind | 'merge_preview';
export type GateLane = 'decision' | 'lead';
export type GateOwner = 'user' | 'lead';
export type GateViewStatus = 'pending' | 'approved' | 'rejected' | 'resolved' | 'superseded' | 'cancelled';

export interface GateView {
  taskId: TaskId;
  seq: BoardSeq;
  kind: GateKind;
  lane: GateLane;
  status: GateViewStatus;
  owner: GateOwner;
  title: string;
  payload: unknown;
  receiptSeq?: BoardSeq | null;
  from?: BoardActor;
  fromSnapshot?: BoardRecord['fromSnapshot'];
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface DecisionOwner {
  decisionOwner?: 'lead';
}
