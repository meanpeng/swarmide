import type { AbsPath, ApprovalId, BackendKind, EngineSessionId, EpochMs, SeatId, TaskId } from './core';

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
