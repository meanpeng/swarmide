import type { RequestActivity } from './requestActivity';
import { parseGatePayload, type BoardEvent } from '@swarmide/shared';
import { timelineGap, turnItemSeqs, type TimelineGap, type TimelineItem, type TurnTimelineItem } from './mainline';
import { VIRTUALIZE_THRESHOLD } from './virtualWindow';

const GAP_CLASS: Record<TimelineGap, string> = { none: '', tight: 'mt-1', normal: 'mt-5', loose: 'mt-6' };

type CollabTimelineItem = Extract<TimelineItem, { type: 'collab' }>;

export type FlatTimelineRow =
  | { kind: 'activity'; key: string; item: RequestActivity; expanded: boolean; seqs: readonly number[]; gap: string }
  | { kind: 'event'; key: string; ev: BoardEvent; seqs: readonly number[]; gap: string }
  | { kind: 'turn'; key: string; item: TurnTimelineItem; seqs: readonly number[]; gap: string }
  | { kind: 'collab-inline'; key: string; item: CollabTimelineItem; expanded: boolean; seqs: readonly number[]; gap: string }
  | { kind: 'collab-head'; key: string; item: CollabTimelineItem; expanded: boolean; seqs: readonly number[]; gap: string }
  | { kind: 'collab-event'; key: string; ev: BoardEvent; runKey: number; seqs: readonly number[]; gap: string };

/**
 * Computes the effective row count (including expanded collab children) to decide whether
 * virtualization activates, then builds the flat row list:
 * - Below threshold: keeps expanded collab runs inline so existing nested DOM selectors stay intact.
 * - Above threshold: flattens expanded collab runs into head + child rows so every event is virtualized.
 */
export function buildFlatTimelineRows(
  groups: readonly (TimelineItem | RequestActivity)[] | null,
  visibleEvents: readonly BoardEvent[],
  expandedRuns: ReadonlySet<number>,
  threshold = VIRTUALIZE_THRESHOLD,
): FlatTimelineRow[] {
  if (!groups) {
    return visibleEvents.map((ev) => ({ kind: 'event', key: `ev-${ev.seq}`, ev, seqs: [ev.seq], gap: '' }));
  }

  const shownTimelineItems = groups.flatMap((item): (TimelineItem | RequestActivity)[] =>
    item.type === 'activity' && expandedRuns.has(item.key) ? [item, ...item.items] : [item],
  );
  let effectiveCount = 0;
  for (const item of shownTimelineItems) {
    effectiveCount += item.type === 'collab' && expandedRuns.has(item.key) ? 1 + item.events.length : 1;
  }
  const shouldFlattenCollab = effectiveCount > threshold;

  const rows: FlatTimelineRow[] = [];
  for (let i = 0; i < shownTimelineItems.length; i++) {
    const item = shownTimelineItems[i]!;
    const prev = shownTimelineItems[i - 1];
    if (item.type === 'activity') {
      const expanded = expandedRuns.has(item.key);
      rows.push({ kind: 'activity', key: 'run-' + item.key, item, expanded, seqs: expanded ? [] : item.seqs, gap: prev ? 'mt-3' : '' });
      continue;
    }
    const gap = prev?.type === 'activity' ? 'mt-3' : GAP_CLASS[timelineGap(prev ?? null, item)];
    if (item.type === 'event') {
      rows.push({ kind: 'event', key: `ev-${item.ev.seq}`, ev: item.ev, seqs: [item.ev.seq], gap });
    } else if (item.type === 'turn') {
      rows.push({ kind: 'turn', key: `turn-${item.key}`, item, seqs: turnItemSeqs(item), gap });
    } else if (shouldFlattenCollab && expandedRuns.has(item.key)) {
      rows.push({ kind: 'collab-head', key: `run-${item.key}`, item, expanded: true, seqs: [], gap });
      for (const ev of item.events) {
        rows.push({ kind: 'collab-event', key: `run-${item.key}-ev-${ev.seq}`, ev, runKey: item.key, seqs: [ev.seq], gap: '' });
      }
    } else {
      rows.push({
        kind: 'collab-inline',
        key: `run-${item.key}`,
        item,
        expanded: expandedRuns.has(item.key),
        seqs: item.events.map((e) => e.seq),
        gap,
      });
    }
  }
  return rows;
}

/** True if the event carries a pending interactive gate card whose local draft/selection state must survive scrolling. */
function isPendingInteractiveGateEvent(ev: BoardEvent): boolean {
  if (ev.kind !== 'gate') return false;
  const gate = parseGatePayload(ev.payload);
  if (!gate) return false;
  if (gate.type === 'merge_preview') return gate.status !== 'merged';
  if ('status' in gate) return gate.status === 'pending';
  return false;
}

/** Computes the set of row indices that should stay mounted offscreen to preserve uncommitted local edits. */
export function computePinnedRowIndices(rows: readonly FlatTimelineRow[], dirtyRowKeys: ReadonlySet<string>): ReadonlySet<number> {
  const pinned = new Set<number>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (dirtyRowKeys.has(row.key)) {
      pinned.add(i);
      continue;
    }
    if ((row.kind === 'event' || row.kind === 'collab-event') && isPendingInteractiveGateEvent(row.ev)) {
      pinned.add(i);
    }
  }
  return pinned;
}

/** Finds the index of the flat row containing `targetSeq`, or `null` if absent. */
export function findFlatRowIndexBySeq(rows: readonly FlatTimelineRow[], targetSeq: number): number | null {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.seqs.includes(targetSeq)) return i;
  }
  return null;
}
