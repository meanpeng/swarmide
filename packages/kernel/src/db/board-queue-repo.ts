import { gateTodoCondition, gateTodoKinds } from './gate-todo';
import type {
  AssignmentId,
  BoardActor,
  BoardRecord,
  TurnMessagePayload,
  BoardEventKind,
  BoardSeq,
  GateKind,
  ComposerRoute,
  EngineSessionId,
  EpochMs,
  QueuedMessage,
  QueuedMessageId,
  SearchHit,
  SeatId,
  SystemPayloadOf,
  SystemPayloadType,
  TaskId,
  TurnId,
} from '@swarmide/shared';
import { KernelError } from '../errors';
import { j, pj, placeholders, type KernelDatabase, type Row } from './database';
import { eventKey, PAYLOAD_TYPE } from './payload-keys';
import { boardFeedEvent } from '../util/turn-message';
import { toBoardEvent } from './board-event-rows';
import { BoardSearchRepo } from './board-search-repo';
import { QueuedMessageRepo } from './queued-message-repo';
import { assertPayloadBudget, withPlacement } from '../util/placement';
import { deliveryStatesBefore, type DeliveryState } from '../util/delivery-transitions';
import { scopedKernelTurnId, scopedTurnActor, scopedTurnId } from '../util/turn-scope';
import { isCheckFailure } from '../util/check-failure';

const SUMMARY_RELAY: SystemPayloadOf<'context_compact_requested'>['mode'] = 'summary_relay';

export interface DeliveryRow {
  seq: BoardSeq;
  seatId: SeatId;
  mode: string;
  state: string;
}
export interface ContextResetRow {
  seq: BoardSeq;
  seatId: SeatId;
  previousSessionId: EngineSessionId | null;
  createdAt: EpochMs;
}

type NewBoardEvent = {
  taskId: TaskId;
  kind: BoardEventKind;
  from: BoardActor;
  body: string;
  refs?: BoardSeq[];
  fromSnapshot?: BoardRecord['fromSnapshot'];
  payload?: unknown;
  turnId?: TurnId | null;
  /** Kernel turn id; when omitted it is taken from the calling tool's turn scope. */
  kernelTurnId?: string | null;
  route?: ComposerRoute | null;
  clientMessageId?: string | null;
  createdAt: number;
};

export function gateStatus(payload: Record<string, unknown>): string {
  if (typeof payload.status === 'string') return payload.status;
  return 'resolved';
}
/**
 * The append-only board, its deliveries and mentions. Row mapping, queued composer messages and search live in
 * sibling modules (`board-event-rows`, `queued-message-repo`, `board-search-repo`).
 */
export class BoardQueueRepo {
  private readonly queued: QueuedMessageRepo;
  private readonly fts: BoardSearchRepo;

  constructor(private readonly db: KernelDatabase) {
    this.queued = new QueuedMessageRepo(db);
    this.fts = new BoardSearchRepo(db);
  }

  headSeq(taskId: TaskId): BoardSeq | null {
    return (this.db.get('SELECT MAX(seq) AS m FROM board_events WHERE task_id = ?', taskId)?.m ?? null) as BoardSeq | null;
  }

  appendEvent(event: NewBoardEvent): BoardRecord {
    if (event.kind !== 'gate') return this.append(event);
    const payload = event.payload;
    if (!payload || typeof payload !== 'object' || !('type' in payload) || typeof payload.type !== 'string' || !payload.type) {
      throw new Error('A gate must specify its type');
    }
    const gateKind = payload.type;
    return this.db.tx(() => this.append(event, gateKind));
  }

