import type { BoardRecord, BoardSeq, Seat, SeatId, TaskId } from '@swarmide/shared';
import { KernelError } from '../errors';
import { emitTask, fromSnapshotOf, isLeadFullAccess, type OrchestratorContext } from './context';
import { compactBoardEvent, filterBoardEventForSeat, paginateVisibleBoardEvents } from './mcp-compact';
import { redactExperienceHintOutput } from './turns/step-payload';

export interface BoardToolsDeps {
  readonly ctx: OrchestratorContext;
  readonly pingpongLimit: number;
  flushSegment(taskId: TaskId, seatId: SeatId): void;
  drainQueue(): void;
}

function redactCrossSeatExperienceSteps(event: BoardRecord, callerSeat: Seat): BoardRecord {
  if (callerSeat.role === 'lead' || event.kind !== 'agent_message' || (event.from.kind === 'seat' && event.from.seatId === callerSeat.id)) return event;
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
      const redacted = redactExperienceHintOutput(s.output);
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
  args: Record<string, unknown>,
): { seq: BoardSeq; deliveredTo: string[] } {
  const { ctx } = deps;
  const { store } = ctx;
  const text = typeof args.text === 'string' ? args.text : '';
  if (!text.trim()) throw new KernelError('bad_request', 'text is required');
  const refs = Array.isArray(args.refs) ? (args.refs.filter((n): n is number => Number.isInteger(n)) as BoardSeq[]) : [];
  const toRaw = Array.isArray(args.to) ? args.to.map(String) : [];
  const targets = args.silent === true ? [] : [...new Map(toRaw.map((t) => ctx.resolveTargetSeat(taskId, t)).map((s) => [s.id, s])).values()];
  deps.flushSegment(taskId, fromSeat.id);
  const fullEv = store.tx(() => {
    const ev = store.board.appendEvent({ taskId, kind: 'agent_message', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat), body: text, refs, createdAt: ctx.now() });
    for (const t of targets) store.board.insertDelivery(taskId, ev.seq, t.id, 'direct');
    if (targets.length) store.tasks.updateTaskExt(taskId, { stallStage: 0 });
    return store.board.getEvent(taskId, ev.seq)!;
  });
  ctx.emit('board/appended', { event: fullEv });
  if (targets.length) {
    recordSeatToSeatMessage(deps, taskId);
    deps.drainQueue();
  }
  return { seq: fullEv.seq, deliveredTo: targets.map((t) => t.handle) };
}

export function boardRead(ctx: OrchestratorContext, taskId: TaskId, callerSeat: Seat, args: Record<string, unknown>) {
  const { store } = ctx;
  const limit = typeof args.limit === 'number' ? Math.min(Math.max(args.limit, 1), 200) : 50;
  const includeSteps = args.includeSteps === true;
  const exactSeqs = Array.isArray(args.seqs);
  let events: BoardRecord[];
  let nextSince: BoardSeq | undefined;
  if (exactSeqs) {
    const seqs = (args.seqs as unknown[]).filter((n): n is number => Number.isInteger(n));
    events = store.board.eventsBySeqs(taskId, seqs).flatMap((e) => {
      const v = filterBoardEventForSeat(e, callerSeat, false, !includeSteps);
      return v ? [v] : [];
    });
  } else {
    const paged = paginateVisibleBoardEvents({
      callerSeat, limit, skipNoise: args.includeSystem !== true, skipEmptySegments: !includeSteps,
      ...(typeof args.since === 'number' ? { since: args.since } : {}),
      fetchAfter: (after, n) => store.board.eventsAfter(taskId, after, n),
      fetchPage: (before, n) => store.board.page(taskId, before, n),
    });
    events = paged.events;
    nextSince = paged.nextSince;
  }
  return {
    events: events.map((e) => compactBoardEvent(includeSteps ? redactCrossSeatExperienceSteps(e, callerSeat) : e, includeSteps)),
    ...(nextSince !== undefined ? { nextSince } : {}),
  };
}

