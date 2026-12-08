/**
 * Contract v5 · 「需要你」projection (push `attention/updated`).
 * One list envelope with a shared todo-count rule; each source keeps its full typed detail and its own
 * decision RPC + optimistic-lock fields. Merge preview is NOT an attention item: it stays a live probe
 * (`merge/preview`, `merge/check`), because its validity depends on the current target head.
 */
import type { ApprovalId, BoardSeq, EpochMs, SeatId, TaskId } from '../core';
import type { ApprovalRequest, ApprovalState } from '../approval';
import type { GateLane, GateViewStatus } from '../board/gate-state';
import type { BoardRecord } from '../board/record';
import type { GatePayload } from '../board/gates';

export interface AttentionEnvelope {
  taskId: TaskId;
  lane: GateLane;
  owner: 'user' | 'lead';
  title: string;
  /** One-line summary for the decision card header and the resolved receipt row. */
  summary: string;
  actor: SeatId | 'kernel';
  createdAt: EpochMs;
  updatedAt: EpochMs;
  /** The single todo-count rule used by sidebar badges and TaskSummary. */
  countsAsTodo: boolean;
  /** Resolution receipt; approvals may resolve without a board event, so `seq` is optional. */
  receipt?: { summary: string; seq?: BoardSeq };
}

export type AttentionItem =
  | (AttentionEnvelope & {
      source: 'approval';
      id: ApprovalId;
      status: ApprovalState;
      /** Keeps hardGate / sandboxEscape / networkEgress / sessionPattern for safety bucketing. */
      detail: ApprovalRequest;
    })
  | (AttentionEnvelope & {
      source: 'gate';
      id: BoardSeq;
      status: GateViewStatus;
      fromSnapshot?: BoardRecord['fromSnapshot'];
      /** Keeps multi-question ask_user, editable staffing rows, roster diffs, expectedDrafts, baseRev, … */
      detail: Exclude<GatePayload, { type: 'merge_preview' }>;
    });

export type AttentionSource = AttentionItem['source'];