  private append(e: NewBoardEvent, gateKind?: string): BoardRecord {
    const seq = ((this.headSeq(e.taskId) ?? 0) + 1) as BoardSeq;
    const turnId = e.turnId !== undefined ? e.turnId : scopedTurnId(e);
    const kernelTurnId = e.kernelTurnId !== undefined ? e.kernelTurnId : scopedKernelTurnId(e);
    const payload = withPlacement(e.kind, e.payload, kernelTurnId, e.refs ?? []);
    assertPayloadBudget(e.kind, payload);
    let fromSnapshot = e.fromSnapshot ?? null;
    if (e.from.kind === 'seat' && fromSnapshot) {
      // Pin mid-turn events to the model & execution segment actually running this turn (even if seat.model changed mid-turn).
      const actor = scopedTurnActor(e.taskId, e.from.seatId);
      if (actor) {
        fromSnapshot = {
          ...fromSnapshot,
          ...(actor.model ? { backend: actor.model.backend, modelId: actor.model.modelId, effort: actor.model.effort ?? null } : {}),
          ...(actor.segmentId ? { segmentId: actor.segmentId } : {}),
        };
      }
    }
    this.db.run(
      'INSERT INTO board_events(task_id, seq, kind, from_kind, from_seat_id, from_snapshot_json, body, refs_json, payload_json, route_json, client_message_id, turn_id, kernel_turn_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      e.taskId,
      seq,
      e.kind,
      e.from.kind,
      e.from.kind === 'seat' ? e.from.seatId : null,
      fromSnapshot ? j(fromSnapshot) : null,
      e.body,
      j(e.refs ?? []),
      payload === undefined ? null : j(payload),
      e.route ? j(e.route) : null,
      e.clientMessageId ?? null,
      turnId ?? null,
      kernelTurnId ?? null,
      e.createdAt,
    );
    if (gateKind) {
      const state = e.payload as Record<string, unknown>;
      this.db.run(
        'INSERT INTO gates(task_id, seq, kind, status, owner, state_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
        e.taskId,
        seq,
        gateKind,
        gateStatus(state),
        state.decisionOwner === 'lead' ? 'lead' : 'user',
        j(state),
        e.createdAt,
        e.createdAt,
      );
      this.db.changed({ kind: 'attention', taskId: e.taskId });
    }
    if (e.body.trim()) {
      const title = (this.db.get('SELECT title FROM tasks WHERE id = ?', e.taskId)?.title as string) ?? '';
      this.db.run('INSERT INTO search_fts(task_id, seq, title, body) VALUES (?,?,?,?)', e.taskId, seq, title, e.body);
    }
    return this.getEvent(e.taskId, seq)!;
  }

  getEvent(taskId: TaskId, seq: BoardSeq): BoardRecord | null {
    const r = this.db.get('SELECT * FROM board_events WHERE task_id = ? AND seq = ?', taskId, seq);
    return r ? this.toEvent(r) : null;
  }

  pendingGates(taskId: TaskId, kinds: readonly GateKind[]): BoardRecord[] {
    return this.pendingGateEntries(taskId, kinds).map(({ event }) => event);
  }

  pendingGateEntries(taskId: TaskId | readonly TaskId[], kinds: readonly GateKind[]): { event: BoardRecord; countsAsTodo: boolean }[] {
    if (!kinds.length) return [];
    return this.db
      .all(
        `SELECT e.*, g.state_json AS gate_state,
       (SELECT json_group_array(seat_id ORDER BY seat_id) FROM deliveries d WHERE d.task_id=e.task_id AND d.seq=e.seq) AS recipients, (${gateTodoCondition}) AS counts_as_todo
       FROM gates g JOIN board_events e USING (task_id, seq)
       WHERE g.task_id ${typeof taskId === 'string' ? '= ?' : 'IN (SELECT value FROM json_each(?))'} AND g.status = 'pending' AND g.kind IN (${placeholders(kinds.length)}) ORDER BY g.seq`,
        ...gateTodoKinds,
        typeof taskId === 'string' ? taskId : j(taskId),
        ...kinds,
      )
      .map((row) => ({ event: this.toEvent(row), countsAsTodo: row.counts_as_todo === 1 }));
  }

  markSteerFallback(taskId: TaskId, seq: BoardSeq): void {
    this.db.run('INSERT OR IGNORE INTO board_event_annotations(task_id, seq, steer_fallback) VALUES (?,?,1)', taskId, seq);
  }

