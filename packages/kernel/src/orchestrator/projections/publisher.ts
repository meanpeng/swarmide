import type {
  AssignmentId,
  AttentionItem,
  EngineSessionId,
  TaskSummary,
  BoardRecord,
  TaskSnapshot,
  EventName,
  RpcEvents,
  SeatId,
  TaskId,
  UserMessagePayload,
} from '@swarmide/shared';
import type { KernelEvents } from '../../util/kernel-events';
import { computeSeatSessionHints } from './session-hints';
import { taskSnapshot, type SnapshotSources } from './task-snapshot';
import { buildAssignmentViews } from './assignment-views';
import { buildTaskActivity } from './activity';
import { buildAttention } from './attention';

type ProjectionEventName =
  | 'sessionHint/updated'
  | 'taskSummary/updated'
  | 'idleRoster/updated'
  | 'assignment/updated'
  | 'attention/updated'
  | 'activity/updated';

interface DirtyChannels {
  summary: boolean;
  /** Implies `summary`: the state in both comes from the same facts. */
  activity: boolean;
  assignments: Set<AssignmentId>;
  hints: Set<SeatId>;
  idleRoster: boolean;
  attention: boolean;
}

interface PublishedCache {
  summary?: string;
  idleRoster?: string;
  idleSeatSet?: Set<SeatId>;
  /** Last pushed `AssignmentView` per assignment id (contract v5 `assignment/updated`). */
  assignmentViews?: Map<string, string>;
  attention?: string;
  activity?: string;
  hints: Map<SeatId, string>;
}

interface ProjectionPublisherDeps extends SnapshotSources {
  readonly isClosed: () => boolean;
  readonly emitProjection: <E extends ProjectionEventName>(event: E, payload: KernelEvents[E]) => void;
}

function payloadTypeOf(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const t = (payload as { type?: unknown }).type;
  return typeof t === 'string' ? t : null;
}

function collectUserMessageSeatIds(payload: unknown): SeatId[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const p = payload as Partial<UserMessagePayload>;
  const out: SeatId[] = [];
  if (Array.isArray(p.mentions)) {
    for (const m of p.mentions) if (m && typeof m.seatId === 'string') out.push(m.seatId as SeatId);
  }
  const route = p.route;
  if (route && typeof route === 'object') {
    if ('seatId' in route && typeof route.seatId === 'string') out.push(route.seatId);
    if ('mentions' in route && Array.isArray(route.mentions)) {
      for (const id of route.mentions) if (typeof id === 'string') out.push(id);
    }
  }
  return out;
}

/**
 * Microtask-coalesced publisher for narrow full-value projection events:
 * dirty entity IDs come from committed writes, task-wide changes from domain events.
 */
export class ProjectionPublisher {
  private closed = false;
  private flushScheduled = false;
  private generation = 0;
  private readonly dirty = new Map<TaskId, DirtyChannels>();
  private readonly cache = new Map<TaskId, PublishedCache>();

  private readonly unsubscribe: () => void;
  constructor(private readonly deps: ProjectionPublisherDeps) {
    this.unsubscribe = deps.store.onChange((change) => {
      switch (change.kind) {
        case 'assignment':
          return this.markDirty(change.taskId, { assignmentId: change.id, activity: true });
        case 'attention':
          return this.markDirty(change.taskId, { attention: true, activity: true });
        case 'session':
          return this.markDirty(change.taskId, { hint: change.seatId, idleRoster: true, activity: true });
      }
    });
  }

  close(): void {
    this.unsubscribe();
    this.closed = true;
    this.generation++;
    this.flushScheduled = false;
    this.dirty.clear();
    this.cache.clear();
  }

  /** Never seed a pending channel. Another connection may still need the update. */
  snapshot(taskId: TaskId): TaskSnapshot {
    const snap = taskSnapshot(this.deps, taskId);
    if (snap.task.status === 'archived') return snap;
    const pending = this.dirty.get(taskId);
    const entry = this.cacheEntry(taskId);
    for (const { id } of snap.seats) {
      if (!pending?.hints.has(id) && !entry.hints.has(id)) entry.hints.set(id, JSON.stringify(snap.seatSessionHints[id]));
    }
    if (!entry.assignmentViews && !pending?.assignments.size) {
      entry.assignmentViews = new Map(snap.assignments.map((view) => [view.id, JSON.stringify(view)]));
    }
    if (entry.idleRoster === undefined && !pending?.idleRoster) {
      entry.idleRoster = JSON.stringify(snap.idleRosterSeatIds);
      entry.idleSeatSet = new Set(snap.idleRosterSeatIds);
    }
    this.seedAttention(taskId, snap.attention);
    if (entry.activity === undefined && !pending?.activity) entry.activity = JSON.stringify(snap.activity);
    return snap;
  }

