import type {
  BoardActor, BoardEvent, BoardEventKind, BoardSeq, CheckpointPhase, ComposerRoute, QueuedMessage, QueuedMessageId, SearchHit, SeatId, TaskId, TurnId,
} from '@swarmide/shared';
import { j, pj, placeholders, type KernelDatabase, type Row } from './database';
import { scopedTurnActor, scopedTurnId } from '../util/turn-scope';

export interface DeliveryRow { seq: BoardSeq; seatId: SeatId; mode: string; state: string; }

const snippetAround = (body: string, q: string) => {
  const i = body.indexOf(q);
  return i < 0 ? body.slice(0, 60) : (i > 20 ? '…' : '') + body.slice(Math.max(0, i - 20), i + q.length + 40);
};

export class BoardQueueRepo {
  constructor(private readonly db: KernelDatabase) {}

  headSeq(taskId: TaskId): BoardSeq | null {
    return (this.db.get('SELECT MAX(seq) AS m FROM board_events WHERE task_id = ?', taskId)?.m ?? null) as BoardSeq | null;
  }

  appendEvent(e: {
    taskId: TaskId; kind: BoardEventKind; from: BoardActor; body: string; refs?: BoardSeq[];
    fromSnapshot?: BoardEvent['fromSnapshot']; payload?: unknown; turnId?: TurnId | null;
    route?: ComposerRoute | null; clientMessageId?: string | null; createdAt: number;
  }): BoardEvent {
    const seq = ((this.headSeq(e.taskId) ?? 0) + 1) as BoardSeq;
    const turnId = e.turnId !== undefined ? e.turnId : scopedTurnId(e);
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
      'INSERT INTO board_events(task_id, seq, kind, from_kind, from_seat_id, from_snapshot_json, body, refs_json, payload_json, route_json, client_message_id, turn_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      e.taskId, seq, e.kind, e.from.kind, e.from.kind === 'seat' ? e.from.seatId : null,
      fromSnapshot ? j(fromSnapshot) : null, e.body, j(e.refs ?? []),
      e.payload === undefined ? null : j(e.payload), e.route ? j(e.route) : null, e.clientMessageId ?? null, turnId ?? null, e.createdAt,
    );
    if (e.body.trim()) {
      const title = (this.db.get('SELECT title FROM tasks WHERE id = ?', e.taskId)?.title as string) ?? '';
      this.db.run('INSERT INTO search_fts(task_id, seq, title, body) VALUES (?,?,?,?)', e.taskId, seq, title, e.body);
    }
    return this.getEvent(e.taskId, seq)!;
  }

  getEvent(taskId: TaskId, seq: BoardSeq): BoardEvent | null {
    const r = this.db.get('SELECT * FROM board_events WHERE task_id = ? AND seq = ?', taskId, seq);
    return r ? this.toEvent(r) : null;
  }

  updateEventPayload(taskId: TaskId, seq: BoardSeq, payload: unknown): void {
    this.db.run('UPDATE board_events SET payload_json = ? WHERE task_id = ? AND seq = ?', j(payload), taskId, seq);
  }

  pendingGates(taskId: TaskId, types: readonly string[]): BoardEvent[] {
    if (!types.length) return [];
    return this.db.all(
      `SELECT * FROM board_events
       WHERE task_id = ? AND kind = 'gate'
         AND json_extract(payload_json, '$.status') = 'pending'
         AND json_extract(payload_json, '$.type') IN (${placeholders(types.length)})
       ORDER BY seq`,
      taskId, ...types,
    ).map((r) => this.toEvent(r));
  }

  scheduledQuotaWaits(taskId: TaskId): BoardEvent[] {
    return this.db.all(
      `SELECT * FROM board_events WHERE task_id = ? AND kind = 'gate'
       AND json_extract(payload_json, '$.type') = 'quota_blocked'
       AND json_extract(payload_json, '$.decisionOwner') = 'lead'
       AND json_extract(payload_json, '$.decision') = 'wait'
       AND json_extract(payload_json, '$.retryAttemptedAt') IS NULL
       ORDER BY seq DESC`,
      taskId,
    ).map((r) => this.toEvent(r));
  }

  proposal(taskId: TaskId, seq: BoardSeq): { status: 'pending' | 'approved' | 'rejected' } | null {
    const st = this.db.get("SELECT json_extract(payload_json, '$.status') AS status FROM board_events WHERE task_id = ? AND seq = ? AND kind = 'gate' AND json_extract(payload_json, '$.type') = 'staffing_proposal'", taskId, seq)?.status;
    return st === 'pending' || st === 'approved' || st === 'rejected' ? { status: st } : null;
  }

  lastSystemEvent(taskId: TaskId, type: string): BoardEvent | null {
    const r = this.db.get("SELECT * FROM board_events WHERE task_id = ? AND kind = 'system' AND json_extract(payload_json, '$.type') = ? ORDER BY seq DESC LIMIT 1", taskId, type);
    return r ? this.toEvent(r) : null;
  }

  lastCheckpointRollback(taskId: TaskId, seatId: SeatId, beforeSeq: number): BoardEvent | null {
    const row = this.db.get(
      `SELECT * FROM board_events WHERE task_id = ? AND seq < ? AND kind = 'system'
        AND json_extract(payload_json, '$.type') = 'checkpoint_rollback'
        AND (json_extract(payload_json, '$.seatId') = ?
          OR EXISTS (SELECT 1 FROM json_each(payload_json, '$.seatIds') WHERE value = ?))
        ORDER BY seq DESC LIMIT 1`,
      taskId, beforeSeq, seatId, seatId,
    );
    return row ? this.toEvent(row) : null;
  }

  latestMemberCheckpoint(taskId: TaskId, seatId: SeatId, phase: CheckpointPhase): BoardSeq | null {
    const row = this.db.get(
      `SELECT seq FROM board_events WHERE task_id = ? AND kind = 'agent_message' AND from_seat_id = ?
        AND json_extract(payload_json, ?) = 1 ORDER BY seq DESC LIMIT 1`,
      taskId, seatId, `$.checkpoint.${phase}`,
    );
    return row ? row.seq as BoardSeq : null;
  }

  checkpointConversation(taskId: TaskId, seatId: SeatId, afterSeq: number, beforeSeq: number, limit: number): BoardEvent[] {
    return this.db.all(
      `SELECT e.* FROM board_events e WHERE e.task_id = ? AND e.seq > ? AND e.seq < ?
        AND e.kind IN ('user_message', 'agent_message', 'handoff') AND trim(e.body) <> ''
        AND (e.from_seat_id = ? OR EXISTS (
          SELECT 1 FROM deliveries d WHERE d.task_id = e.task_id AND d.seq = e.seq AND d.seat_id = ? AND d.state = 'consumed'
        )) ORDER BY e.seq DESC LIMIT ?`,
      taskId, afterSeq, beforeSeq, seatId, seatId, limit,
    ).map((row) => this.toEvent(row));
  }

  assignmentEventRefs(taskId: TaskId, assignmentId: string, previousRound: number): BoardSeq[] {
    return this.db.all(
      "SELECT seq FROM board_events WHERE task_id = ? AND json_extract(payload_json, '$.assignmentId') = ? AND ((kind = 'handoff' AND json_extract(payload_json, '$.type') = 'assign') OR (kind = 'review_verdict' AND json_extract(payload_json, '$.round') = ?)) ORDER BY seq",
      taskId, assignmentId, previousRound,
    ).map((r) => r.seq as BoardSeq);
  }

  deliveryCheckEvents(taskId: TaskId, assignmentId: string, round: number): BoardEvent[] {
    return this.db.all(
      "SELECT * FROM board_events WHERE task_id = ? AND json_extract(payload_json, '$.assignmentId') = ? AND json_extract(payload_json, '$.round') = ? AND ((kind = 'system' AND json_extract(payload_json, '$.type') = 'delivery_check_prepared') OR (kind = 'handoff' AND json_extract(payload_json, '$.type') = 'delivery_check_failed') OR (kind = 'review_request' AND json_type(payload_json, '$.verification') = 'object')) ORDER BY seq",
      taskId, assignmentId, round,
    ).map((r) => this.toEvent(r));
  }

  reviewRoundEvents(taskId: TaskId, assignmentId: string, round: number): BoardEvent[] {
    return this.db.all(
      "SELECT * FROM board_events WHERE task_id = ? AND json_extract(payload_json, '$.assignmentId') = ? AND json_extract(payload_json, '$.round') = ? AND (kind = 'review_request' OR (kind = 'system' AND from_kind = 'kernel' AND json_extract(payload_json, '$.type') = 'review_check_result')) ORDER BY seq",
      taskId, assignmentId, round,
    ).map((r) => this.toEvent(r));
  }

  eventByClientId(taskId: TaskId, clientMessageId: string): { event: BoardEvent; route: ComposerRoute | null } | null {
    const r = this.db.get('SELECT * FROM board_events WHERE task_id = ? AND client_message_id = ?', taskId, clientMessageId);
    return r ? { event: this.toEvent(r), route: pj<ComposerRoute | null>(r.route_json, null) } : null;
  }

  page(taskId: TaskId, beforeSeq: BoardSeq | undefined, limit: number): BoardEvent[] {
    const rows = beforeSeq
      ? this.db.all('SELECT * FROM board_events WHERE task_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?', taskId, beforeSeq, limit)
      : this.db.all('SELECT * FROM board_events WHERE task_id = ? ORDER BY seq DESC LIMIT ?', taskId, limit);
    return rows.reverse().map((r) => this.toEvent(r));
  }

  eventsAfter(taskId: TaskId, seq: number, limit = 200): BoardEvent[] {
    return this.db.all('SELECT * FROM board_events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?', taskId, seq, limit).map((r) => this.toEvent(r));
  }

  eventsBySeqs(taskId: TaskId, seqs: number[]): BoardEvent[] {
    if (!seqs.length) return [];
    return this.db.all(`SELECT * FROM board_events WHERE task_id = ? AND seq IN (${placeholders(seqs.length)}) ORDER BY seq`, taskId, ...seqs).map((r) => this.toEvent(r));
  }

  private toEvent(r: Row): BoardEvent {
    const to = this.db.all('SELECT seat_id FROM deliveries WHERE task_id = ? AND seq = ? ORDER BY seat_id', r.task_id, r.seq).map((x) => x.seat_id as SeatId);
    const from: BoardActor = r.from_kind === 'seat' ? { kind: 'seat', seatId: r.from_seat_id } : r.from_kind === 'user' ? { kind: 'user' } : { kind: 'kernel' };
    return {
      taskId: r.task_id, seq: r.seq, kind: r.kind, from, to, body: r.body, refs: pj<BoardSeq[]>(r.refs_json, []),
      fromSnapshot: pj(r.from_snapshot_json, null), payload: pj(r.payload_json, null), turnId: r.turn_id ?? null, createdAt: r.created_at,
    };
  }

  insertDelivery(taskId: TaskId, seq: BoardSeq, seatId: SeatId, mode: 'direct' | 'lead' | 'focus' | 'mention_ref' | 'handoff' | 'broadcast'): void {
    this.db.run("INSERT INTO deliveries(task_id, seq, seat_id, mode, state) VALUES (?,?,?,?,'pending')", taskId, seq, seatId, mode);
  }
  insertMention(taskId: TaskId, seq: BoardSeq, seatId: SeatId, start: number, end: number): void {
    this.db.run('INSERT INTO board_mentions(task_id, seq, seat_id, start_at, end_at) VALUES (?,?,?,?,?)', taskId, seq, seatId, start, end);
  }
  mentionsOf(taskId: TaskId, seq: BoardSeq): { seatId: SeatId; start: number; end: number }[] {
    return this.db.all('SELECT seat_id, start_at, end_at FROM board_mentions WHERE task_id = ? AND seq = ? ORDER BY start_at', taskId, seq).map((r) => ({ seatId: r.seat_id, start: r.start_at, end: r.end_at }));
  }
  deliveriesFor(taskId: TaskId, seatId: SeatId, states: string[]): DeliveryRow[] {
    return this.db.all(`SELECT seq, seat_id, mode, state FROM deliveries WHERE task_id = ? AND seat_id = ? AND state IN (${placeholders(states.length)}) ORDER BY seq`, taskId, seatId, ...states)
      .map((r) => ({ seq: r.seq, seatId: r.seat_id, mode: r.mode, state: r.state }));
  }
  setDeliveryState(taskId: TaskId, seatId: SeatId, seqs: number[], state: 'pending' | 'delivered' | 'consumed' | 'failed' | 'unknown_outcome', now: number): void {
    for (const seq of seqs) this.db.run('UPDATE deliveries SET state = ?, delivered_at = COALESCE(delivered_at, ?) WHERE task_id = ? AND seq = ? AND seat_id = ?', state, now, taskId, seq, seatId);
  }
  stuckDeliveries(taskId: TaskId, seatId: SeatId): BoardSeq[] {
    return this.db.all("SELECT seq FROM deliveries WHERE task_id = ? AND seat_id = ? AND state IN ('failed','unknown_outcome') ORDER BY seq", taskId, seatId).map((r) => r.seq as BoardSeq);
  }
  pendingDeliveryCount(taskId: TaskId): number {
    return Number(this.db.get("SELECT COUNT(*) AS n FROM deliveries d JOIN seats s ON s.task_id = d.task_id AND s.id = d.seat_id WHERE d.task_id = ? AND d.state IN ('pending','delivered') AND s.lifecycle = 'active'", taskId)?.n ?? 0);
  }

  insertQueued(q: QueuedMessage): void {
    this.db.run(
      'INSERT INTO queued_messages(id, task_id, seat_id, client_message_id, route_json, draft_json, reason, rejections_json, send_now_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      q.id, q.taskId, q.seatId, q.clientMessageId, j(q.route), j({ text: q.text, mentions: q.mentions, focusSeatId: q.focusSeatId, attachments: q.attachments }),
      q.reason, j(q.rejections), q.sendNowAt, q.createdAt, q.updatedAt,
    );
  }
  updateQueued(q: QueuedMessage): void {
    this.db.run(
      'UPDATE queued_messages SET seat_id = ?, route_json = ?, draft_json = ?, reason = ?, rejections_json = ?, send_now_at = ?, updated_at = ? WHERE id = ? AND task_id = ?',
      q.seatId, j(q.route), j({ text: q.text, mentions: q.mentions, focusSeatId: q.focusSeatId, attachments: q.attachments }),
      q.reason, j(q.rejections), q.sendNowAt, q.updatedAt, q.id, q.taskId,
    );
  }
  deleteQueued(taskId: TaskId, id: QueuedMessageId): boolean { return Number(this.db.run('DELETE FROM queued_messages WHERE id = ? AND task_id = ?', id, taskId).changes) > 0; }
  getQueued(taskId: TaskId, id: QueuedMessageId): QueuedMessage | null { const r = this.db.get('SELECT * FROM queued_messages WHERE id = ? AND task_id = ?', id, taskId); return r ? this.toQueued(r) : null; }
  queuedByClientId(taskId: TaskId, cid: string): QueuedMessage | null { const r = this.db.get('SELECT * FROM queued_messages WHERE task_id = ? AND client_message_id = ?', taskId, cid); return r ? this.toQueued(r) : null; }
  listQueued(taskId?: TaskId): QueuedMessage[] {
    const order = 'ORDER BY (send_now_at IS NULL), send_now_at, created_at, rowid';
    return (taskId ? this.db.all(`SELECT * FROM queued_messages WHERE task_id = ? ${order}`, taskId) : this.db.all(`SELECT * FROM queued_messages ${order}`)).map((r) => this.toQueued(r));
  }

  private toQueued(r: Row): QueuedMessage {
    const d = pj<{ text?: string; mentions?: QueuedMessage['mentions']; focusSeatId?: SeatId | null; attachments?: QueuedMessage['attachments'] }>(r.draft_json, {});
    return {
      id: r.id, taskId: r.task_id, seatId: r.seat_id, route: pj(r.route_json, { mode: 'lead', mentions: [] } as ComposerRoute),
      clientMessageId: r.client_message_id, text: d.text ?? '', mentions: d.mentions ?? [], focusSeatId: d.focusSeatId ?? null,
      attachments: d.attachments ?? [], reason: r.reason, rejections: pj(r.rejections_json, []), sendNowAt: r.send_now_at ?? null,
      createdAt: r.created_at, updatedAt: r.updated_at,
    };
  }

  reindexTaskTitle(taskId: TaskId, title: string): void {
    this.db.run('DELETE FROM search_fts WHERE task_id = ? AND seq IS NULL', taskId);
    this.db.run('INSERT INTO search_fts(task_id, seq, title, body) VALUES (?,?,?,?)', taskId, null, title, title);
    this.db.run('UPDATE search_fts SET title = ? WHERE task_id = ?', title, taskId);
  }

  search(query: string, limit: number): SearchHit[] {
    const q = query.trim();
    if (!q) return [];
    if ([...q].length >= 3) {
      return this.db.all("SELECT task_id, seq, title, snippet(search_fts, 3, '[', ']', '…', 12) AS snip FROM search_fts WHERE search_fts MATCH ? ORDER BY rank LIMIT ?", `"${q.replace(/"/g, '""')}"`, limit)
        .map((r) => ({ taskId: r.task_id, seq: r.seq ?? null, title: r.title, snippet: r.snip }));
    }
    const like = `%${q.replace(/[%_\\]/g, (c) => '\\' + c)}%`;
    const titles = this.db.all("SELECT id, title FROM tasks WHERE title LIKE ? ESCAPE '\\' ORDER BY updated_at DESC LIMIT ?", like, limit).map((r) => ({ taskId: r.id, seq: null, title: r.title, snippet: r.title }));
    const events = this.db.all("SELECT b.task_id, b.seq, t.title, b.body FROM (SELECT * FROM board_events ORDER BY created_at DESC LIMIT 5000) b JOIN tasks t ON t.id = b.task_id WHERE b.body LIKE ? ESCAPE '\\' ORDER BY b.created_at DESC LIMIT ?", like, limit)
      .map((r) => ({ taskId: r.task_id, seq: r.seq, title: r.title, snippet: snippetAround(String(r.body), q) }));
    return [...titles, ...events].slice(0, limit) as SearchHit[];
  }
}
