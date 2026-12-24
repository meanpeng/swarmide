/**
 * Contract v5 · every `kind: 'system'` board payload, as a tagged union.
 * Each member carries `Placement` (anchor / links / severity) so the UI never infers importance or position from `body`.
 * Field shapes mirror what the kernel writes today; the six body-only writes and `seat_plan` are resolved as noted.
 */
import type { AssignmentId, BackendKind, BoardSeq, SeatId, TaskId } from '../core';
import type { HostInterruptedStatusReason, HostInterruptOrigin, HostResumeBlockReason } from '../host-recovery';
import type { AssignmentState, ReviewBlocker } from '../assignment';
import type { AutoApprovalSummaryPayload } from '../approval';
import type { ExperienceRecalledEventPayload, ExperienceSystemEventPayload } from '../experience';
import type { ReviewCheckResult } from '../delivery';
import type { AskUserAnswerPayload } from './ask-user';
import type { CheckpointPhase, ReviewEscalationDecisionPayload } from '../decisions';
import type { Anchor, KernelTurnId, Placement } from './common';

type Sys<T extends string, A extends Anchor, Body = unknown> = { type: T } & Placement<A> & Body;
type From<P extends { type: string }> = Omit<P, 'type'>;
type TurnA = { turn: KernelTurnId };
type AsgA = { assignment: AssignmentId };
type GateA = { gate: BoardSeq };
type TaskA = { task: true };
export type ArbitrationDecision = 'accept' | 'demote' | 'reopen' | 'reassign' | 'escalate';
/** completed: ran once · denied: lead refused · refused: kernel would not run it (limits, state) · unknown: interrupted by a restart, never re-run. */
export type CommandOutcome = 'completed' | 'denied' | 'refused' | 'unknown';

