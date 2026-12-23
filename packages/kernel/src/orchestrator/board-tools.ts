import type { BoardRecord, BoardSeq, Seat, SeatId, TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import type { McpArgs } from '../mcp/schemas';
import { fromSnapshotOf, type OrchestratorContext } from './context';
import { ANTIGRAVITY_RESULT_BYTES, fitBoardRead } from './board-read-page';
import { compactBoardEvent, filterBoardEventForSeat, paginateVisibleBoardEvents } from './mcp-compact';
import { redactExperienceHintOutput } from './turns/step-payload';

export interface BoardToolsDeps {
  readonly ctx: OrchestratorContext;
  flushSegment(taskId: TaskId, seatId: SeatId): void;
  drainQueue(): void;
}

function redactCrossSeatExperienceSteps(event: BoardRecord, callerSeat: Seat): BoardRecord {
  if (callerSeat.role === 'lead' || event.kind !== 'agent_message' || (event.from.kind === 'seat' && event.from.seatId === callerSeat.id))
    return event;
  const payload = event.payload as Record<string, unknown> | null;
  if (!payload || !Array.isArray(payload.steps)) return event;
  let changed = false;
  const steps = payload.steps.map((raw) => {
    const s = raw as Record<string, unknown> | null;
    if (!s || s.kind !== 'tool' || typeof s.name !== 'string') return raw;
    const lower = s.name.toLowerCase();
    if (lower.includes('experience_')) {
      changed = true;
      return { ...s, title: s.name, input: undefined, output: '[经验详情受成员作用域保护，已隐藏]' };
    }
    if ((lower.includes('accept_and_merge') || lower.includes('board_read')) && s.output !== undefined) {
      const redacted = redactExperienceHintOutput(s.output, {
        caller: callerSeat,
        strictBoardRead: lower.includes('board_read'),
      });
      if (redacted !== s.output) {
        changed = true;
        return { ...s, output: redacted };
      }
    }
    return raw;
  });
  return changed ? { ...event, payload: { ...payload, steps } } : event;
}

export function boardPost(
  deps: BoardToolsDeps,
  taskId: TaskId,
  fromSeat: Seat,
  args: McpArgs<'board_post'>,
): { seq: BoardSeq; deliveredTo: string[]; note?: string } {
  const { ctx } = deps;
  const { store } = ctx;
  const { text, refs = [] } = args;
  if (!text.trim()) throw new KernelError('bad_request', 'text is required');
  const explicit = (args.to ?? []).map((t) => ctx.resolveTargetSeat(taskId, t));
  // Without `to`, an @handle in the text is the addressee the agent meant ("【A→@主控】…"); never route to oneself.
  const mentioned = args.silent === true || explicit.length ? [] : mentionedSeats(store.tasks.listSeats(taskId), text, fromSeat.id);
  const targets = args.silent === true ? [] : [...new Map([...explicit, ...mentioned].map((s) => [s.id, s])).values()];
  deps.flushSegment(taskId, fromSeat.id);
  const fullEv = store.tx(() => {
    const ev = store.board.appendEvent({
      taskId,
      kind: 'agent_message',
      from: { kind: 'seat', seatId: fromSeat.id },
      fromSnapshot: fromSnapshotOf(fromSeat),
      body: text,
      refs,
      ...(args.harnessIssue === true ? { payload: { type: 'harness_issue' } } : {}),
      createdAt: ctx.now(),
    });
    for (const t of targets) store.board.insertDelivery(taskId, ev.seq, t.id, 'direct');
    return store.board.getEvent(taskId, ev.seq)!;
  });
  ctx.emit('board/appended', { event: fullEv });
  if (targets.length) deps.drainQueue();
  return {
    seq: fullEv.seq,
    deliveredTo: targets.map((t) => t.handle),
    ...(targets.length === 0 && args.silent !== true
      ? { note: '只记录在看板上，没有投递给任何人；要对方收到并回复，请在 to 里写成员名称' }
      : {}),
  };
}

/** Active seats addressed as `@handle` in the text; longest handle wins where one handle prefixes another. */
function mentionedSeats(seats: readonly Seat[], text: string, selfId: string): Seat[] {
  const active = seats.filter((s) => s.lifecycle === 'active').sort((a, b) => b.handle.length - a.handle.length);
  const found = new Map<string, Seat>();
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    const hit = active.find((s) => text.startsWith(s.handle, i + 1));
    if (hit && hit.id !== selfId) found.set(hit.id, hit);
  }
  return [...found.values()];
}

