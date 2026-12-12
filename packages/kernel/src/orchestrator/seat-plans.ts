import {
  presentationKeyOf,
  type Assignment,
  type BackendKind,
  type EventName,
  type RpcEvents,
  type EpochMs,
  type PlanEntry,
  type PlanMemberState,
  type PlanStatus,
  type PlanStepMember,
  type PlanStepView,
  type Seat,
  type SeatId,
  type SeatPlanView,
  type TaskId,
} from '@swarmide/shared';
import type { KernelEvents } from '../util/kernel-events';
import type { OrchestratorContext } from './context';

const MAX_PLAN_STEPS = 30;
const MAX_STEP_CHARS = 200;
const RUNNING_RUNTIMES = new Set(['running', 'queued', 'awaiting_approval']);
const CLOSED_ASSIGNMENTS = new Set(['accepted', 'cancelled']);

interface StoredPlanMember {
  seatId: SeatId | null;
  label: string;
}
interface StoredPlanStep {
  key: string;
  title: string;
  status: PlanStatus;
  startedAt: EpochMs | null;
  completedAt: EpochMs | null;
  members?: StoredPlanMember[];
}
interface CachedSeatPlan {
  seatId: SeatId;
  backend: BackendKind;
  steps: StoredPlanStep[];
  updatedAt: EpochMs;
  firstSeenAt: EpochMs;
}
interface TaskPlanState {
  plans: Map<SeatId, CachedSeatPlan>;
  published: Map<SeatId, string>;
}

const sortSeats = (seats: Seat[]): Seat[] =>
  [...seats].sort(
    (a, b) =>
      b.handle.length - a.handle.length ||
      (a.lifecycle === 'dismissed' ? 1 : 0) - (b.lifecycle === 'dismissed' ? 1 : 0) ||
      b.createdAt - a.createdAt,
  );

function parseMentions(raw: string, candidates: Seat[]): { title: string; members: StoredPlanMember[] } {
  const members: StoredPlanMember[] = [];
  const seen = new Set<string>();
  const addMember = (seatId: SeatId | null, label: string): void => {
    const k = seatId ? `id:${seatId}` : `raw:${label}`;
    if (!seen.has(k)) {
      seen.add(k);
      members.push({ seatId, label });
    }
  };
  let out = '',
    i = 0;
  while (i < raw.length) {
    if (raw[i] === '@' && (i === 0 || !/[a-zA-Z0-9._-]/.test(raw[i - 1]!))) {
      const rest = raw.slice(i + 1);
      const seat = candidates.find(
        (c) =>
          c.handle &&
          rest.startsWith(c.handle) &&
          (!/[a-zA-Z0-9_-]$/.test(c.handle) || !rest[c.handle.length] || !/[a-zA-Z0-9_-]/.test(rest[c.handle.length]!)),
      );
      if (seat) {
        addMember(seat.id, seat.handle);
        i += 1 + seat.handle.length;
        continue;
      }
      const unmatched = /^[^\s,，.。;；:：!！?？、()（）\[\]【】@]+/.exec(rest)?.[0];
      if (unmatched) {
        addMember(null, unmatched);
        i += 1 + unmatched.length;
        continue;
      }
    }
    out += raw[i++];
  }
  const stripped = out
    .replace(/\(\s*\)|（\s*）/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const title = (stripped || raw.replace(/@/g, '').replace(/\s+/g, ' ').trim()).slice(0, MAX_STEP_CHARS);
  return { title, members };
}

function normalizeStepKey(strippedTitle: string, used: Set<string>): string {
  const noPrefix = strippedTitle.replace(/^\s*(?:\d+[.、)）]\s*|\(\d+\)\s*|（\d+）\s*|[-*•]\s+)/, '');
  const base = noPrefix.replace(/\s+/g, '').toLowerCase() || 'step';
  if (!used.has(base)) {
    used.add(base);
    return base;
  }
  let n = 2;
  while (used.has(`${base}#${n}`)) n += 1;
  const unique = `${base}#${n}`;
  used.add(unique);
  return unique;
}