  lastSystemEvent(taskId: TaskId, type: SystemPayloadType): BoardRecord | null {
    const r = this.db.get(
      `SELECT * FROM board_events WHERE task_id = ? AND kind = 'system' AND ${PAYLOAD_TYPE} = ? ORDER BY seq DESC LIMIT 1`,
      taskId,
      type,
    );
    return r ? this.toEvent(r) : null;
  }

  /** Sessions a summary-relay compaction replaced; they must not be resumed even after a restart. */
  relayedSessionIds(taskId: TaskId, seatId: SeatId): Set<EngineSessionId> {
    return new Set(
      this.db
        .all(
          `SELECT json_extract(payload_json, '$.previousSessionId') AS sid FROM board_events
       WHERE task_id = ? AND kind = ? AND ${PAYLOAD_TYPE} = ?
         AND json_extract(payload_json, '$.mode') = ? AND json_extract(payload_json, '$.seatId') = ?`,
          taskId,
          ...eventKey('system:context_compact_requested'),
          SUMMARY_RELAY,
          seatId,
        )
        .map((r) => r.sid)
        .filter((v): v is EngineSessionId => typeof v === 'string' && v.length > 0),
    );
  }

  contextResetEvents(taskId: TaskId): ContextResetRow[] {
    return this.db
      .all(
        `SELECT seq, created_at,
         json_extract(payload_json, '$.seatId') AS seat_id,
         json_extract(payload_json, '$.previousSessionId') AS previous_session_id
       FROM board_events
       WHERE task_id = ? AND kind = ? AND ${PAYLOAD_TYPE} = ?
       ORDER BY seq ASC`,
        taskId,
        ...eventKey('system:context_reset'),
      )
      .filter((r) => typeof r.seat_id === 'string' && r.seat_id.length > 0)
      .map((r) => ({
        seq: Number(r.seq) as BoardSeq,
        seatId: r.seat_id as SeatId,
        previousSessionId:
          typeof r.previous_session_id === 'string' && r.previous_session_id.length > 0 ? (r.previous_session_id as EngineSessionId) : null,
        createdAt: Number(r.created_at) as EpochMs,
      }));
  }

  lastCheckpointRollback(taskId: TaskId, seatId: SeatId, beforeSeq: number): BoardRecord | null {
    const row = this.db.get(
      `SELECT * FROM board_events WHERE task_id = ? AND seq < ? AND kind = ? AND ${PAYLOAD_TYPE} = ?
        AND (json_extract(payload_json, '$.seatId') = ?
          OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.seatIds') WHERE value = ?))
        ORDER BY seq DESC LIMIT 1`,
      taskId,
      beforeSeq,
      ...eventKey('system:checkpoint_rollback'),
      seatId,
      seatId,
    );
    return row ? this.toEvent(row) : null;
  }

  lastConsumedUserMessage(taskId: TaskId, seatId: SeatId): BoardRecord | null {
    const row = this.db.get(
      `SELECT e.* FROM board_events e JOIN deliveries d ON d.task_id=e.task_id AND d.seq=e.seq
      WHERE e.task_id=? AND e.kind='user_message' AND d.seat_id=? AND d.state='consumed'
      AND trim(e.body)<>'' ORDER BY e.seq DESC LIMIT 1`,
      taskId,
      seatId,
    );
    return row ? this.toEvent(row) : null;
  }

  checkpointConversation(taskId: TaskId, seatId: SeatId, afterSeq: number, beforeSeq: number, limit: number): BoardRecord[] {
    return this.db
      .all(
        `SELECT e.* FROM board_events e WHERE e.task_id = ? AND e.seq > ? AND e.seq < ?
        AND e.kind IN ('user_message', 'agent_message', 'handoff') AND trim(e.body) <> ''
        AND (e.from_seat_id = ? OR EXISTS (
          SELECT 1 FROM deliveries d WHERE d.task_id = e.task_id AND d.seq = e.seq AND d.seat_id = ? AND d.state = 'consumed'
        )) ORDER BY e.seq DESC LIMIT ?`,
        taskId,
        afterSeq,
        beforeSeq,
        seatId,
        seatId,
        limit,
      )
      .map((row) => this.toEvent(row));
  }

