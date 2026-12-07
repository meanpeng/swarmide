import type {
  AbsPath, ApprovalId, AssignmentId, BackendKind, BoardSeq, CandidateId, Effort, EngineSessionId, EpochMs,
  MemberId, ModelRef, PermissionProfile, ProjectId, QueuedMessageId, SeatAccess, SeatId, TaskId, TurnId,
} from './core';
import type { ContextUsage, InputCacheUsage, TokenRate } from './metrics';

export type TaskStatus = 'active' | 'paused' | 'completed' | 'archived';

export interface TaskContract {
  doneCriteria: string[];
  constraints: string[];
  outOfScope: string[];
  integrationChecks?: string[];
  /** Root npm checks that run on each Git delivery before review. */
  deliveryChecks?: string[];
}

export interface Task {
  id: TaskId;
  title: string;
  projectId: ProjectId | null;
  projectDir: AbsPath | null;
  status: TaskStatus;
  contract: TaskContract | null;
  integrationBranch: string | null;
  baseSha: string | null;
  leadSeatId: SeatId;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export type SeatLifecycle = 'proposed' | 'approved' | 'provisioning' | 'failed_provisioning' | 'active' | 'dismissed';
export type SeatRuntime = 'idle' | 'queued' | 'running' | 'awaiting_approval' | 'quota_blocked' | 'interrupted' | 'failed';
export type SeatRole = 'lead' | 'member';

export interface SeatCharter {
  responsibility: string;
  deliverables: string[];
  ownedPaths: string[];
  forbidden: string[];
  autoApproveCommands: string[];
}

export interface Seat {
  memberId?: MemberId | null;
  id: SeatId;
  taskId: TaskId;
  handle: string;
  role: SeatRole;
  charter: SeatCharter;
  model: ModelRef;
  permission: PermissionProfile;
  access: SeatAccess;
  ephemeral?: boolean;
  lifecycle: SeatLifecycle;
  runtime: SeatRuntime;
  checks: SeatId[];
  candidateId: CandidateId | null;
  currentSessionId: EngineSessionId | null;
  worktree: WorktreeInfo | null;
  lastReadSeq: BoardSeq | null;
  statusReason: string | null;
  createdAt: EpochMs;
  dismissedAt: EpochMs | null;
}

export interface MentionCandidate {
  taskId: TaskId;
  seatId: SeatId;
  handle: string;
  backend: BackendKind;
  modelId: string;
  effort: Effort | null;
  runtime: SeatRuntime;
}

export type EngineSessionState = 'starting' | 'ready' | 'closed' | 'crashed';

export interface EngineSession {
  id: EngineSessionId;
  taskId: TaskId;
  seatId: SeatId;
  backend: BackendKind;
  nativeId: string | null;
  model: ModelRef;
  cwd: AbsPath;
  state: EngineSessionState;
  successionReason: 'model_switch' | 'summary_relay' | 'crash_restart' | 'manual_reassign' | null;
  previousSessionId: EngineSessionId | null;
  context: ContextUsage | null;
  rate: TokenRate | null;
  inputCache?: InputCacheUsage | null;
  pid: number | null;
  createdAt: EpochMs;
  closedAt: EpochMs | null;
}

export type BoardEventKind =
  | 'user_message' | 'agent_message' | 'handoff' | 'review_request'
  | 'review_verdict' | 'gate' | 'system';

export type BoardActor = { kind: 'user' } | { kind: 'seat'; seatId: SeatId } | { kind: 'kernel' };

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
    } & TurnStepIdentity & TurnStepTiming);

export function isRunningToolStatus(status: string): boolean {
  return status === 'pending' || status === 'awaiting_approval' || status === 'in_progress';
}

