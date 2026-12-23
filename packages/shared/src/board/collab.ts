/**
 * Contract v5 · collaboration payloads (handoff / review_request / review_verdict / report_done).
 * Assignment handoffs carry an assignment id. Direct member handoffs only identify their recipient.
 */
import type { AssignmentId, SeatId } from '../core';
import type { AssignmentNeeds, AssignmentState, ReviewBlocker } from '../assignment';
import type { DeliveryPreflightResult } from '../delivery';
import type { KernelTurnId, Placement } from './common';

type AsgPlacement = Placement<{ assignment: AssignmentId }>;

export interface WorktreeSyncResult {
  status: string;
  conflictFiles: string[];
  reason: string | null;
}

/** A bounded sample of repository-relative paths and the size of the eligible set. */
export interface ContextPaths {
  paths: string[];
  total: number;
}

export type HandoffPayload =
  | (Placement<{ task: true } | { turn: KernelTurnId }> & {
      type: 'handoff';
      seatId: SeatId;
    })
  | (Placement<{ task: true } | { assignment: AssignmentId }> & {
      /** Kernel-run delivery checks did not clear a candidate; it goes back to its author, not to reviewers. */
      type: 'delivery_preflight_failed';
      /** Null when the submission was not yet linked to an assignment. */
      assignmentId: AssignmentId | null;
      deliverySha: string;
      authorSeatId: SeatId;
      /** `stale`: the candidate, its assignment or the configured checks changed while the checks ran. */
      reason: 'failed' | 'stale';
      preflight: DeliveryPreflightResult[];
    })
  | (AsgPlacement &
      (
        | {
            type: 'assign';
            assignmentId: AssignmentId;
            title: string;
            seatId: SeatId;
            checkerSeatIds: SeatId[];
            worktreeSync: WorktreeSyncResult | null;
            verificationAvailable: boolean;
            ownedPaths?: ContextPaths;
            baseSha?: string;
            /** Capabilities granted to the author's sandbox while this assignment is open. */
            needs?: AssignmentNeeds;
          }
        | {
            /** After a model switch: resume unfinished work on this assignment. */
            type: 'work_resume';
            assignmentId: AssignmentId;
            round: number;
            state: AssignmentState;
            worktreeDirty?: boolean;
            worktreeFiles?: string[];
          }
        | {
            /** After a model switch: resume a pending review round. */
            type: 'review_resume';
            assignmentId: AssignmentId;
            round: number;
            deliverySha: string | null;
          }
        | {
            type: 'review_round_feedback';
            assignmentId: AssignmentId;
            title: string;
            round: number;
            deliverySha: string | null;
            blockers: ReviewBlocker[];
            suggestions: string[];
          }
      ));

export interface ReviewRequestPayload extends AsgPlacement {
  type: 'review_request';
  assignmentId: AssignmentId;
  title: string;
  round: number;
  deliverySha: string | null;
  previousDeliverySha: string | null;
  diffStat: string;
  preflight?: DeliveryPreflightResult[];
  baseSha?: string;
  changedPaths?: ContextPaths;
  checkerHandles?: string[];
}

export interface ReviewVerdictPayload extends AsgPlacement {
  type: 'review_verdict';
  assignmentId: AssignmentId;
  title: string;
  checkerSeatId: SeatId;
  round: number;
  reviewedSha: string;
  verdict: 'approve' | 'changes_requested';
  autoDemotedCount?: number;
  blockers: ReviewBlocker[];
  suggestions: string[];
}

export interface ReportDonePayload extends Placement<{ task: true } | { assignment: AssignmentId }> {
  type: 'report_done';
  summary: string;
  committedSha: string | null;
  assignmentId?: AssignmentId;
}