  assignmentEventRefs(taskId: TaskId, assignmentId: string, previousRound: number): BoardSeq[] {
    return this.db
      .all(
        `SELECT seq FROM board_events WHERE task_id = ? AND json_extract(payload_json, '$.assignmentId') = ?
         AND ((kind = ? AND ${PAYLOAD_TYPE} = ?) OR (kind = 'review_verdict' AND json_extract(payload_json, '$.round') = ?)) ORDER BY seq`,
        taskId,
        assignmentId,
        ...eventKey('handoff:assign'),
        previousRound,
      )
      .map((r) => r.seq as BoardSeq);
  }

  hasAssignmentCandidate(taskId: TaskId, assignmentId: string): boolean {
    return Boolean(
      this.db.get(
        `SELECT 1 FROM board_events WHERE task_id = ? AND json_extract(payload_json, '$.assignmentId') = ?
       AND (kind = 'review_request' OR (kind = ? AND ${PAYLOAD_TYPE} = ?)) LIMIT 1`,
        taskId,
        assignmentId,
        ...eventKey('system:delivery_verification_started'),
      ),
    );
  }

  removePendingDelivery(taskId: TaskId, seq: BoardSeq, seatId: SeatId): void {
    this.db.run("DELETE FROM deliveries WHERE task_id = ? AND seq = ? AND seat_id = ? AND state = 'pending'", taskId, seq, seatId);
  }

  /** Delivery checks that failed (not stale, see `isCheckFailure`) for an assignment since its latest review request. */
  checkFailuresSinceReview(taskId: TaskId, assignmentId: string): number {
    return this.db
      .all(
        `SELECT payload_json FROM board_events WHERE task_id = ? AND kind = ? AND ${PAYLOAD_TYPE} = ?
         AND json_extract(payload_json, '$.assignmentId') = ?
         AND seq > COALESCE((SELECT MAX(seq) FROM board_events WHERE task_id = ? AND kind = 'review_request'
           AND json_extract(payload_json, '$.assignmentId') = ?), 0)`,
        taskId,
        ...eventKey('handoff:delivery_preflight_failed'),
        assignmentId,
        taskId,
        assignmentId,
      )
      .filter((row) => isCheckFailure(pj<Record<string, unknown>>(row.payload_json, {}))).length;
  }

  lastAssignmentReport(taskId: TaskId, assignmentId: string): BoardSeq | null {
    const row = this.db.get(
      `SELECT seq FROM board_events WHERE task_id = ? AND kind = ? AND ${PAYLOAD_TYPE} = ?
         AND json_extract(payload_json, '$.assignmentId') = ? ORDER BY seq DESC LIMIT 1`,
      taskId,
      ...eventKey('agent_message:report_done'),
      assignmentId,
    );
    return row ? (row.seq as BoardSeq) : null;
  }

  firstReviewEvents(taskId: TaskId): BoardRecord[] {
    return this.db
      .all(
        "SELECT * FROM board_events WHERE task_id = ? AND kind IN ('review_request', 'review_verdict') AND json_extract(payload_json, '$.round') = 1 ORDER BY seq",
        taskId,
      )
      .map((row) => this.toEvent(row));
  }

  reviewRoundEvents(taskId: TaskId, assignmentId: string, round: number): BoardRecord[] {
    return this.db
      .all(
        "SELECT * FROM board_events WHERE task_id = ? AND json_extract(payload_json, '$.assignmentId') = ? AND json_extract(payload_json, '$.round') = ? AND kind = 'review_request' ORDER BY seq",
        taskId,
        assignmentId,
        round,
      )
      .map((r) => this.toEvent(r));
  }

