/**
 * Contract v5 · every `kind: 'system'` board payload, as a tagged union.
 * Each member carries `Placement` (anchor / links / severity) so the UI never infers importance or position from `body`.
 * Field shapes mirror what the kernel writes today; the six body-only writes and `seat_plan` are resolved as noted.
 */
import type { AssignmentId, BoardSeq, SeatId, TaskId } from '../core';
import type { AutoApprovalSummaryPayload } from '../domain';
import type { ExperienceRecalledEventPayload, ExperienceSystemEventPayload } from '../experience';
import type { ReviewCheckResult, ReviewCheckResultPayload } from '../delivery';
import type { AskUserAnswerPayload, SeatRevisedPayload } from '../payloads';
import type { CheckpointPhase, ReviewEscalationDecisionPayload } from '../decisions';
import type { FieldRecordAutoConfirmedPayload } from '../talent';
import type { Anchor, KernelTurnId, Placement } from './common';

type Sys<T extends string, A extends Anchor, Body = unknown> = { type: T } & Placement<A> & Body;
type From<P extends { type: string }> = Omit<P, 'type'>;
type TurnA = { turn: KernelTurnId };
type AsgA = { assignment: AssignmentId };
type GateA = { gate: BoardSeq };
type TaskA = { task: true };

export type SystemPayload =
  // ── turn-scoped bookkeeping (counted on the turn's process row) ──
  | Sys<'experience_recalled', TurnA, From<ExperienceRecalledEventPayload>>
  | Sys<'experience_recorded', TurnA | TaskA, From<ExperienceSystemEventPayload>>
  | Sys<'auto_approval_summary', TurnA, From<AutoApprovalSummaryPayload>>
  | Sys<'field_record_auto_confirmed', TaskA, From<FieldRecordAutoConfirmedPayload>>
  // ── assignment lifecycle ──
  | Sys<'delivery_check_prepared', AsgA, { assignmentId: AssignmentId; round: number; baseSha: string; deliverySha: string; worktree: string }>
  | Sys<'review_check_result', AsgA, From<ReviewCheckResultPayload>>
  | Sys<'review_arbitration', AsgA, { assignmentId: AssignmentId; round: number; reviewedSha: string; demotedCount: number; remainingBlockers: number; nextState: string; rationale: string }>
  | Sys<'integration_conflict', AsgA, { seatId: SeatId; assignmentId: AssignmentId; conflictFiles: string[] }>
  // ── gate receipts ──
  | Sys<'review_escalation_decision', GateA, From<ReviewEscalationDecisionPayload>>
  | Sys<'staffing_decision', GateA, { proposalSeq: BoardSeq; decision: 'approve' | 'reject'; seatIds?: SeatId[] }>
  | Sys<'roster_change_decision', GateA, { gateSeq: BoardSeq; decision: 'approve' | 'reject' | 'superseded'; reason?: string; auditSeq?: BoardSeq }>
  | Sys<'quota_blocked_decision', GateA, { gateSeq: BoardSeq; seatId: SeatId; decision: 'wait' }>
  | Sys<'ask_user_answer', GateA, From<AskUserAnswerPayload>>
  | Sys<'ask_user_cancelled', GateA, { gateSeq: BoardSeq; askerSeatId: SeatId }>
  // ── task-level facts ──
  | Sys<'integration_check_result', TaskA, { targetHead: string; candidateSha: string; scripts: string[]; results: ReviewCheckResult[] }>
  | Sys<'merge_applied', TaskA, { mergedSha: string; candidateSha: string }>
  | Sys<'merge_needs_reconcile', TaskA, { intentId: string; targetRef: string; expectedTargetHead: string; candidateSha: string; currentHead: string | null; stashSha: string | null }>
  | Sys<'checkpoint_rollback', TaskA, { seatId: SeatId; contextBeforeSeq: BoardSeq; recoveryRef: string | null; seatIds?: SeatId[]; recoveryRefs?: { seatId: SeatId | null; ref: string }[]; dismissalFailures?: SeatId[] }>
  | Sys<'checkpoint_fork', TaskA, { sourceTaskId: TaskId; sourceTurnSeq: BoardSeq; seatId: SeatId; phase: CheckpointPhase; contextBeforeSeq: number; isolatedWorktree?: boolean }>
  | Sys<'seat_revised', TaskA, From<SeatRevisedPayload>>
  | Sys<'seat_renamed', TaskA, { seatId: SeatId; oldHandle: string; newHandle: string; migratedExperiences: number; renamedSeatIds: SeatId[] }>
  | Sys<'request_staff', TaskA, { reason: string; suggestedRole: string | null }>
  | Sys<'context_reset', TaskA, { seatId: SeatId; requestedBy: 'lead' | 'user'; previousSessionId: string | null }>
  | Sys<'member_failure', TaskA, { seatId: SeatId; reason: string }>
  | Sys<'stall', TaskA, { stage: 1; pendingWork: string }>
  // ── previously body-only writes; payloads added in contract v5 stage 2A-6 ──
  | Sys<'foreign_commit', TurnA | TaskA, { seatId: SeatId; from: string; to: string }>          // turn-runner.ts
  | Sys<'context_compact_requested', TaskA, { seatId: SeatId; mode: 'native' | 'summary_relay'; hadSession: boolean }> // session-pool.ts
  | Sys<'lead_full_access_handover', TaskA, { movedGateSeqs: BoardSeq[]; collaborationPaused: boolean; leadRunning: boolean }> // gates.ts
  | Sys<'quota_retry_failed', GateA, { gateSeq: BoardSeq; seatId: SeatId; error: string }>        // gates.ts
  | Sys<'workspace_member_dismissed', TaskA, { seatId: SeatId; handle: string; sourceTaskId: TaskId; reason: string }> // workspace-roster-sync.ts
  | Sys<'workspace_member_revised', TaskA, { handle: string; sourceTaskId: TaskId; changes: string[]; reason: string }>; // workspace-roster-sync.ts
// `seat_plan` is no longer a board event in v5: plans live in the `seat_plans` table (SeatPlanView projection).

export type SystemPayloadType = SystemPayload['type'];

/** Shape used only by kernel-side builders; UI code reads `SystemPayload`. */
export type SystemPayloadOf<T extends SystemPayloadType> = Extract<SystemPayload, { type: T }>;