export type SystemPayload =
  // ── turn-scoped bookkeeping (counted on the turn's process row) ──
  | Sys<'experience_recalled', TurnA, From<ExperienceRecalledEventPayload>>
  | Sys<'experience_recorded', TurnA | TaskA, From<ExperienceSystemEventPayload>>
  | Sys<'auto_approval_summary', TurnA, From<AutoApprovalSummaryPayload>>
  // ── assignment lifecycle ──
  | Sys<'delivery_verification_interrupted', AsgA, { assignmentId: AssignmentId }>
  | Sys<'delivery_verification_started', AsgA, { assignmentId: AssignmentId; deliverySha: string; previousDeliverySha: string | null }>
  | Sys<'integration_conflict', AsgA, { seatId: SeatId; assignmentId: AssignmentId; conflictFiles: string[] }>
  // ── gate receipts ──
  | Sys<'review_escalation_decision', GateA, From<ReviewEscalationDecisionPayload>>
  // ── lead arbitration (plan C §4) ──
  | Sys<
      'arbitration_pending',
      AsgA,
      {
        assignmentId: AssignmentId;
        authorSeatId: SeatId;
        round: number;
        reviewedSha: string | null;
        cause: 'round_limit' | 'dispute' | 'check_failures';
        blockers: ReviewBlocker[];
        suggestions: string[];
      }
    >
  | Sys<
      'arbitration_decision',
      AsgA,
      {
        assignmentId: AssignmentId;
        round: number;
        reviewedSha: string | null;
        decision: ArbitrationDecision;
        rationale: string;
        nextState: AssignmentState;
        reopenCount: number;
        demotedCount?: number;
        remainingBlockers?: number;
        newAssignmentId?: AssignmentId;
      }
    >
  | Sys<'assignment_cancelled', AsgA, { assignmentId: AssignmentId; seatId: SeatId; reason: string }>
  | Sys<'assignment_checkers_bound', AsgA, { assignmentId: AssignmentId; seatId: SeatId; checkerSeatIds: SeatId[] }>
  | Sys<'arbitration_overdue', AsgA, { assignmentId: AssignmentId; nudge: number; nextState: AssignmentState }>
  | Sys<'staffing_decision', GateA, { proposalSeq: BoardSeq; decision: 'approve' | 'reject'; seatIds?: SeatId[] }>
  | Sys<'quota_blocked_decision', GateA, { gateSeq: BoardSeq; seatId: SeatId; decision: 'wait' }>
  | Sys<'ask_user_answer', GateA, From<AskUserAnswerPayload>>
  | Sys<'ask_user_cancelled', GateA, { gateSeq: BoardSeq; askerSeatId: SeatId }>
  // ── task-level facts ──
  | Sys<
      'integration_check_result',
      TaskA,
      { assignmentId?: AssignmentId; targetHead: string; candidateSha: string; scripts: string[]; results: ReviewCheckResult[] }
    >
  | Sys<'merge_applied', TaskA, { mergedSha: string; candidateSha: string }>
  | Sys<
      'merge_needs_reconcile',
      TaskA,
      {
        intentId: string;
        targetRef: string;
        expectedTargetHead: string;
        candidateSha: string;
        currentHead: string | null;
        stashSha: string | null;
      }
    >
  | Sys<
      'checkpoint_rollback',
      TaskA,
      {
        seatId: SeatId;
        contextBeforeSeq: BoardSeq;
        recoveryRef: string | null;
        seatIds?: SeatId[];
        recoveryRefs?: { seatId: SeatId | null; ref: string }[];
        dismissalFailures?: SeatId[];
      }
    >
  | Sys<
      'checkpoint_fork',
      TaskA,
      {
        sourceTaskId: TaskId;
        sourceTurnSeq: BoardSeq;
        seatId: SeatId;
        phase: CheckpointPhase;
        contextBeforeSeq: number;
        isolatedWorktree?: boolean;
      }
    >
  | Sys<'isolated_worktree', TaskA, { branch: string; targetBranch: string | null; baseSha: string }>
  | Sys<
      'isolated_worktree_rebuilt',
      TaskA,
      {
        reason: 'after_merge' | 'branch_recovered' | 'unarchive_rebuilt';
        branch: string;
        targetBranch: string | null;
        baseSha: string;
      }
    >
  | Sys<'seat_renamed', TaskA, { seatId: SeatId; oldHandle: string; newHandle: string; renamedSeatIds: SeatId[] }>
  | Sys<'context_reset', TaskA, { seatId: SeatId; requestedBy: 'lead' | 'user'; previousSessionId: string | null }>
  | Sys<
      'member_stopped',
      TaskA,
      { seatId: SeatId; assignmentIds: AssignmentId[]; stopReason: string; reason: string | null; pendingCommandRequests: number }
    >
  // ── member command requests (plan C §8; command-requests.ts) ──
  | Sys<
      'command_request',
      AsgA,
      {
        requestId: string;
        seatId: SeatId;
        assignmentId: AssignmentId;
        command: string;
        cwd: string;
        reason: string;
        review: { minScore: number | null; scores: Record<string, number> | null; note: string };
      }
    >
  | Sys<
      'command_claim',
      AsgA,
      {
        requestId: string;
        requestSeq: BoardSeq;
        seatId: SeatId;
        assignmentId: AssignmentId;
        approverSeatId: SeatId;
        network: boolean;
        reason: string;
      }
    >
  | Sys<
      'command_response',
      AsgA,
      {
        requestId: string;
        requestSeq: BoardSeq;
        seatId: SeatId;
        assignmentId: AssignmentId;
        approverSeatId: SeatId;
        decision: 'allow' | 'deny';
        outcome: CommandOutcome;
        network: boolean;
        reason: string;
        exitCode: number | null;
        timedOut: boolean;
        output: string;
      }
    >
  | Sys<'stall', TaskA, { stage: 1; pendingWork: string }>
  // ── previously body-only writes; payloads added in contract v5 stage 2A-6 ──
  // ── worktree initialization (worktree-environments.ts); seatId is null for a forked task's lead worktree ──
  | Sys<
      'environment_failed',
      TaskA,
      { seatId: SeatId | null; runId: string; reason: string; exitCode: number | null; durationMs: number; log: string }
    >
  | Sys<'environment_ready', TaskA, { seatId: SeatId | null; runId: string; durationMs: number }>
  | Sys<'foreign_commit', TurnA | TaskA, { seatId: SeatId; from: string; to: string }> // turn-runner.ts
  | Sys<
      'context_compact_requested',
      TaskA,
      { seatId: SeatId; mode: 'native' | 'summary_relay'; hadSession: boolean; previousSessionId: string | null }
    > // session-pool.ts
  | Sys<
      'context_compacted',
      TaskA,
      {
        seatId: SeatId;
        trigger: 'manual' | 'auto';
        /** False when the engine ended the compaction without saying whether it worked. */
        confirmed: boolean;
        preTokens: number | null;
        postTokens: number | null;
        durationMs: number | null;
      }
    > // compactions.ts
  | Sys<'context_compact_failed', TaskA, { seatId: SeatId; trigger: 'manual' | 'auto'; reason: string }> // compactions.ts
  /** A backend's account ran out and the seats go on with another one. Accounts are named by number only. */
  | Sys<'account_switched', TaskA, { backend: BackendKind; fromAccount: number | null; toAccount: number; seatIds: SeatId[] }> // codex-failover.ts
  | Sys<'quota_retry_failed', GateA, { gateSeq: BoardSeq; seatId: SeatId; error: string }> // gates.ts
  | Sys<'workspace_member_dismissed', TaskA, { seatId: SeatId; handle: string; sourceTaskId: TaskId; reason: string }> // workspace-roster-sync.ts
  | Sys<
      'seat_resumed',
      TaskA,
      {
        seatId: SeatId;
        mode: 'auto' | 'manual';
        previousReason: HostInterruptedStatusReason;
        alsoResumingHandles?: string[];
      }
    >
  | Sys<
      'seat_resume_blocked',
      TaskA,
      {
        seatId: SeatId;
        reason: HostResumeBlockReason;
        previousReason: HostInterruptOrigin;
      }
    >;
// `seat_plan` is no longer a board event in v5: plans live in the `seat_plans` table (SeatPlanView projection).

export type SystemPayloadType = SystemPayload['type'];

/** Shape used only by kernel-side builders; UI code reads `SystemPayload`. */
export type SystemPayloadOf<T extends SystemPayloadType> = Extract<SystemPayload, { type: T }>;
