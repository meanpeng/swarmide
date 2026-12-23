import { useMemo } from 'react';
import type { DraftAttachment, SeatId, TaskId } from '@swarmide/shared';
import type { SerializedDraft, TipTapNodeLike } from '../../lib/composerUtils';
import { useSwarmStoreState } from '../../store/SwarmContext';

type Draft = SerializedDraft & { attachments: DraftAttachment[] };
const empty = (): Draft => ({ text: '', mentions: [], attachments: [] });
const prefix = 'swarmide.composer.';
const name = (id: TaskId | null) => prefix + (id === null ? 'new' : 'task.' + id);

function validDraft(value: unknown): value is Draft {
  if (!value || typeof value !== 'object' || !('text' in value) || typeof value.text !== 'string') return false;
  const text = value.text;
  return (
    'mentions' in value &&
    Array.isArray(value.mentions) &&
    value.mentions.every(
      (m) =>
        m &&
        typeof m.seatId === 'string' &&
        typeof m.handle === 'string' &&
        Number.isInteger(m.start) &&
        Number.isInteger(m.end) &&
        m.start >= 0 &&
        m.end <= text.length &&
        text.slice(m.start, m.end) === '@' + m.handle,
    ) &&
    'attachments' in value &&
    Array.isArray(value.attachments) &&
    value.attachments.every(
      (a) =>
        a &&
        typeof a.id === 'string' &&
        typeof a.name === 'string' &&
        typeof a.path === 'string' &&
        a.path.startsWith('/') &&
        ['file', 'image'].includes(a.kind) &&
        (a.relativePath === undefined || typeof a.relativePath === 'string') &&
        (a.mimeType === undefined || typeof a.mimeType === 'string') &&
        (a.sizeBytes === undefined || typeof a.sizeBytes === 'number'),
    )
  );
}

export function draftDoc({ text, mentions }: SerializedDraft): TipTapNodeLike {
  const content: TipTapNodeLike[] = [];
  function append(s: string) {
    s.split(/\r\n?|\n/).forEach((line, i) => {
      if (i) content.push({ type: 'hardBreak' });
      if (line) content.push({ type: 'text', text: line });
    });
  }
  let offset = 0;
  for (const m of mentions) {
    if (m.start < offset || text.slice(m.start, m.end) !== '@' + m.handle) continue;
    append(text.slice(offset, m.start));
    content.push({ type: 'mention', attrs: { id: m.seatId, label: m.handle } });
    offset = m.end;
  }
  append(text.slice(offset));
  return { type: 'doc', content: [{ type: 'paragraph', content }] };
}

// Keep the send attempt with its task even while the chat tab is unmounted.
export class DraftBook {
  private entries = new Map<TaskId | null, Draft>();
  private order: string[] = [];
  private listeners = new Set<() => void>();
  private statuses = new Map<TaskId | null, { sending: boolean; error: string | null }>();
  private idle: { sending: boolean; error: string | null } = { sending: false, error: null };
  readonly pendingIds = new Map<string, string>();
  constructor(private current: () => TaskId | null) {
    try {
      const index: unknown = JSON.parse(localStorage.getItem(prefix + 'index') ?? '[]');
      if (Array.isArray(index)) this.order = index.filter((k) => typeof k === 'string' && k.startsWith(prefix + 'task.'));
    } catch {
      /* Storage may be disabled. */
    }
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  status = (id: TaskId | null) => this.statuses.get(id) ?? this.idle;
  updateStatus(id: TaskId | null, patch: Partial<typeof this.idle>) {
    const prev = this.status(id);
    const next = { ...prev, ...patch };
    if (next.sending === prev.sending && next.error === prev.error) return;
    if (!next.sending && !next.error) this.statuses.delete(id);
    else this.statuses.set(id, next);
    this.notify();
  }
  private notify() {
    this.listeners.forEach((fn) => fn());
  }
  get(id: TaskId | null) {
    const cached = this.entries.get(id);
    if (cached) return cached;
    let draft = empty();
    try {
      const value: unknown = JSON.parse(localStorage.getItem(name(id)) ?? 'null');
      if (validDraft(value)) draft = value;
    } catch {
      /* Ignore malformed or inaccessible data. */
    }
    this.entries.set(id, draft);
    return draft;
  }
  write(id: TaskId | null, draft: Draft) {
    this.entries.set(id, draft);
    const key = name(id);
    const keep = draft.text.length > 0 || draft.attachments.length > 0;
    this.order = this.order.filter((k) => k !== key);
    if (keep && id) this.order.push(key);
    try {
      while (this.order.length > 100) {
        const index = this.order.findIndex((k) => k !== name(this.current()));
        const old = this.order.splice(index, 1)[0]!;
        this.entries.delete(old.slice((prefix + 'task.').length) as TaskId);
        localStorage.removeItem(old);
      }
      if (keep) localStorage.setItem(key, JSON.stringify(draft));
      else localStorage.removeItem(key);
      localStorage.setItem(prefix + 'index', JSON.stringify(this.order));
    } catch {
      /* In-memory edits remain available even over quota. */
    }
    this.notify();
  }
  append(id: TaskId | null, incoming: Partial<Draft>) {
    const prev = this.get(id);
    const prefix = prev.text + (prev.text && incoming.text ? '\n\n' : '');
    const attachments = [...prev.attachments];
    for (const item of incoming.attachments ?? []) if (!attachments.some((a) => a.path === item.path)) attachments.push(item);
    this.write(id, {
      text: prefix + (incoming.text ?? ''),
      mentions: [
        ...prev.mentions,
        ...(incoming.mentions ?? []).map((m) => ({ ...m, start: m.start + prefix.length, end: m.end + prefix.length })),
      ],
      attachments,
    });
  }
  transfer(id: TaskId, ids: Partial<Record<SeatId, SeatId>>) {
    const draft = this.get(null);
    this.updateStatus(id, { sending: true });
    this.write(id, { ...draft, mentions: draft.mentions.map((m) => ({ ...m, seatId: ids[m.seatId] ?? m.seatId })) });
    this.write(null, empty());
    this.updateStatus(null, { sending: false });
    return this.get(id);
  }
  clearIfUnchanged(id: TaskId, sent: Draft) {
    if (this.get(id) === sent) this.write(id, empty());
  }
}
const books = new WeakMap<ReturnType<typeof useSwarmStoreState>, DraftBook>();
export function useDraftBook() {
  const state = useSwarmStoreState();
  return useMemo(() => {
    let book = books.get(state);
    if (!book) {
      book = new DraftBook(() => state().activeTaskId);
      books.set(state, book);
    }
    return book;
  }, [state]);
}