  eventByClientId(taskId: TaskId, clientMessageId: string): { event: BoardRecord; route: ComposerRoute | null } | null {
    const r = this.db.get('SELECT * FROM board_events WHERE task_id = ? AND client_message_id = ?', taskId, clientMessageId);
    return r ? { event: this.toEvent(r), route: pj<ComposerRoute | null>(r.route_json, null) } : null;
  }

  private pageRows(taskId: TaskId, beforeSeq: BoardSeq | undefined, limit: number, cached?: ReadonlyMap<BoardSeq, TurnMessagePayload>) {
    return this.db
      .all(
        `SELECT b.task_id,b.seq,b.kind,b.from_kind,b.from_seat_id,b.from_snapshot_json,b.body,b.refs_json,b.turn_id,b.kernel_turn_id,b.created_at,
       CASE WHEN b.seq NOT IN (SELECT value FROM json_each(?)) THEN b.payload_json END AS payload_json,
       (SELECT json_group_array(seat_id ORDER BY seat_id) FROM deliveries d WHERE d.task_id=b.task_id AND d.seq=b.seq) AS recipients,
       g.state_json AS gate_state, a.steer_fallback, u.undone, u.undone_at
       FROM board_events b
       LEFT JOIN gates g USING(task_id,seq)
       LEFT JOIN board_event_annotations a USING(task_id,seq)
       LEFT JOIN experience_undo_log u USING(task_id,seq)
       WHERE b.task_id=? ${beforeSeq ? 'AND b.seq < ?' : ''} ORDER BY b.seq DESC LIMIT ?`,
        cached ? j([...cached.keys()]) : '[]',
        taskId,
        ...(beforeSeq ? [beforeSeq] : []),
        limit,
      )
      .reverse()
      .map((row) => this.toEvent(row));
  }

  page(taskId: TaskId, beforeSeq: BoardSeq | undefined, limit: number): BoardRecord[] {
    return this.pageRows(taskId, beforeSeq, limit);
  }

  // Retain only the last UI page's immutable turn summaries. Recipients, annotations
  // and decisions are always read live. Never cache rows from a pending transaction.
  private lastPage?: { taskId: TaskId; turns: Map<BoardSeq, TurnMessagePayload> };
  forgetPage(taskId: TaskId) {
    if (this.lastPage?.taskId === taskId) this.lastPage = undefined;
  }
  feedPage(taskId: TaskId, beforeSeq: BoardSeq | undefined, limit: number) {
    const cached = this.lastPage?.taskId === taskId ? this.lastPage.turns : undefined;
    const turns = new Map<BoardSeq, TurnMessagePayload>();
    const events = this.pageRows(taskId, beforeSeq, limit, cached).map((record) => {
      const event = boardFeedEvent(record);
      if (event.kind === 'agent_message') {
        const payload = cached?.get(event.seq) ?? event.payload;
        if (payload?.type === 'turn_message') turns.set(event.seq, payload);
        return { ...event, payload };
      }
      return event;
    });
    if (!this.db.inTransaction) this.lastPage = { taskId, turns };
    return events;
  }

  /** Assignment lifecycle events of a task, in board order. */
  collabEvents(taskId: TaskId, ids?: ReadonlySet<AssignmentId>) {
    return this.db
      .all(
        `SELECT seq, kind, created_at, json_extract(payload_json,'$.assignmentId') AS assignment_id,
        json_extract(payload_json,'$.type') AS type, json_extract(payload_json,'$.round') AS round,
        json_extract(payload_json,'$.deliverySha') AS delivery_sha,
        CASE WHEN kind='review_request' THEN (SELECT json_group_array(seat_id ORDER BY seat_id)
          FROM deliveries d WHERE d.task_id=b.task_id AND d.seq=b.seq) END AS recipients
       FROM board_events b WHERE task_id=? AND kind IN ('handoff','review_request','review_verdict')
       ${ids ? "AND json_extract(payload_json,'$.assignmentId') IN (SELECT value FROM json_each(?))" : ''} ORDER BY seq`,
        taskId,
        ...(ids ? [JSON.stringify([...ids])] : []),
      )
      .map((r) => ({
        seq: r.seq as BoardSeq,
        kind: r.kind as BoardEventKind,
        createdAt: Number(r.created_at),
        assignmentId: typeof r.assignment_id === 'string' ? r.assignment_id : null,
        type: r.type as string | null,
        round: typeof r.round === 'number' ? r.round : null,
        deliverySha: r.delivery_sha as string | null,
        to: pj<SeatId[]>(r.recipients, []),
      }));
  }

