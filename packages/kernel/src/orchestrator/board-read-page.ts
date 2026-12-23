import type { BoardSeq } from '@swarmide/shared';

/**
 * Antigravity saves tool results over about 10 KB to its private store, which its seats are not allowed to read. Results for
 * those seats are therefore cut to this size and continued on request.
 */
export const ANTIGRAVITY_RESULT_BYTES = 8_000;
const HINT_BYTES = 400;

type CompactEvent = Record<string, unknown>;
interface BoardReadPage {
  events: CompactEvent[];
  nextSince?: BoardSeq;
  note?: string;
}

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** Longest prefix of `text` whose JSON form fits in `budget` bytes; never splits a surrogate pair and always advances. */
function prefixWithin(text: string, budget: number): string {
  let lo = 0,
    hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  let end = Math.max(lo, Math.min(500, text.length));
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** Starts the first event's body at `offset`, then keeps what fits in `limit` bytes and says how to read the rest. */
export function fitBoardRead(page: BoardReadPage, opts: { limit: number; offset: number; bySeqs: boolean }): BoardReadPage {
  const { limit, offset, bySeqs } = opts;
  const all = page.events.map((e, i) => (i === 0 && offset > 0 && typeof e.body === 'string' ? { ...e, body: e.body.slice(offset) } : e));
  if (bytes({ ...page, events: all }) <= limit) return { ...page, events: all };
  const kept: CompactEvent[] = [];
  let left = limit - HINT_BYTES;
  for (const e of all) {
    const size = bytes(e) + 1;
    if (kept.length && size > left) break;
    kept.push(e);
    left -= size;
  }
  const notes: string[] = [];
  const first = kept[0]!;
  if (left < 0 && typeof first.body === 'string') {
    const part = prefixWithin(first.body, bytes(first.body) + left);
    if (part.length < first.body.length) {
      kept[0] = { ...first, body: part };
      notes.push(`#${first.seq} 正文未完，用 board_read(seqs=[${first.seq}], offset=${offset + part.length}) 继续`);
    }
  }
  const rest = all.slice(kept.length).map((e) => e.seq);
  if (rest.length && bySeqs) notes.push(`未返回的记录用 board_read(seqs=[${rest.join(',')}]) 读取`);
  else if (rest.length) notes.push('后面还有记录，用 nextSince 继续');
  return {
    events: kept,
    ...(bySeqs ? {} : { nextSince: (rest.length ? kept.at(-1)!.seq : page.nextSince) as BoardSeq | undefined }),
    ...(notes.length ? { note: notes.join('；') } : {}),
  };
}
