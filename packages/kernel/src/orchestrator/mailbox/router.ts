/**
 * Composer routing (ARCHITECTURE §7) — the ONE resolver shared by `composer/previewRoute` and `composer/send`.
 * - A single `@seat` at the very start (leading whitespace allowed) -> `direct` to that seat.
 * - Mentions mid-sentence or several mentions -> `lead`, mentions travel as structured references.
 * - No mention + focused member view -> `focus`; otherwise the lead.
 * Any mention (or focus target) that is unknown, from another task, not yet approved or dismissed is a rejection:
 * the caller must not write anything and must not fall back to the lead.
 */
import type { ComposerDraft, ComposerRoute, DraftMention, MentionRejection, Seat, SeatId, TaskId } from '@swarmide/shared';
import type { Store } from '../../db/store';
import { KernelError } from '../../errors';

export interface RouteResolution {
  route: ComposerRoute | null;
  rejections: MentionRejection[];
  /** Validated mentions in text order (only meaningful when there are no rejections). */
  mentions: DraftMention[];
  leadSeatId: SeatId;
}

function rejectionFor(store: Store, taskId: TaskId, seatId: SeatId, handle: string): MentionRejection | null {
  const seat = store.tasks.getSeat(taskId, seatId);
  if (!seat) return { seatId, handle, reason: store.tasks.findSeatAnyTask(seatId) ? 'not_in_task' : 'unknown_seat' };
  if (seat.lifecycle === 'dismissed') return { seatId, handle, reason: 'dismissed' };
  if (seat.lifecycle !== 'active') return { seatId, handle, reason: 'not_active' };
  return null;
}

export function resolveRoute(store: Store, draft: ComposerDraft): RouteResolution {
  const task = store.tasks.getTask(draft.taskId);
  if (!task) throw new KernelError('not_found', `task ${draft.taskId} not found`);
  if (typeof draft.text !== 'string') throw new KernelError('bad_request', 'text must be a string');
  const mentions = [...(draft.mentions ?? [])].sort((a, b) => a.start - b.start);
  for (const m of mentions) {
    if (!(Number.isInteger(m.start) && Number.isInteger(m.end) && m.start >= 0 && m.end > m.start && m.end <= draft.text.length))
      throw new KernelError('bad_request', `mention offsets out of range for @${m.handle}`);
  }
  const rejections: MentionRejection[] = [];
  for (const m of mentions) {
    const r = rejectionFor(store, draft.taskId, m.seatId, m.handle);
    if (r && !rejections.some((x) => x.seatId === r.seatId)) rejections.push(r);
  }
  let focus: Seat | null = null;
  if (draft.focusSeatId) {
    const r = rejectionFor(store, draft.taskId, draft.focusSeatId, store.tasks.findSeatAnyTask(draft.focusSeatId)?.handle ?? '');
    if (r) rejections.push(r);
    else focus = store.tasks.getSeat(draft.taskId, draft.focusSeatId);
  }
  if (rejections.length > 0) return { route: null, rejections, mentions, leadSeatId: task.leadSeatId };

  const lead = task.leadSeatId;
  const memberMentions = [...new Set(mentions.map((m) => m.seatId).filter((id) => id !== lead))];
  let route: ComposerRoute;
  const first = mentions[0];
  if (mentions.length === 1 && first && draft.text.slice(0, first.start).trim() === '') {
    route = first.seatId === lead ? { mode: 'lead', mentions: [] } : { mode: 'direct', seatId: first.seatId };
  } else if (mentions.length > 0) {
    route = { mode: 'lead', mentions: memberMentions };
  } else if (focus && focus.role === 'member') {
    route = { mode: 'focus', seatId: focus.id };
  } else {
    route = { mode: 'lead', mentions: [] };
  }
  return { route, rejections: [], mentions, leadSeatId: lead };
}