  private readonly backgroundOf = (id: EngineSessionId) => this.deps.sessions.observedBackgroundTasks(id);

  listTasks(opts: { query?: string; includeArchived?: boolean }): TaskSummary[] {
    return this.deps.store.tasks.listTaskSummaries(opts, this.backgroundOf);
  }

  /** A session's background commands or context compaction started, ended or were dropped with it. */
  liveActivityChanged(taskId: TaskId): void {
    if (!this.deps.isClosed()) this.markDirty(taskId, { activity: true });
  }

  private seedAttention(taskId: TaskId, items: readonly AttentionItem[]) {
    const entry = this.cacheEntry(taskId);
    if (entry.attention === undefined && !this.dirty.get(taskId)?.attention) entry.attention = JSON.stringify(items);
  }

  background(taskIds: TaskId[]) {
    const { store } = this.deps;
    const ids = [...new Set(taskIds)];
    const seats = store.tasks.seatHandles(ids);
    const heads = store.runtime.integrationHeads(ids);
    const items = new Map(ids.map((id) => [id, [] as AttentionItem[]]));
    for (const item of buildAttention(store, ids)) items.get(item.taskId)?.push(item);
    return ids.map((taskId) => {
      const attention = items.get(taskId)!;
      this.seedAttention(taskId, attention);
      return {
        taskId,
        attention,
        seats: seats.get(taskId) ?? [],
        integrationHead: heads.get(taskId) ?? null,
      };
    });
  }

  onDomainEvent<E extends EventName>(event: E, payload: KernelEvents[E]): void {
    if (this.closed || this.deps.isClosed()) return;

    switch (event) {
      case 'task/updated': {
        const p = payload as RpcEvents['task/updated'];
        this.markDirty(p.task.id, { activity: true, idleRoster: true });
        return;
      }
      case 'seat/updated': {
        const p = payload as RpcEvents['seat/updated'];
        this.markDirty(p.seat.taskId, { activity: true, idleRoster: true });
        return;
      }
      case 'approval/updated': {
        const p = payload as RpcEvents['approval/updated'];
        this.markDirty(p.approval.taskId, { idleRoster: true });
        return;
      }
      case 'worktree/updated': {
        const p = payload as RpcEvents['worktree/updated'];
        this.markDirty(p.worktree.taskId, { idleRoster: true });
        return;
      }
      case 'queue/updated': {
        const p = payload as RpcEvents['queue/updated'];
        // Queue insertion touches `tasks.updated_at` without emitting `task/updated` on active tasks.
        this.markDirty(p.taskId, { activity: true, idleRoster: true });
        return;
      }
      case 'turn/summary':
        return this.markDirty((payload as RpcEvents['turn/summary']).taskId, { activity: true });
      case 'board/appended':
      case 'board/updated': {
        const ev = (payload as KernelEvents['board/appended']).event;
        const evType = payloadTypeOf(ev.payload);

        const isRollback = ev.kind === 'system' && evType === 'checkpoint_rollback';
        const reset =
          ev.kind === 'system' &&
          evType === 'context_reset' &&
          ev.payload &&
          typeof ev.payload === 'object' &&
          'seatId' in ev.payload &&
          typeof ev.payload.seatId === 'string'
            ? (ev.payload.seatId as SeatId)
            : undefined;
        const touchesIdleRoster = isRollback || this.boardEventMayTouchIdleSeat(ev);
        this.markDirty(ev.taskId, {
          summary: true,
          idleRoster: touchesIdleRoster,
          hint: reset,
          attention: isRollback,
          activity: isRollback,
        });
        return;
      }
      default:
        // High-frequency streams (`turn/item`, `engine/event`, `terminal/*`) and task-independent events
        // (`quota/updated`, `kernel/notice`, `experience/updated`, `merge/checkUpdated`)
        // do not mutate task projection channels.
        return;
    }
  }

  private boardEventMayTouchIdleSeat(ev: BoardRecord): boolean {
    const cachedIdle = this.cache.get(ev.taskId)?.idleSeatSet;
    if (cachedIdle === undefined) return true;
    if (cachedIdle.size === 0) return false;
    if (ev.from.kind === 'seat' && cachedIdle.has(ev.from.seatId)) return true;
    if (ev.to.some((id) => cachedIdle.has(id))) return true;
    if (ev.kind === 'agent_message') return false;
    if (ev.kind === 'user_message') {
      if (this.deps.store.board.mentionsOf(ev.taskId, ev.seq).some((m) => cachedIdle.has(m.seatId))) return true;
      return collectUserMessageSeatIds(ev.payload).some((id) => cachedIdle.has(id));
    }
    if (!ev.payload) return false;
    const serialized = JSON.stringify(ev.payload);
    for (const id of cachedIdle) if (serialized.includes(id)) return true;
    return false;
  }