export function finalizeToolSteps(steps: TurnStep[]): TurnStep[] {
  return steps.map((step) => step.kind === 'tool' && isRunningToolStatus(step.status)
    ? { ...step, status: 'unconfirmed' }
    : step);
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

export type FollowUpMode = 'steer' | 'queue';
export type QueueReason = 'requested' | 'steer_unsupported' | 'turn_not_steerable' | 'behind_queue';

export interface QueuedMessage {
  id: QueuedMessageId;
  taskId: TaskId;
  seatId: SeatId;
  route: ComposerRoute;
  clientMessageId: string;
  text: string;
  mentions: DraftMention[];
  focusSeatId: SeatId | null;
  attachments: DraftAttachment[];
  reason: QueueReason;
  rejections: MentionRejection[];
  sendNowAt: EpochMs | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface AgentMessagePayload {
  type?: 'turn_message';
  hasSteps?: boolean;
  parts?: TurnMessagePart[];
  segment?: boolean;
  /** Stable `itemId`s included in this persisted message/segment for exact live-stream deduplication. */
  flushedItemIds?: string[];
  /** Board messages whose delivery started this turn (not ones steered in later). */
  triggerSeqs?: BoardSeq[];
  turnEnd?: {
    stopReason: 'end_turn' | 'interrupted' | 'max_tokens' | 'refusal' | 'error' | 'quota_exhausted';
    durationMs: number | null;
  };
  checkpoint?: TurnCheckpointMarker;
}

export interface TurnWorkCounts {
  read: number; edit: number; shell: number; other: number; failed: number; thought: boolean;
}

/** Positions in the message body and the step array for this board event. */
export type TurnMessagePart =
  | { kind: 'text'; from: number; to: number }
  | { kind: 'work'; from: number; to: number; counts: TurnWorkCounts; startedAt?: number; endedAt?: number };

export type PersistedTurnStep = TurnStep & { boardSeq: BoardSeq };

/**
 * A board row as the kernel stores and reads it; `payload` is whatever the write path stored. Clients never
 * see this type: the RPC wire carries the typed `BoardEvent` union (`board/events.ts`), built by the kernel's
 * board feed projection.
 */
export interface BoardRecord {
  taskId: TaskId;
  seq: BoardSeq;
  kind: BoardEventKind;
  from: BoardActor;
  to: SeatId[];
  body: string;
  refs: BoardSeq[];
  /** Seat identity at send time; `effort` and `segmentId` bind in-flight turns to their actual model segment. */
  fromSnapshot: { handle: string; modelId: string; backend: BackendKind; effort?: Effort | null; segmentId?: string | null } | null;
  payload: unknown;
  turnId: TurnId | null;
  /** Kernel turn this row belongs to, when any. */
  kernelTurnId: string | null;
  createdAt: EpochMs;
}

export type ComposerRoute =
  | { mode: 'direct'; seatId: SeatId }
  | { mode: 'lead'; mentions: SeatId[] }
  | { mode: 'focus'; seatId: SeatId };

export interface DraftMention {
  seatId: SeatId;
  handle: string;
  start: number;
  end: number;
}

export type MentionRejection = {
  seatId: SeatId;
  handle: string;
  reason: 'not_in_task' | 'not_active' | 'dismissed' | 'unknown_seat';
};

export type AssignmentState = 'briefed' | 'working' | 'in_review' | 'changes_requested' | 'accepted' | 'escalated' | 'cancelled';

export interface Assignment {
  id: AssignmentId;
  taskId: TaskId;
  seatId: SeatId;
  /** Required at dispatch (≤ 60 chars); never derived from the brief. */
  title: string;
  brief: string;
  state: AssignmentState;
  reviewRound: number;
  checkerSeatIds: SeatId[];
  deliverySha: string | null;
  createdAt: EpochMs;
  updatedAt: EpochMs;
}

export interface ReviewBlocker {
  file: string;
  line: number | null;
  repro: string;
  why: string;
}

export interface ReviewVerdict {
  assignmentId: AssignmentId;
  taskId: TaskId;
  checkerSeatId: SeatId;
  round: number;
  reviewedSha: string;
  verdict: 'approve' | 'changes_requested';
  blockers: ReviewBlocker[];
  suggestions: string[];
  createdAt: EpochMs;
}

export type ApprovalKind = 'command' | 'file_change' | 'mcp_tool' | 'permission_escalation' | 'other';
export type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired' | 'cancelled';

export interface ApprovalRequest {
  id: ApprovalId;
  taskId: TaskId;
  seatId: SeatId;
  sessionId: EngineSessionId;
  backend: BackendKind;
  nativeRequestId: string;
  kind: ApprovalKind;
  title: string;
  command: string | null;
  paths: string[];
  cwd: AbsPath | null;
  rawInput: unknown;
  hardGate: boolean;
  state: ApprovalState;
  decidedBy: 'user' | 'policy' | null;
  createdAt: EpochMs;
  decidedAt: EpochMs | null;
  sessionPattern?: string | null;
  sessionDisabledReason?: string | null;
  sandboxEscape?: boolean;
  networkEgress?: boolean;
}

export interface AutoApprovalSummaryPayload {
  type: 'auto_approval_summary';
  seatId: SeatId;
  handle: string;
  sandboxTotal: number;
  policyTotal: number;
  sandbox: { command: string }[];
  policy: { command: string | null; title: string; reason: string }[];
}

export type DecisionGateKind = 'staffing_proposal' | 'roster_change' | 'review_escalation' | 'ask_user' | 'quota_blocked';
export const DECISION_GATE_KINDS: readonly DecisionGateKind[] = ['staffing_proposal', 'roster_change', 'review_escalation', 'ask_user', 'quota_blocked'];

export type TalentGateKind = 'field_record_batch' | 'profile_update_proposal';
export const TALENT_GATE_KINDS: readonly TalentGateKind[] = ['field_record_batch', 'profile_update_proposal'];

export type GateKind = DecisionGateKind | TalentGateKind | 'field_record' | 'merge_preview';
export type GateLane = 'decision' | 'talent' | 'lead';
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

export interface ResumableSessionHint {
  sessionId: EngineSessionId;
  nativeId: string | null;
  backend: BackendKind;
  model: ModelRef;
  state: EngineSessionState;
  createdAt: EpochMs;
}

export interface SeatSessionHint {
  /** Authoritative active or resumable session for this seat (`null` if none or invalidated by `context_reset`). */
  resumableSession: ResumableSessionHint | null;
  /** Latest `context_reset` board seq for this seat across full task history. */
  lastContextResetSeq: BoardSeq | null;
  /** Timestamp of the latest `context_reset` event for this seat, if any. */
  lastContextResetAt: EpochMs | null;
}

export interface PendingDecisionGate {
  seq: BoardSeq;
  kind: DecisionGateKind;
  title: string;
  createdAt: EpochMs;
  event: BoardRecord;
}

export interface WorktreeInfo {
  taskId: TaskId;
  seatId: SeatId | null;
  repoRoot: AbsPath;
  path: AbsPath;
  branch: string;
  baseSha: string;
  headSha: string | null;
  dirty: boolean;
  clonedDeps: string[];
  state: 'creating' | 'ready' | 'merging' | 'conflicted' | 'merged' | 'removed';
  createdAt: EpochMs;
}

export interface TalentCandidate {
  id: CandidateId;
  name: string;
  model: ModelRef;
  strengths: string;
  weaknesses: string;
  available: boolean;
  rosterAnchor: string | null;
}

export interface DraftAttachment {
  id: string;
  kind: 'image' | 'file';
  name: string;
  path: AbsPath;
  relativePath?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface UserMessagePayload {
  route?: ComposerRoute;
  mentions?: DraftMention[];
  attachments?: DraftAttachment[];
  deliveryMode?: 'steer' | 'queued';
  steerFallback?: boolean;
  queuedAt?: EpochMs;
}

export interface TurnCheckpointMarker {
  key: string;
  scope?: 'task' | 'seat';
  contextBeforeSeq: BoardSeq;
  before: boolean;
  after: boolean;
}
