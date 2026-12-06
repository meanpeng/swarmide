import type {
  AbsPath, ApprovalId, AssignmentId, BackendKind, BoardSeq, CandidateId, Effort, EngineSessionId, EpochMs,
  FieldRecordId, ModelRef, PermissionProfile, ProjectId, QueuedMessageId, SeatAccess, SeatId, TaskId, TurnId,
} from './core';
import type { ContextUsage, InputCacheUsage, TokenRate } from './metrics';
import type {
  AttributionQuality, FieldRecordConfounder, FieldRecordEvaluator, FieldRecordMetricsV2, FieldRecordStatus, RoleCategory,
} from './talent';

export type TaskStatus = 'active' | 'paused' | 'completed' | 'archived';

export interface TaskContract {
  doneCriteria: string[];
  constraints: string[];
  outOfScope: string[];
  integrationChecks?: string[];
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
  id: SeatId;
  taskId: TaskId;
  handle: string;
  role: SeatRole;
  charter: SeatCharter;
  model: ModelRef;
  permission: PermissionProfile;
  access: SeatAccess;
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
  | 'review_verdict' | 'approval' | 'gate' | 'system';

export type BoardActor = { kind: 'user' } | { kind: 'seat'; seatId: SeatId } | { kind: 'kernel' };

export interface TurnStepTiming {
  startedAt?: EpochMs;
  endedAt?: EpochMs;
}

export type TurnStep =
  | ({ kind: 'thought'; text: string } & TurnStepTiming)
  | ({ kind: 'text'; text: string } & TurnStepTiming)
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
    } & TurnStepTiming);

export function isRunningToolStatus(status: string): boolean {
  return status === 'pending' || status === 'awaiting_approval' || status === 'in_progress';
}

export function finalizeToolSteps(steps: TurnStep[]): TurnStep[] {
  return steps.map((step) => step.kind === 'tool' && isRunningToolStatus(step.status)
    ? { ...step, status: 'unconfirmed' }
    : step);
}

export interface ActiveTurnSnapshot {
  taskId: TaskId;
  seatId: SeatId;
  backend: BackendKind;
  sessionId: EngineSessionId | null;
  turnId: TurnId | null;
  deliveredSeqs: BoardSeq[];
  segmentSeqs: BoardSeq[];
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
  steps?: TurnStep[];
  segment?: boolean;
  /** Board messages whose delivery started this turn (not ones steered in later). */
  triggerSeqs?: BoardSeq[];
  turnEnd?: {
    stopReason: 'end_turn' | 'interrupted' | 'max_tokens' | 'refusal' | 'error' | 'quota_exhausted';
    durationMs: number | null;
  };
}

export interface BoardEvent {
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

export interface AssignmentCheckResult {
  ok: boolean;
  command: string;
  output: string;
  ranAt: EpochMs;
}

export interface Assignment {
  id: AssignmentId;
  taskId: TaskId;
  seatId: SeatId;
  brief: string;
  state: AssignmentState;
  reviewRound: number;
  checkerSeatIds: SeatId[];
  deliverySha: string | null;
  dependsOn?: AssignmentId[];
  autoIntegrate?: boolean;
  checkResult?: AssignmentCheckResult | null;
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

export type DecisionGateKind = 'staffing_proposal' | 'review_escalation' | 'ask_user' | 'quota_blocked';
export const DECISION_GATE_KINDS: readonly DecisionGateKind[] = ['staffing_proposal', 'review_escalation', 'ask_user', 'quota_blocked'];

export interface PendingDecisionGate {
  seq: BoardSeq;
  kind: DecisionGateKind;
  title: string;
  createdAt: EpochMs;
  event: BoardEvent;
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

export interface FieldRecord {
  id: FieldRecordId;
  candidateId: CandidateId;
  taskId: TaskId | null;
  seatHandle: string;
  summary: string;
  metrics: {
    reviewRounds: number | null;
    blockersRaised: number | null;
    /** Raised minus auto-demoted, arbitrated and waived blockers (waived are reported separately). */
    blockersUpheld: number | null;
    wallMinutes: number | null;
    outputTokens: number | null;
  } & FieldRecordMetricsV2;
  /** Mirrors `status === 'confirmed'` (kept for older clients). */
  confirmedByUser: boolean;
  createdAt: EpochMs;
  status?: FieldRecordStatus;
  /** `${backend}::${canonicalModelId}` of the model segment that actually did the work. */
  profileKey?: string | null;
  backend?: BackendKind | null;
  modelId?: string | null;
  effort?: Effort | null;
  roleCategory?: RoleCategory | null;
  seatId?: SeatId | null;
  segmentId?: string | null;
  evaluator?: FieldRecordEvaluator | null;
  attributionQuality?: AttributionQuality;
  confounders?: FieldRecordConfounder[];
  /** Generalized task label used in global mirrors (role category + short task hash; never the raw title). */
  taskLabel?: string | null;
  batchSeq?: BoardSeq | null;
  decidedAt?: EpochMs | null;
  revokedAt?: EpochMs | null;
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
  steerTurnId?: TurnId | null;
  steerFallback?: boolean;
  queuedAt?: EpochMs;
}

// Turn checkpoints
export interface TurnCheckpointMarker {
  key: string;
  scope?: 'task' | 'seat';
  contextBeforeSeq: BoardSeq;
  before: boolean;
  after: boolean;
}

export interface AgentMessagePayload {
  checkpoint?: TurnCheckpointMarker;
}