  /** Every board event of one kernel turn, in board order (turn summaries and `turn/steps`). */
  eventsOfKernelTurn(taskId: TaskId, kernelTurnId: string): BoardRecord[] {
    return this.db
      .all('SELECT * FROM board_events WHERE task_id = ? AND kernel_turn_id = ? ORDER BY seq', taskId, kernelTurnId)
      .map((r) => this.toEvent(r));
  }

  eventsAfter(taskId: TaskId, seq: number, limit = 200): BoardRecord[] {
    return this.db
      .all('SELECT * FROM board_events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?', taskId, seq, limit)
      .map((r) => this.toEvent(r));
  }

  eventsBySeqs(taskId: TaskId, seqs: number[]): BoardRecord[] {
    if (!seqs.length) return [];
    return this.db
      .all(`SELECT * FROM board_events WHERE task_id = ? AND seq IN (${placeholders(seqs.length)}) ORDER BY seq`, taskId, ...seqs)
      .map((r) => this.toEvent(r));
  }

  userMessageSeqs(taskId: TaskId, seqs: BoardSeq[]): BoardSeq[] {
    if (seqs.length === 0) return [];
    return this.db
      .all(
        `SELECT seq FROM board_events WHERE task_id = ? AND kind = 'user_message' AND seq IN (${placeholders(seqs.length)}) ORDER BY seq`,
        taskId,
        ...seqs,
      )
      .map((row) => row.seq);
  }
  private toEvent(r: Row): BoardRecord {
    return toBoardEvent(this.db, r);
  }

  insertDelivery(
    taskId: TaskId,
    seq: BoardSeq,
    seatId: SeatId,
    mode: 'direct' | 'lead' | 'focus' | 'mention_ref' | 'handoff' | 'broadcast',
  ): void {
    this.db.run("INSERT INTO deliveries(task_id, seq, seat_id, mode, state) VALUES (?,?,?,?,'pending')", taskId, seq, seatId, mode);
  }
  insertMention(taskId: TaskId, seq: BoardSeq, seatId: SeatId, start: number, end: number): void {
    this.db.run('INSERT INTO board_mentions(task_id, seq, seat_id, start_at, end_at) VALUES (?,?,?,?,?)', taskId, seq, seatId, start, end);
  }
  mentionsOf(taskId: TaskId, seq: BoardSeq): { seatId: SeatId; start: number; end: number }[] {
    return this.db
      .all('SELECT seat_id, start_at, end_at FROM board_mentions WHERE task_id = ? AND seq = ? ORDER BY start_at', taskId, seq)
      .map((r) => ({ seatId: r.seat_id, start: r.start_at, end: r.end_at }));
  }
  deliveriesFor(taskId: TaskId, seatId: SeatId, states: string[]): DeliveryRow[] {
    return this.db
      .all(
        `SELECT seq, seat_id, mode, state FROM deliveries WHERE task_id = ? AND seat_id = ? AND state IN (${placeholders(states.length)}) ORDER BY seq`,
        taskId,
        seatId,
        ...states,
      )
      .map((r) => ({ seq: r.seq, seatId: r.seat_id, mode: r.mode, state: r.state }));
  }
  pendingDeliveriesForSeats(seatIds: readonly SeatId[]): Map<SeatId, DeliveryRow[]> {
    const out = new Map<SeatId, DeliveryRow[]>();
    if (!seatIds.length) return out;
    for (let i = 0; i < seatIds.length; i += 400) {
      const batch = seatIds.slice(i, i + 400);
      const rows = this.db.all(
        `SELECT seq, seat_id, mode, state FROM deliveries WHERE state = 'pending' AND seat_id IN (${placeholders(batch.length)}) ORDER BY seq`,
        ...batch,
      );
      for (const r of rows) {
        const sid = r.seat_id as SeatId;
        let list = out.get(sid);
        if (!list) {
          list = [];
          out.set(sid, list);
        }
        list.push({ seq: r.seq, seatId: sid, mode: r.mode, state: r.state });
      }
    }
    return out;
  }
  markDeliveredUnknown(taskId: TaskId, seatId: SeatId): void {
    this.db.run(
      "UPDATE deliveries SET state = 'unknown_outcome' WHERE task_id = ? AND seat_id = ? AND state = 'delivered'",
      taskId,
      seatId,
    );
  }

