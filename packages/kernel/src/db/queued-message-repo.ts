import type { ComposerRoute, QueuedMessage, QueuedMessageId, SeatId, TaskId } from '@swarmide/shared';
import { j, pj, type KernelDatabase, type Row } from './database';

/** Composer messages held back until their target seat can take them (`queued_messages`). */
export class QueuedMessageRepo {
  constructor(private readonly db: KernelDatabase) {}

  insertQueued(q: QueuedMessage): void {
    this.db.run(
      'INSERT INTO queued_messages(id, task_id, seat_id, client_message_id, route_json, draft_json, reason, rejections_json, send_now_at, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      q.id,
      q.taskId,
      q.seatId,
      q.clientMessageId,
      j(q.route),
      j({ text: q.text, mentions: q.mentions, focusSeatId: q.focusSeatId, attachments: q.attachments }),
      q.reason,
      j(q.rejections),
      q.sendNowAt,
      q.createdAt,
      q.updatedAt,
    );
  }
  updateQueued(q: QueuedMessage): void {
    this.db.run(
      'UPDATE queued_messages SET seat_id = ?, route_json = ?, draft_json = ?, reason = ?, rejections_json = ?, send_now_at = ?, updated_at = ? WHERE id = ? AND task_id = ?',
      q.seatId,
      j(q.route),
      j({ text: q.text, mentions: q.mentions, focusSeatId: q.focusSeatId, attachments: q.attachments }),
      q.reason,
      j(q.rejections),
      q.sendNowAt,
      q.updatedAt,
      q.id,
      q.taskId,
    );
  }
  deleteQueued(taskId: TaskId, id: QueuedMessageId): boolean {
    return Number(this.db.run('DELETE FROM queued_messages WHERE id = ? AND task_id = ?', id, taskId).changes) > 0;
  }
  getQueued(taskId: TaskId, id: QueuedMessageId): QueuedMessage | null {
    const r = this.db.get('SELECT * FROM queued_messages WHERE id = ? AND task_id = ?', id, taskId);
    return r ? toQueued(r) : null;
  }
  queuedByClientId(taskId: TaskId, cid: string): QueuedMessage | null {
    const r = this.db.get('SELECT * FROM queued_messages WHERE task_id = ? AND client_message_id = ?', taskId, cid);
    return r ? toQueued(r) : null;
  }
  listQueued(taskId?: TaskId): QueuedMessage[] {
    const order = 'ORDER BY (send_now_at IS NULL), send_now_at, created_at, rowid';
    return (
      taskId
        ? this.db.all(`SELECT * FROM queued_messages WHERE task_id = ? ${order}`, taskId)
        : this.db.all(`SELECT * FROM queued_messages ${order}`)
    ).map((r) => toQueued(r));
  }
}

function toQueued(r: Row): QueuedMessage {
  const d = pj<{
    text?: string;
    mentions?: QueuedMessage['mentions'];
    focusSeatId?: SeatId | null;
    attachments?: QueuedMessage['attachments'];
  }>(r.draft_json, {});
  return {
    id: r.id,
    taskId: r.task_id,
    seatId: r.seat_id,
    route: pj(r.route_json, { mode: 'lead', mentions: [] } as ComposerRoute),
    clientMessageId: r.client_message_id,
    text: d.text ?? '',
    mentions: d.mentions ?? [],
    focusSeatId: d.focusSeatId ?? null,
    attachments: d.attachments ?? [],
    reason: r.reason,
    rejections: pj(r.rejections_json, []),
    sendNowAt: r.send_now_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}
