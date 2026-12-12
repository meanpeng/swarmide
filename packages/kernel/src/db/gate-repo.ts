import {
  DECISION_GATE_KINDS,
  type BoardRecord,
  type BoardSeq,
  type DecisionGateKind,
  type EpochMs,
  type GateKind,
  type GateLane,
  type GateOwner,
  type GatePayload,
  type GateView,
  type GateViewStatus,
  type QuotaBlockedGatePayload,
  type TaskId,
} from '@swarmide/shared';
import { gateStatus, type BoardQueueRepo } from './board-queue-repo';
import { j, pj, type KernelDatabase } from './database';
import { assertPayloadBudget } from '../util/placement';
import { KernelError } from '../errors';

/** Status values stored in `gates.status` (supersede is a `decision`, not a status). */
export type GateRowStatus = 'pending' | 'approved' | 'rejected' | 'resolved';

type GateEventPayload = GatePayload | (Record<string, unknown> & { type: 'dispute' });
type NewGate = Omit<Parameters<BoardQueueRepo['appendEvent']>[0], 'kind' | 'payload'> & { payload: GateEventPayload };

const DECISION_GATE_SET: ReadonlySet<string> = new Set(DECISION_GATE_KINDS);

/**
 * A quota gate whose retry is still scheduled: open, or answered with "wait", with a known reset time and no retry yet.
 * `status` is the `gates.status` column (kept equal to the payload status by `gateStatus`).
 */
export function isScheduledQuotaWait(status: unknown, state: Partial<QuotaBlockedGatePayload>): boolean {
  const waiting = status === ('pending' satisfies GateRowStatus) || state.decision === 'wait';
  return waiting && state.resetsAt != null && state.retryAttemptedAt == null;
}
function numberField(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return null;
}

function decisionGateStatus(kind: DecisionGateKind, p: Record<string, unknown>): GateViewStatus | null {
  const st = p.status;
  switch (kind) {
    case 'staffing_proposal':
      return st === 'pending' || st === 'approved' || st === 'rejected' || st === 'resolved' || st === 'superseded' ? st : null;
    case 'review_escalation':
      if (st === 'pending' && !p.resolution) return 'pending';
      if (p.decision === 'superseded' || st === 'superseded') return 'superseded';
      if (st === 'resolved' || p.resolution) return 'resolved';
      return null;
    case 'ask_user':
      if (st === 'pending' && p.resolvedBy === undefined) return 'pending';
      if (p.resolvedBy === 'cancelled') return 'cancelled';
      if (p.decision === 'superseded' || p.resolvedBy === 'superseded' || st === 'superseded') return 'superseded';
      if (st === 'resolved' || p.resolvedBy !== undefined) return 'resolved';
      return null;
    case 'quota_blocked':
      if (st === 'pending') return 'pending';
      if (p.decision === 'superseded' || st === 'superseded') return 'superseded';
      if (st === 'resolved') return 'resolved';
      return null;
  }
}

/**
 * Authoritative kernel projection from a gate `BoardRecord` into a normalized `GateView`.
 * Returns `null` for non-gate events or non-inbox artifacts (`merge_preview`, `dispute`).
 */
export function projectGateView(event: BoardRecord): GateView | null {
  if (event.kind !== 'gate' || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) return null;
  const p = event.payload as Record<string, unknown>;
  const type = typeof p.type === 'string' ? p.type : null;
  if (!type) return null;

  let lane: GateLane;
  let owner: GateOwner;
  let status: GateViewStatus | null;
  const receiptSeq = numberField(p, 'receiptSeq') as BoardSeq | null;
  const updatedAt = (numberField(p, 'decidedAt') ?? event.createdAt) as EpochMs;

  if (DECISION_GATE_SET.has(type)) {
    owner = p.decisionOwner === 'lead' ? 'lead' : 'user';
    lane = owner === 'lead' ? 'lead' : 'decision';
    status = decisionGateStatus(type as DecisionGateKind, p);
  } else {
    return null;
  }

  if (!status) return null;
  return {
    taskId: event.taskId,
    seq: event.seq,
    kind: type as GateKind,
    lane,
    status,
    owner,
    title: event.body,
    payload: p,
    receiptSeq,
    from: event.from,
    fromSnapshot: event.fromSnapshot,
    createdAt: event.createdAt,
    updatedAt,
  };
}

