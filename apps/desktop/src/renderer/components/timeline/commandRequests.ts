import type { AssignmentId, BoardEvent, BoardEventMeta, CommandRequestState, SeatId, SystemPayloadOf } from '@swarmide/shared';
import { groupTimelineItems, type TimelineItem } from './mainline';

type CommandPayload = SystemPayloadOf<'command_request'> | SystemPayloadOf<'command_claim'> | SystemPayloadOf<'command_response'>;

export interface CommandRequestBundle {
  requestId: string;
  assignmentId: AssignmentId | null;
  seatId: SeatId | null;
  request: { ev: BoardEvent; payload: SystemPayloadOf<'command_request'> } | null;
  claim: { ev: BoardEvent; payload: SystemPayloadOf<'command_claim'> } | null;
  response: { ev: BoardEvent; payload: SystemPayloadOf<'command_response'> } | null;
  state: CommandRequestState | null;
  events: BoardEvent[];
  primarySeq: number;
  seqs: number[];
}

export interface CommandRequestIndex {
  bundleByPrimarySeq: Map<number, CommandRequestBundle>;
  secondarySeqToPrimary: Map<number, number>;
  secondarySeqs: Set<number>;
}

function commandPayload(ev: BoardEventMeta): CommandPayload | null {
  if (ev.kind !== 'system') return null;
  const p = ev.payload;
  return p?.type === 'command_request' || p?.type === 'command_claim' || p?.type === 'command_response' ? p : null;
}

/** Latest kernel projection wins, including when an older history page arrives after a live result. */
function commandStates(events: readonly BoardEvent[]): ReadonlyMap<string, CommandRequestState> {
  const states = new Map<string, CommandRequestState>();
  for (const ev of events) {
    const p = commandPayload(ev);
    const state = ev.kind === 'system' ? ev.commandState : undefined;
    if (!p || !state) continue;
    const previous = states.get(p.requestId);
    if (!previous || state.asOfSeq > previous.asOfSeq) states.set(p.requestId, state);
  }
  return states;
}

/**
 * Progressively merges `command_request` / `command_claim` / `command_response` events sharing the same
 * typed `requestId` into one bundle anchored at the earliest visible event (`primarySeq`).
 * Handles pagination (partial records merged once earlier pages load) and live arrival.
 */
export function buildCommandRequestIndex(
  events: readonly BoardEvent[],
  projectedEvents: readonly BoardEvent[] = events,
): CommandRequestIndex {
  const states = commandStates(projectedEvents);
  const byRequestId = new Map<string, CommandRequestBundle>();

  for (const ev of events) {
    const parsed = commandPayload(ev);
    if (!parsed) continue;
    let bundle = byRequestId.get(parsed.requestId);
    if (!bundle) {
      bundle = {
        requestId: parsed.requestId,
        assignmentId: parsed.anchor && 'assignment' in parsed.anchor ? parsed.anchor.assignment : null,
        seatId: parsed.seatId,
        request: null,
        claim: null,
        response: null,
        state: states.get(parsed.requestId) ?? null,
        events: [],
        primarySeq: ev.seq,
        seqs: [],
      };
      byRequestId.set(parsed.requestId, bundle);
    }
    bundle.events.push(ev);
    if (parsed.anchor && 'assignment' in parsed.anchor) bundle.assignmentId ??= parsed.anchor.assignment;
    bundle.seatId ??= parsed.seatId;
    if (parsed.type === 'command_request') bundle.request = { ev, payload: parsed };
    else if (parsed.type === 'command_claim') bundle.claim = { ev, payload: parsed };
    else bundle.response = { ev, payload: parsed };
  }

  const bundleByPrimarySeq = new Map<number, CommandRequestBundle>();
  const secondarySeqToPrimary = new Map<number, number>();
  const secondarySeqs = new Set<number>();

  for (const bundle of byRequestId.values()) {
    bundle.events.sort((a, b) => a.seq - b.seq);
    bundle.seqs = bundle.events.map((e) => e.seq);
    bundle.primarySeq = bundle.seqs[0]!;
    bundleByPrimarySeq.set(bundle.primarySeq, bundle);
    for (let i = 1; i < bundle.seqs.length; i++) {
      const seq = bundle.seqs[i]!;
      secondarySeqs.add(seq);
      secondarySeqToPrimary.set(seq, bundle.primarySeq);
    }
  }

  return { bundleByPrimarySeq, secondarySeqToPrimary, secondarySeqs };
}

