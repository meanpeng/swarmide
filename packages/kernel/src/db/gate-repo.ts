import {
  DECISION_GATE_KINDS, TALENT_GATE_KINDS,
  type BoardRecord, type BoardSeq, type DecisionGateKind, type EpochMs,
  type GateKind, type GateLane, type GateOwner, type GatePayload, type GateView, type GateViewStatus, type TaskId,
} from '@swarmide/shared';
import { gateStatus, type BoardQueueRepo } from './board-queue-repo';
import { j, type KernelDatabase } from './database';
import { KernelError } from '../errors';

type GateEventPayload = GatePayload | (Record<string, unknown> & { type: 'dispute' | 'pingpong_paused' });
type NewGate = Omit<Parameters<BoardQueueRepo['appendEvent']>[0], 'kind' | 'payload'> & { payload: GateEventPayload };

const DECISION_GATE_SET: ReadonlySet<string> = new Set(DECISION_GATE_KINDS);
const TALENT_GATE_SET: ReadonlySet<string> = new Set(TALENT_GATE_KINDS);
const PENDING_GATE_KINDS: readonly GateKind[] = [
  ...DECISION_GATE_KINDS, 'merge_preview', 'field_record', ...TALENT_GATE_KINDS,
];
const VIEWABLE_GATE_KINDS: readonly GateKind[] = [
  ...DECISION_GATE_KINDS, ...TALENT_GATE_KINDS, 'field_record',
];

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
      return st === 'pending' || st === 'approved' || st === 'rejected' || st === 'resolved' || st === 'superseded'
        ? st : null;
    case 'roster_change':
      if (st === 'pending' || st === 'approved' || st === 'rejected' || st === 'superseded') return st;
      if (st === 'applying') return 'pending';
      return null;
    case 'review_escalation':
      if (st === 'pending' && !p.resolution) return 'pending';
      if (p.decision === 'superseded' || st === 'superseded') return 'superseded';
      if (st === 'resolved' || p.resolution) return 'resolved';
      return null;
    case 'ask_user':
      if (st === 'pending' && p.answer === undefined && p.resolvedBy === undefined) return 'pending';
      if (p.resolvedBy === 'cancelled') return 'cancelled';
      if (p.decision === 'superseded' || p.resolvedBy === 'superseded' || st === 'superseded') return 'superseded';
      if (st === 'resolved' || p.answer !== undefined || p.resolvedBy !== undefined) return 'resolved';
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
 * Returns `null` for non-gate events or non-inbox artifacts (`merge_preview`, `dispute`, `pingpong_paused`).
 */
export function projectGateView(event: BoardRecord): GateView | null {
  if (event.kind !== 'gate' || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) return null;
  const p = event.payload as Record<string, unknown>;
  const type = typeof p.type === 'string' ? p.type : null;
  if (!type) return null;

  let lane: GateLane;
  let owner: GateOwner;
  let status: GateViewStatus | null;
  let receiptSeq: BoardSeq | null = numberField(p, 'receiptSeq', 'answerSeq') as BoardSeq | null;
  let updatedAt: EpochMs = (numberField(p, 'decidedAt', 'answeredAt') ?? event.createdAt) as EpochMs;

  if (DECISION_GATE_SET.has(type)) {
    owner = p.decisionOwner === 'lead' ? 'lead' : 'user';
    lane = owner === 'lead' ? 'lead' : 'decision';
    status = decisionGateStatus(type as DecisionGateKind, p);
  } else if (TALENT_GATE_SET.has(type)) {
    owner = 'user';
    lane = 'talent';
    const st = p.status;
    if (type === 'field_record_batch') {
      status = st === 'pending' || st === 'resolved' || st === 'superseded' ? st : null;
    } else {
      status = st === 'pending' || st === 'approved' || st === 'rejected' || st === 'superseded' ? st : null;
    }
  } else if (type === 'field_record') {
    const rec = p.record;
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return null;
    const r = rec as Record<string, unknown>;
    owner = 'user';
    lane = 'talent';
    const isPending = r.confirmedByUser !== true && r.status !== 'confirmed' && r.status !== 'ignored' && r.status !== 'revoked';
    status = isPending ? 'pending' : 'resolved';
    receiptSeq = null;
    updatedAt = (numberField(r, 'decidedAt') ?? event.createdAt) as EpochMs;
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
    payload: event.payload,
    receiptSeq,
    from: event.from,
    fromSnapshot: event.fromSnapshot,
    createdAt: event.createdAt,
    updatedAt,
  };
}