export class GateRepo {
  constructor(
    private readonly db: KernelDatabase,
    private readonly board: BoardQueueRepo,
  ) {}

  appendGate(event: NewGate): BoardRecord {
    return this.board.appendEvent({ ...event, kind: 'gate' });
  }

  getGateEvent(taskId: TaskId, seq: BoardSeq): BoardRecord | null {
    const event = this.board.getEvent(taskId, seq);
    return event?.kind === 'gate' ? event : null;
  }

  pendingGates(taskId: TaskId, kinds: readonly GateKind[] = DECISION_GATE_KINDS): BoardRecord[] {
    return this.board.pendingGates(taskId, kinds);
  }

  projectGateView(event: BoardRecord): GateView | null {
    return projectGateView(event);
  }

  listPendingGateViews(taskId: TaskId | readonly TaskId[]): (GateView & { countsAsTodo: boolean })[] {
    return this.board.pendingGateEntries(taskId, DECISION_GATE_KINDS).flatMap(({ event, countsAsTodo }) => {
      const view = projectGateView(event);
      return view?.status === 'pending' ? [{ ...view, countsAsTodo }] : [];
    });
  }

  /** Quota gates still waiting for their reset (see `isScheduledQuotaWait`), newest first. */
  scheduledQuotaWaits(taskId: TaskId): BoardRecord[] {
    const seqs = this.db
      .all("SELECT seq, status, state_json FROM gates WHERE task_id = ? AND kind = 'quota_blocked' ORDER BY seq", taskId)
      .filter((row) => isScheduledQuotaWait(row.status, pj<Partial<QuotaBlockedGatePayload>>(row.state_json, {})))
      .map((row) => Number(row.seq));
    return this.board.eventsBySeqs(taskId, seqs).reverse();
  }

  staffingProposal(taskId: TaskId, seq: BoardSeq): { status: 'pending' | 'approved' | 'rejected' } | null {
    const status = this.db.get(
      "SELECT status FROM gates WHERE task_id = ? AND seq = ? AND kind = 'staffing_proposal'",
      taskId,
      seq,
    )?.status;
    return status === 'pending' || status === 'approved' || status === 'rejected' ? { status } : null;
  }

  /**
   * The one guarded write for gate state. `expectedStatus` is the status the caller read and decided on: the UPDATE
   * applies only while the row still has it, so a decision racing a supersede (or a second decision on the same card)
   * fails with `conflict` instead of overwriting the earlier outcome. A missing row is a no-op.
   */
  updatePayload(taskId: TaskId, seq: BoardSeq, expectedStatus: GateRowStatus, payload: GatePayload | Record<string, unknown>): void {
    const state: Record<string, unknown> = { ...payload };
    assertPayloadBudget('gate', state);
    const kind = typeof state.type === 'string' ? state.type : null;
    const result = this.db.run(
      `UPDATE gates SET status = ?, owner = ?, state_json = ?, version = version + 1, updated_at = MAX(updated_at + 1, ?)
       WHERE task_id = ? AND seq = ? AND kind = ? AND status = ?`,
      gateStatus(state),
      state.decisionOwner === 'lead' ? 'lead' : 'user',
      j(state),
      numberField(state, 'decidedAt', 'retryAttemptedAt') ?? Date.now(),
      taskId,
      seq,
      kind,
      expectedStatus,
    );
    if (result.changes) return this.db.changed({ kind: 'attention', taskId });
    const current = this.db.get('SELECT kind, status FROM gates WHERE task_id = ? AND seq = ?', taskId, seq);
    if (!current) return;
    if (current.kind !== kind) throw new KernelError('conflict', '不能更改决策卡类型');
    throw new KernelError('conflict', `决策卡状态已变化（当前 ${String(current.status)}），请刷新后重试`);
  }
}