/** Display order of the grouped timeline, skipping top-level rows the view hides. */
function displayOrder(items: readonly TimelineItem[], isHidden: (ev: BoardEvent) => boolean): number[] {
  const out: number[] = [];
  for (const item of items) {
    if (item.type === 'event') {
      if (!isHidden(item.ev)) out.push(item.ev.seq);
    } else if (item.type === 'collab') for (const e of item.events) out.push(e.seq);
    else for (const p of item.parts) out.push(p.ev.seq);
  }
  return out;
}

/**
 * Groups the mainline with every command response kept at its own time point as a light pointer back to its card
 * (the card stays the only place showing the output). A pointer is dropped, and the response just merges into the
 * card, only when the card and the pointer are adjacent visible rows; any visible row in between (another
 * assignment's records, a turn, a message) keeps the pointer.
 */
export function groupWithCommandResults(
  visibleEvents: readonly BoardEvent[],
  index: CommandRequestIndex,
  ownerSeatId: SeatId,
  isHidden: (ev: BoardEvent) => boolean,
): { items: TimelineItem[]; late: Map<number, CommandRequestBundle> } {
  const late = new Map<number, CommandRequestBundle>();
  for (const bundle of index.bundleByPrimarySeq.values()) {
    const seq = bundle.response?.ev.seq;
    if (seq !== undefined && seq !== bundle.primarySeq) late.set(seq, bundle);
  }
  const group = () =>
    groupTimelineItems(
      visibleEvents.filter((ev) => !index.secondarySeqs.has(ev.seq) || late.has(ev.seq)),
      ownerSeatId,
      { pointerSeqs: new Set(late.keys()) },
    );
  let items = group();
  if (!late.size) return { items, late };
  const order = displayOrder(items, isHidden);
  const position = new Map(order.map((seq, i) => [seq, i]));
  let dropped = false;
  for (const [seq, bundle] of late) {
    const at = position.get(seq);
    if (at !== undefined && at > 0 && order[at - 1] === bundle.primarySeq) {
      late.delete(seq);
      dropped = true;
    }
  }
  if (dropped) items = group();
  return { items, late };
}

/**
 * The command in a run whose result came back last: its card (primary seq) or its late pointer (response seq)
 * is among the run's events. Drives the folded run's result jump, so a result is findable without expanding.
 */
export function latestCommandResult(
  events: readonly BoardEvent[],
  cards: ReadonlyMap<number, CommandRequestBundle>,
  late: ReadonlyMap<number, CommandRequestBundle> | null,
): CommandRequestBundle | null {
  let best: CommandRequestBundle | null = null;
  for (const ev of events) {
    const bundle = late?.get(ev.seq) ?? cards.get(ev.seq);
    if (bundle?.response && (!best || bundle.response.ev.seq > best.response!.ev.seq)) best = bundle;
  }
  return best;
}

export function commandOutcomeLabel(state: CommandRequestState | null): { text: string; tone: 'default' | 'success' | 'warning' } {
  switch (state?.status) {
    case 'pending':
      return { text: '待主控审批', tone: 'warning' };
    case 'running':
      return { text: '代执行中', tone: 'default' };
    case 'timed_out':
      return { text: '执行超时', tone: 'warning' };
    case 'completed':
      if (state.exitCode === null) return { text: '已完成 · 退出码未知', tone: 'default' };
      return { text: `已完成 · 退出码 ${state.exitCode}`, tone: state.exitCode === 0 ? 'success' : 'warning' };
    case 'denied':
      return { text: '主控已拒绝', tone: 'warning' };
    case 'refused':
      return { text: '内核未执行', tone: 'warning' };
    case 'unknown':
      return { text: '执行结果未知', tone: 'warning' };
    default:
      return { text: '状态未知', tone: 'default' };
  }
}
