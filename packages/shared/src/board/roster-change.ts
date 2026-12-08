import type { BoardSeq, EpochMs, ModelRef, PermissionProfile, SeatId, TaskId } from '../core';
import type { SeatCharter } from '../seat';
import type { DecisionOwner } from './gate-state';

export interface RosterChangePatchSpec {
  charter?: Partial<SeatCharter>;
  permission?: PermissionProfile;
  checks?: string[];
  checkSeatIds?: SeatId[];
  model?: ModelRef;
  ephemeral?: false;
}

export interface RosterChangeSeatSnapshot {
  ephemeral: boolean;
  permission: PermissionProfile;
  model: ModelRef;
  responsibility: string;
  ownedPaths: string[];
  forbidden: string[];
  checks: string[];
}

export interface RosterChangePlanItem {
  kind: 'patch' | 'dismiss';
  seatId: SeatId;
  handle: string;
  ephemeral: boolean;
  scope: 'task' | 'workspace';
  patch?: RosterChangePatchSpec;
  dismiss?: {
    discardUnmergedWork: boolean;
    mergeIntoSeatId?: SeatId;
    mergeIntoHandle?: string;
  };
  changesSummary: string[];
  affectedTasks: Array<{ taskId: TaskId; title: string; idleCopy: boolean; seatId?: SeatId }>;
  experienceCount?: number;
  before: RosterChangeSeatSnapshot;
  after?: RosterChangeSeatSnapshot;
}

export interface RosterChangeGatePayload extends DecisionOwner {
  type: 'roster_change';
  /** 桌面成员变更卡片仍识别 applying。内核在事务中直接写入最终状态。 */
  status: 'pending' | 'applying' | 'approved' | 'rejected' | 'superseded';
  rationale: string;
  seatIds: SeatId[];
  items: RosterChangePlanItem[];
  resolution?: string;
  decidedAt?: EpochMs;
  receiptSeq?: BoardSeq;
  auditSeq?: BoardSeq;
}

export interface SeatRevisedItem {
  seatId: SeatId;
  handle: string;
  kind: 'patch' | 'dismiss';
  scope: 'task' | 'workspace';
  summary: string[];
  promoted?: boolean;
  mergeIntoHandle?: string;
  migratedExperiences?: number;
  deduplicatedExperiences?: number;
  before: RosterChangeSeatSnapshot;
  after?: RosterChangeSeatSnapshot;
}

export interface SeatRevisedPayload {
  type: 'seat_revised';
  gateSeq: BoardSeq | null;
  rationale: string;
  items: SeatRevisedItem[];
  totalMigratedExperiences: number;
  totalDeduplicatedExperiences: number;
}
