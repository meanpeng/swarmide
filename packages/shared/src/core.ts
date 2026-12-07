export type Brand<T, B extends string> = T & { readonly __brand: B };

export type TaskId = Brand<string, 'TaskId'>;
export type SeatId = Brand<string, 'SeatId'>;
export type MemberId = Brand<string, 'MemberId'>;
export type EngineSessionId = Brand<string, 'EngineSessionId'>;
export type BoardSeq = Brand<number, 'BoardSeq'>;
export type AssignmentId = Brand<string, 'AssignmentId'>;
export type ApprovalId = Brand<string, 'ApprovalId'>;
export type CandidateId = Brand<string, 'CandidateId'>;
export type FieldRecordId = Brand<string, 'FieldRecordId'>;
export type ExperienceId = Brand<string, 'ExperienceId'>;
export type TurnId = Brand<string, 'TurnId'>;
export type ProjectId = Brand<string, 'ProjectId'>;
export type QueuedMessageId = Brand<string, 'QueuedMessageId'>;
export type EpochMs = number;
export type AbsPath = string;

export type BackendKind = 'claude-code' | 'codex' | 'antigravity';
export const BACKEND_LABEL: Readonly<Record<BackendKind, string>> = { 'claude-code': 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
export type Effort = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
export interface ModelRef { backend: BackendKind; modelId: string; effort: Effort | null; }
export type PermissionProfile = 'read_only' | 'ask' | 'auto_edit' | 'full_access';
export type SeatAccess = 'read' | 'write';