  private cacheEntry(taskId: TaskId): PublishedCache {
    let entry = this.cache.get(taskId);
    if (!entry) {
      entry = { hints: new Map() };
      this.cache.set(taskId, entry);
    }
    return entry;
  }

  private markDirty(
    taskId: TaskId,
    opts: {
      summary?: boolean;
      activity?: boolean;
      assignmentId?: AssignmentId;
      hint?: SeatId;
      idleRoster?: boolean;
      attention?: boolean;
    },
  ): void {
    let flags = this.dirty.get(taskId);
    if (!flags) {
      flags = {
        summary: false,
        activity: false,
        assignments: new Set(),
        hints: new Set(),
        idleRoster: false,
        attention: false,
      };
      this.dirty.set(taskId, flags);
    }
    if (opts.summary || opts.activity) flags.summary = true;
    if (opts.activity) flags.activity = true;
    if (opts.hint) flags.hints.add(opts.hint);
    if (opts.assignmentId) flags.assignments.add(opts.assignmentId);
    if (opts.idleRoster) flags.idleRoster = true;
    if (opts.attention) flags.attention = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushScheduled) return;
    this.flushScheduled = true;
    const gen = this.generation;
    queueMicrotask(() => {
      this.flushScheduled = false;
      if (this.closed || this.generation !== gen || this.deps.isClosed()) return;
      this.flush();
    });
  }

  private flush(): void {
    const batch = [...this.dirty.entries()];
    this.dirty.clear();

    for (const [taskId, flags] of batch) {
      if (this.closed || this.deps.isClosed()) return;
      const entry = this.cacheEntry(taskId);

      if (flags.hints.size) {
        const { store } = this.deps;
        const seats = store.tasks.sessionRefs(taskId, flags.hints);
        const sessions = seats.length === 1 ? store.runtime.sessionsOfSeat(taskId, seats[0]!.id) : store.runtime.sessionsOfTask(taskId);
        const hints = computeSeatSessionHints(seats, sessions, store.board.contextResetEvents(taskId));
        for (const { id: seatId } of seats) {
          const hint = hints[seatId]!;
          const key = JSON.stringify(hint);
          if (entry.hints.get(seatId) === key) continue;
          entry.hints.set(seatId, key);
          this.deps.emitProjection('sessionHint/updated', { taskId, seatId, hint });
        }
      }
      let archived = false;
      if (flags.summary) {
        const summary = this.deps.store.tasks.getTaskSummary(taskId, this.backgroundOf);
        archived = !summary || summary.status === 'archived';
        const serialized = JSON.stringify(summary);
        if (entry.summary !== serialized) {
          entry.summary = serialized;
          this.deps.emitProjection('taskSummary/updated', { taskId, summary });
        }
        if (flags.activity && summary && !archived) {
          const activity = buildTaskActivity(this.deps.store, taskId, summary.activityState, this.deps.sessions);
          const view = JSON.stringify(activity);
          if (entry.activity !== view) {
            entry.activity = view;
            this.deps.emitProjection('activity/updated', { taskId, activity });
          }
        }
      }

      if (this.closed || this.deps.isClosed()) return;
      if (flags.assignments.size) {
        const published = (entry.assignmentViews ??= new Map());
        for (const assignment of buildAssignmentViews(this.deps.store, taskId, flags.assignments)) {
          const view = JSON.stringify(assignment);
          if (published.get(assignment.id) === view) continue;
          published.set(assignment.id, view);
          this.deps.emitProjection('assignment/updated', { taskId, assignment });
        }
      }

      if (this.closed || this.deps.isClosed()) return;
      if (flags.idleRoster) {
        const task = this.deps.store.tasks.getTask(taskId);
        const idleSeatIds = task ? this.deps.rosterService.idleRosterSeatIds(task) : [];
        const serialized = JSON.stringify(idleSeatIds);
        entry.idleSeatSet = new Set(idleSeatIds);
        if (entry.idleRoster === undefined && idleSeatIds.length === 0) {
          entry.idleRoster = serialized;
        } else if (entry.idleRoster !== serialized) {
          entry.idleRoster = serialized;
          this.deps.emitProjection('idleRoster/updated', { taskId, idleSeatIds });
        }
      }

      if (this.closed || this.deps.isClosed()) return;
      if (flags.attention) {
        const items = buildAttention(this.deps.store, taskId);
        const serialized = JSON.stringify(items);
        if (entry.attention === undefined && items.length === 0) {
          entry.attention = serialized;
        } else if (entry.attention !== serialized) {
          entry.attention = serialized;
          this.deps.emitProjection('attention/updated', { taskId, items });
        }
      }
      if (archived && !this.dirty.has(taskId)) {
        this.cache.delete(taskId);
        this.deps.store.board.forgetPage(taskId);
      }
    }
  }
}