  /** The single delivery-state write: each row must make a legal move (`util/delivery-transitions`), or nothing is written. */
  setDeliveryState(taskId: TaskId, seatId: SeatId, seqs: number[], state: DeliveryState, now: number): void {
    const from = deliveryStatesBefore(state);
    if (seqs.length)
      this.db.tx(() => {
        for (const seq of seqs) {
          const sql = `UPDATE deliveries SET state = ?, delivered_at = COALESCE(delivered_at, ?) WHERE task_id = ? AND seq = ? AND seat_id = ? AND state IN (${placeholders(from.length)})`;
          if (Number(this.db.run(sql, state, now, taskId, seq, seatId, ...from).changes) > 0) continue;
          const cur = this.db.get('SELECT state FROM deliveries WHERE task_id = ? AND seq = ? AND seat_id = ?', taskId, seq, seatId)?.state;
          if (cur !== undefined) throw new KernelError('conflict', `投递 ${taskId}#${seq}→${seatId} 不能从 ${cur} 变为 ${state}`);
        }
      });
  }
  stuckDeliveries(taskId: TaskId, seatId: SeatId): BoardSeq[] {
    return this.db
      .all(
        "SELECT seq FROM deliveries WHERE task_id = ? AND seat_id = ? AND state IN ('failed','unknown_outcome') ORDER BY seq",
        taskId,
        seatId,
      )
      .map((r) => r.seq as BoardSeq);
  }
  pendingDeliveryCount(taskId: TaskId): number {
    return Number(
      this.db.get(
        "SELECT COUNT(*) AS n FROM deliveries d JOIN seats s ON s.task_id = d.task_id AND s.id = d.seat_id WHERE d.task_id = ? AND d.state IN ('pending','delivered') AND s.lifecycle = 'active'",
        taskId,
      )?.n ?? 0,
    );
  }
  // Queued composer messages: implemented by `QueuedMessageRepo`.
  insertQueued(q: QueuedMessage): void {
    this.queued.insertQueued(q);
  }
  updateQueued(q: QueuedMessage): void {
    this.queued.updateQueued(q);
  }
  deleteQueued(taskId: TaskId, id: QueuedMessageId): boolean {
    return this.queued.deleteQueued(taskId, id);
  }
  getQueued(taskId: TaskId, id: QueuedMessageId): QueuedMessage | null {
    return this.queued.getQueued(taskId, id);
  }
  queuedByClientId(taskId: TaskId, cid: string): QueuedMessage | null {
    return this.queued.queuedByClientId(taskId, cid);
  }
  listQueued(taskId?: TaskId): QueuedMessage[] {
    return this.queued.listQueued(taskId);
  }

  // Search: implemented by `BoardSearchRepo`.
  reindexTaskTitle(taskId: TaskId, title: string): void {
    this.fts.reindexTaskTitle(taskId, title);
  }
  search(query: string, limit: number): SearchHit[] {
    return this.fts.search(query, limit);
  }
}