function sameStoredSteps(a: StoredPlanStep[], b: StoredPlanStep[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((sa, i) => {
    const sb = b[i]!;
    if (sa.key !== sb.key || sa.title !== sb.title || sa.status !== sb.status) return false;
    const ma = sa.members ?? [],
      mb = sb.members ?? [];
    return ma.length === mb.length && ma.every((x, j) => x.seatId === mb[j]!.seatId && x.label === mb[j]!.label);
  });
}

function deriveMemberState(
  member: StoredPlanMember,
  step: StoredPlanStep,
  firstSeenAt: EpochMs,
  seatById: Map<SeatId, Seat>,
  asgsBySeat: Map<SeatId, Assignment[]>,
  endedBySeat: Map<SeatId, EpochMs>,
): PlanMemberState {
  if (!member.seatId) return step.status === 'completed' ? 'done' : 'pending';
  const seat = seatById.get(member.seatId);
  if (!seat) return 'pending';
  const asgs = asgsBySeat.get(seat.id) ?? [];
  if (seat.lifecycle === 'dismissed') return asgs.some((a) => a.state === 'accepted') ? 'done' : 'pending';
  if (step.status === 'completed') return 'done';
  if (step.status === 'pending') return 'pending';
  if (RUNNING_RUNTIMES.has(seat.runtime) || asgs.some((a) => !CLOSED_ASSIGNMENTS.has(a.state))) return 'running';
  const since = step.startedAt ?? firstSeenAt;
  if (asgs.some((a) => a.state === 'accepted' && a.updatedAt >= since)) return 'done';
  const endedAt = endedBySeat.get(seat.id);
  return endedAt !== undefined && endedAt >= since ? 'done' : 'pending';
}

export class SeatPlans {
  private readonly cache = new Map<TaskId, TaskPlanState>();
  private readonly pendingTouch = new Set<TaskId>();
  private touchScheduled = false;
  private closed = false;

  constructor(private readonly ctx: OrchestratorContext) {}

  close(): void {
    this.closed = true;
    this.pendingTouch.clear();
  }

  onDomainEvent<E extends EventName>(event: E, payload: KernelEvents[E]): void {
    switch (event) {
      case 'seat/updated':
        this.touch((payload as RpcEvents['seat/updated']).seat.taskId);
        break;
      case 'task/updated':
        this.touch((payload as RpcEvents['task/updated']).task.id);
        break;
      case 'worktree/updated':
        this.touch((payload as RpcEvents['worktree/updated']).worktree.taskId);
        break;
      case 'board/appended':
      case 'board/updated': {
        const row = (payload as KernelEvents['board/appended']).event;
        const key = presentationKeyOf(row.kind, row.payload);
        if (
          row.kind === 'review_request' ||
          row.kind === 'review_verdict' ||
          key === 'handoff:assign' ||
          key === 'agent_message:report_done' ||
          key === 'gate:review_escalation' ||
          key === 'system:review_escalation_decision' ||
          key === 'system:integration_conflict' ||
          key === 'system:assignment_cancelled'
        )
          this.touch(row.taskId);
        break;
      }
    }
  }

  forTask(taskId: TaskId, rows?: { seats: Seat[]; assignments: Assignment[] }): SeatPlanView[] {
    const context = this.loadContext(taskId, rows?.seats, rows?.assignments);
    const state = this.ensureLoaded(taskId, context);
    const { seats, seatById, asgsBySeat, endedBySeat } = context;
    const out: SeatPlanView[] = [];
    for (const plan of state.plans.values()) {
      const seat = seatById.get(plan.seatId);
      if (!seat || (seat.role === 'member' && seat.lifecycle === 'dismissed')) continue;
      out.push(this.buildView(plan, seat, seatById, asgsBySeat, endedBySeat));
    }
    const order = new Map(seats.map((s, idx) => [s.id, idx]));
    return out.sort((a, b) => (order.get(a.seatId) ?? 0) - (order.get(b.seatId) ?? 0));
  }

  /** Clears the in-memory projection after a rollback transaction deletes the stored plans. */
  clearTask(taskId: TaskId, clearedSeatIds: readonly SeatId[]): void {
    this.cache.delete(taskId);
    for (const seatId of clearedSeatIds) this.ctx.emit('seatPlan/updated', { taskId, seatId, plan: null });
  }

  onPlanEvent(taskId: TaskId, seatId: SeatId, rawEntries: PlanEntry[], clear = false): void {
    if (this.closed || this.ctx.isClosed()) return;
    const cleaned = rawEntries
      .map((e) => ({ content: e.content.replace(/\s+/g, ' ').trim().slice(0, MAX_STEP_CHARS), status: e.status }))
      .filter((e) => e.content.length > 0)
      .slice(0, MAX_PLAN_STEPS);
    if (cleaned.length === 0) {
      if (!clear) return;
      const state = this.ensureLoaded(taskId),
        prev = state.plans.get(seatId);
      if (!prev) return;
      this.ctx.store.seatPlans.delete(taskId, seatId);
      state.plans.delete(seatId);
      if (state.published.delete(seatId)) this.ctx.emit('seatPlan/updated', { taskId, seatId, plan: null });
      return;
    }
    const context = this.loadContext(taskId);
    const state = this.ensureLoaded(taskId, context),
      { seats, seatById, asgsBySeat, endedBySeat } = context;
    const seat = seatById.get(seatId);
    if (!seat || (seat.role === 'member' && seat.lifecycle === 'dismissed')) return;
    const now = this.ctx.now(),
      prev = state.plans.get(seatId),
      prevByKey = new Map((prev?.steps ?? []).map((s) => [s.key, s]));
    const candidates = seat.role === 'lead' ? sortSeats(seats) : [],
      usedKeys = new Set<string>();
    const steps: StoredPlanStep[] = cleaned.map((entry) => {
      const parsed = seat.role === 'lead' ? parseMentions(entry.content, candidates) : { title: entry.content, members: [] };
      const key = normalizeStepKey(parsed.title, usedKeys),
        prevStep = prevByKey.get(key);
      const startedAt: EpochMs | null =
        entry.status === 'pending'
          ? null
          : entry.status === 'in_progress'
            ? prevStep?.status === 'in_progress'
              ? (prevStep.startedAt ?? now)
              : now
            : (prevStep?.startedAt ?? now);
      const completedAt: EpochMs | null =
        entry.status === 'completed' ? (prevStep?.status === 'completed' ? (prevStep.completedAt ?? now) : now) : null;
      let members: StoredPlanMember[] | undefined;
      if (seat.role === 'lead' && parsed.members.length > 0) {
        const deduped: StoredPlanMember[] = [],
          seenIds = new Set<string>();
        for (const m of parsed.members) {
          const inherited = m.seatId === null ? prevStep?.members?.find((pm) => pm.seatId !== null && pm.label === m.label) : undefined;
          const resolved: StoredPlanMember = inherited ? { seatId: inherited.seatId, label: m.label } : m;
          const k = resolved.seatId ? `id:${resolved.seatId}` : `raw:${resolved.label}`;
          if (!seenIds.has(k)) {
            seenIds.add(k);
            deduped.push(resolved);
          }
        }
        members = deduped;
      }
      return { key, title: parsed.title, status: entry.status, startedAt, completedAt, ...(members ? { members } : {}) };
    });

    if (prev && !this.isStale(seat, prev.updatedAt, asgsBySeat) && sameStoredSteps(prev.steps, steps)) return;
    const firstSeenAt = prev?.firstSeenAt ?? now;
    const nextPlan: CachedSeatPlan = { seatId, backend: seat.model.backend, steps, updatedAt: now, firstSeenAt };
    this.ctx.store.seatPlans.upsert(taskId, seatId, steps, firstSeenAt, now);
    state.plans.set(seatId, nextPlan);
    const view = this.buildView(nextPlan, seat, seatById, asgsBySeat, endedBySeat);
    state.published.set(seatId, JSON.stringify(view));
    this.ctx.emit('seatPlan/updated', { taskId, seatId, plan: view });
  }

  touch(taskId: TaskId): void {
    if (this.closed || this.ctx.isClosed()) return;
    this.pendingTouch.add(taskId);
    if (this.touchScheduled) return;
    this.touchScheduled = true;
    queueMicrotask(() => {
      this.touchScheduled = false;
      if (this.closed || this.ctx.isClosed()) {
        this.pendingTouch.clear();
        return;
      }
      const batch = [...this.pendingTouch];
      this.pendingTouch.clear();
      for (const tid of batch) this.reconcileTask(tid);
    });
  }

  private reconcileTask(taskId: TaskId): void {
    const task = this.ctx.store.tasks.getTask(taskId);
    if (!task || task.status === 'archived') {
      this.cache.delete(taskId);
      return;
    }
    const state = this.ensureLoaded(taskId);
    if (state.plans.size === 0 && state.published.size === 0) return;
    const { seatById, asgsBySeat, endedBySeat } = this.loadContext(taskId);
    for (const [seatId, plan] of [...state.plans.entries()]) {
      const seat = seatById.get(seatId);
      if (!seat || (seat.role === 'member' && seat.lifecycle === 'dismissed')) {
        state.plans.delete(seatId);
        if (state.published.delete(seatId)) this.ctx.emit('seatPlan/updated', { taskId, seatId, plan: null });
        continue;
      }
      const view = this.buildView(plan, seat, seatById, asgsBySeat, endedBySeat),
        json = JSON.stringify(view);
      if (state.published.get(seatId) === json) continue;
      state.published.set(seatId, json);
      this.ctx.emit('seatPlan/updated', { taskId, seatId, plan: view });
    }
  }

  private isStale(seat: Seat, planUpdatedAt: EpochMs, asgsBySeat: Map<SeatId, Assignment[]>): boolean {
    const latest = seat.role === 'member' ? asgsBySeat.get(seat.id)?.at(-1) : undefined;
    return Boolean(latest && latest.createdAt > planUpdatedAt);
  }

  private buildView(
    plan: CachedSeatPlan,
    seat: Seat,
    seatById: Map<SeatId, Seat>,
    asgsBySeat: Map<SeatId, Assignment[]>,
    endedBySeat: Map<SeatId, EpochMs>,
  ): SeatPlanView {
    const steps: PlanStepView[] = plan.steps.map((step) => {
      const members: PlanStepMember[] | undefined =
        seat.role === 'lead' && step.members
          ? step.members.map((m) => ({
              seatId: m.seatId,
              label: (m.seatId ? seatById.get(m.seatId)?.handle : undefined) ?? m.label,
              state: deriveMemberState(m, step, plan.firstSeenAt, seatById, asgsBySeat, endedBySeat),
            }))
          : undefined;
      return {
        key: step.key,
        title: step.title,
        status: step.status,
        startedAt: step.startedAt,
        completedAt: step.completedAt,
        ...(members ? { members } : {}),
      };
    });
    return {
      seatId: plan.seatId,
      backend: seat.model.backend,
      steps,
      updatedAt: plan.updatedAt,
      stale: this.isStale(seat, plan.updatedAt, asgsBySeat),
    };
  }

  private loadContext(
    taskId: TaskId,
    seats = this.ctx.store.tasks.listSeats(taskId),
    assignments = this.ctx.store.workflow.assignmentsOf(taskId),
  ) {
    const seatById = new Map(seats.map((s) => [s.id, s]));
    const asgsBySeat = new Map<SeatId, Assignment[]>();
    for (const a of assignments) {
      const list = asgsBySeat.get(a.seatId) ?? [];
      list.push(a);
      asgsBySeat.set(a.seatId, list);
    }
    return { seats, seatById, asgsBySeat, endedBySeat: this.ctx.store.execution.latestTurnEndedAtBySeat(taskId) };
  }

  private ensureLoaded(taskId: TaskId, context?: ReturnType<SeatPlans['loadContext']>): TaskPlanState {
    const existing = this.cache.get(taskId);
    if (existing) return existing;
    const state: TaskPlanState = { plans: new Map(), published: new Map() };
    const { seatById, asgsBySeat, endedBySeat } = context ?? this.loadContext(taskId);
    for (const row of this.ctx.store.seatPlans.list<StoredPlanStep>(taskId)) {
      if (row.steps.length === 0) continue;
      const planSeatId = row.seatId,
        seat = seatById.get(planSeatId);
      if (!seat || (seat.role === 'member' && seat.lifecycle === 'dismissed')) continue;
      const plan: CachedSeatPlan = {
        seatId: planSeatId,
        backend: seat.model.backend,
        steps: row.steps,
        updatedAt: row.updatedAt,
        firstSeenAt: row.firstSeenAt,
      };
      state.plans.set(planSeatId, plan);
      state.published.set(planSeatId, JSON.stringify(this.buildView(plan, seat, seatById, asgsBySeat, endedBySeat)));
    }
    this.cache.set(taskId, state);
    return state;
  }
}