export class GateRepo {
  constructor(private readonly db: KernelDatabase, private readonly board: BoardQueueRepo) {}

  appendGate(event: NewGate): BoardRecord {
    return this.board.appendEvent({ ...event, kind: 'gate' });
  }

  getGateEvent(taskId: TaskId, seq: BoardSeq): BoardRecord | null {
    const event = this.board.getEvent(taskId, seq);
    return event?.kind === 'gate' ? event : null;
  }

  pendingGates(taskId: TaskId, kinds: readonly GateKind[] = PENDING_GATE_KINDS): BoardRecord[] {
    return this.board.pendingGates(taskId, kinds);
  }

  projectGateView(event: BoardRecord): GateView | null {
    return projectGateView(event);
  }

  listPendingGateViews(taskId: TaskId): GateView[] {
    return this.pendingGates(taskId, VIEWABLE_GATE_KINDS).flatMap((event) => {
      const view = projectGateView(event);
      return view?.status === 'pending' ? [view] : [];
    });
  }

  byStatus(taskId: TaskId, kind: GateKind, status: string): BoardRecord[] {
    const rows = this.db.all('SELECT seq FROM gates WHERE task_id = ? AND kind = ? AND status = ? ORDER BY seq', taskId, kind, status);
    return this.board.eventsBySeqs(taskId, rows.map((row) => Number(row.seq)));
  }

  scheduledQuotaWaits(taskId: TaskId): BoardRecord[] {
    const rows = this.db.all(
      `SELECT seq FROM gates WHERE task_id = ? AND kind = 'quota_blocked' AND owner = 'lead'
        AND json_extract(state_json, '$.decision') = 'wait'
        AND json_extract(state_json, '$.retryAttemptedAt') IS NULL ORDER BY seq`,
      taskId,
    );
    return this.board.eventsBySeqs(taskId, rows.map((row) => Number(row.seq))).reverse();
  }

  staffingProposal(taskId: TaskId, seq: BoardSeq): { status: 'pending' | 'approved' | 'rejected' } | null {
    const status = this.db.get("SELECT status FROM gates WHERE task_id = ? AND seq = ? AND kind = 'staffing_proposal'", taskId, seq)?.status;
    return status === 'pending' || status === 'approved' || status === 'rejected' ? { status } : null;
  }

  updatePayload(taskId: TaskId, seq: BoardSeq, payload: GatePayload | Record<string, unknown>, expectedVersion?: number): void {
    const current = this.db.get('SELECT kind, status, version FROM gates WHERE task_id = ? AND seq = ?', taskId, seq);
    if (!current) return;
    if (current.kind !== payload.type) throw new KernelError('conflict', '不能更改决策卡类型');
    const state: Record<string, unknown> = { ...payload };
    const result = this.db.run(
      `UPDATE gates SET status = ?, owner = ?, state_json = ?, version = version + 1, updated_at = MAX(updated_at + 1, ?)
       WHERE task_id = ? AND seq = ? AND version = ? AND status = ?`,
      gateStatus(state), state.decisionOwner === 'lead' ? 'lead' : 'user', j(state),
      numberField(state, 'decidedAt', 'answeredAt', 'retryAttemptedAt') ?? Date.now(),
      taskId, seq, expectedVersion ?? current.version, current.status,
    );
    if (!result.changes) throw new KernelError('conflict', '决策卡状态已变化，请刷新后重试');
  }
}