export function handoff(
  deps: BoardToolsDeps,
  taskId: TaskId,
  fromSeat: Seat,
  args: Record<string, unknown>,
): { seq: BoardSeq; to: string } {
  const { ctx } = deps;
  const { store } = ctx;
  const to = ctx.resolveTargetSeat(taskId, String(args.to ?? ''));
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  if (!summary) throw new KernelError('bad_request', 'summary is required');
  const refs = Array.isArray(args.refs) ? (args.refs.filter((n): n is number => Number.isInteger(n)) as BoardSeq[]) : [];
  deps.flushSegment(taskId, fromSeat.id);
  const ev = store.tx(() => {
    const e = store.board.appendEvent({
      taskId, kind: 'handoff', from: { kind: 'seat', seatId: fromSeat.id }, fromSnapshot: fromSnapshotOf(fromSeat),
      body: summary, payload: { type: 'handoff', seatId: to.id }, refs, createdAt: ctx.now(),
    });
    store.board.insertDelivery(taskId, e.seq, to.id, 'handoff');
    store.tasks.updateTaskExt(taskId, { stallStage: 0 });
    return store.board.getEvent(taskId, e.seq)!;
  });
  ctx.emit('board/appended', { event: ev });
  recordSeatToSeatMessage(deps, taskId);
  deps.drainQueue();
  return { seq: ev.seq, to: to.handle };
}

export function recordSeatToSeatMessage(deps: Pick<BoardToolsDeps, 'ctx' | 'pingpongLimit'>, taskId: TaskId): void {
  const { ctx, pingpongLimit } = deps;
  const { store } = ctx;
  const task = store.tasks.getTask(taskId);
  if (!task || task.status !== 'active') return;
  const next = store.tasks.taskExt(taskId).pingpongCount + 1;
  store.tasks.updateTaskExt(taskId, { pingpongCount: next });
  if (next < pingpongLimit) return;
  const now = ctx.now();
  const toLead = isLeadFullAccess(store, taskId);
  const ev = store.tx(() => {
    store.tasks.updateTask(taskId, { status: 'paused' }, now);
    store.tasks.updateTaskExt(taskId, { pauseReason: 'pingpong_circuit_breaker' });
    const event = store.gates.appendGate({
      taskId, from: { kind: 'kernel' },
      body: `[防乒乓熔断] 连续 ${next} 条成员间消息既无用户输入也无新代码提交。${toLead ? '成员调度已暂停，请主控检查原因并调整分工，然后调用 resume_collaboration 继续。' : '任务已暂停，请主控或用户介入。'}`,
      payload: { type: 'pingpong_paused', count: next, limit: pingpongLimit }, createdAt: now,
    });
    if (toLead) store.board.insertDelivery(taskId, event.seq, task.leadSeatId, 'lead');
    return store.board.getEvent(taskId, event.seq)!;
  });
  emitTask(ctx, taskId);
  ctx.emit('board/appended', { event: ev });
  if (!toLead) ctx.emit('kernel/notice', { level: 'warn', message: `任务已触发防乒乓熔断（连续 ${next} 轮无新产物），已自动暂停。`, taskId });
}

export function resumeCollaboration(deps: Pick<BoardToolsDeps, 'ctx' | 'drainQueue'>, taskId: TaskId): { status: 'active' } {
  const { ctx } = deps;
  const { store } = ctx;
  if (store.tasks.getTask(taskId)?.status !== 'paused' || store.tasks.taskExt(taskId).pauseReason !== 'pingpong_circuit_breaker') {
    throw new KernelError('conflict', '任务当前没有因防乒乓熔断暂停');
  }
  store.tx(() => {
    store.tasks.updateTask(taskId, { status: 'active' }, ctx.now());
    store.tasks.updateTaskExt(taskId, { pingpongCount: 0, stallStage: 0, pauseReason: null });
  });
  emitTask(ctx, taskId);
  deps.drainQueue();
  return { status: 'active' };
}