export function boardRead(ctx: OrchestratorContext, taskId: TaskId, callerSeat: Seat, args: McpArgs<'board_read'>) {
  const { store } = ctx;
  const limit = args.limit ?? 50;
  const includeSteps = args.includeSteps === true;
  const rawHandle = args.seatHandle?.trim().replace(/^@/, '') ?? '';
  let filterSeatId: SeatId | undefined;
  if (rawHandle) {
    const allSeats = store.tasks.listSeats(taskId);
    const match =
      allSeats.find((s) => s.handle === rawHandle && s.lifecycle !== 'dismissed') ?? allSeats.find((s) => s.handle === rawHandle);
    if (!match) throw new KernelError('not_found', `未找到成员 @${rawHandle}`);
    filterSeatId = match.id;
  }
  let events: BoardRecord[];
  let nextSince: BoardSeq | undefined;
  if (args.seqs) {
    events = store.board.eventsBySeqs(taskId, args.seqs).flatMap((e) => {
      if (filterSeatId && !(e.from.kind === 'seat' && e.from.seatId === filterSeatId)) return [];
      const v = filterBoardEventForSeat(e, callerSeat, false, !includeSteps);
      return v ? [v] : [];
    });
  } else {
    const paged = paginateVisibleBoardEvents({
      callerSeat,
      limit,
      skipNoise: args.includeSystem !== true,
      skipEmptyMessages: !includeSteps,
      ...(args.since !== undefined ? { since: args.since } : {}),
      ...(filterSeatId ? { seatId: filterSeatId } : {}),
      fetchAfter: (after, n) => store.board.eventsAfter(taskId, after, n),
      fetchPage: (before, n) => store.board.page(taskId, before, n),
    });
    events = paged.events;
    nextSince = paged.nextSince;
  }
  const page = {
    events: events.map((e) => compactBoardEvent(includeSteps ? redactCrossSeatExperienceSteps(e, callerSeat) : e, includeSteps)),
    ...(nextSince !== undefined ? { nextSince } : {}),
  };
  const limitBytes = callerSeat.model.backend === 'antigravity' ? ANTIGRAVITY_RESULT_BYTES : Infinity;
  return fitBoardRead(page, { limit: limitBytes, offset: args.offset ?? 0, bySeqs: Boolean(args.seqs) });
}

export function handoff(deps: BoardToolsDeps, taskId: TaskId, fromSeat: Seat, args: McpArgs<'handoff'>): { seq: BoardSeq; to: string } {
  const { ctx } = deps;
  const { store } = ctx;
  const to = ctx.resolveTargetSeat(taskId, args.to);
  const summary = args.summary.trim();
  if (!summary) throw new KernelError('bad_request', 'summary is required');
  const refs = args.refs ?? [];
  deps.flushSegment(taskId, fromSeat.id);
  const ev = store.tx(() => {
    const e = store.board.appendEvent({
      taskId,
      kind: 'handoff',
      from: { kind: 'seat', seatId: fromSeat.id },
      fromSnapshot: fromSnapshotOf(fromSeat),
      body: summary,
      payload: { type: 'handoff', seatId: to.id },
      refs,
      createdAt: ctx.now(),
    });
    store.board.insertDelivery(taskId, e.seq, to.id, 'handoff');
    return store.board.getEvent(taskId, e.seq)!;
  });
  ctx.emit('board/appended', { event: ev });
  deps.drainQueue();
  return { seq: ev.seq, to: to.handle };
}
