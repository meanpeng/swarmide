import type {
  BoardRecord, EngineSession, EventName, RpcEvents, Seat,
  SeatId, SeatSessionHint, TaskId, TaskSummary, UserMessagePayload,
} from '@swarmide/shared';
import type { KernelEvents } from '../util/kernel-events';
import type { ContextResetRow } from '../db/board-queue-repo';
import type { Store } from '../db/store';
import { isSessionInvalidatedByResets } from './context';
import type { AssignmentView, AttentionItem } from '@swarmide/shared/v5';
import { buildAssignmentViews } from './assignment-views';
import { buildAttention } from './attention';
import type { RosterService } from './roster-service';

export type ProjectionEventName =
  | 'taskSummary/updated'
  | 'idleRoster/updated'
  | 'assignment/updated'
  | 'attention/updated';

const PROJECTION_EVENTS: ReadonlySet<EventName> = new Set<ProjectionEventName>([
  'taskSummary/updated',
  'idleRoster/updated',
  'assignment/updated',
  'attention/updated',
]);

const ASSIGNMENT_BOARD_KINDS: ReadonlySet<BoardRecord['kind']> = new Set([
  'handoff',
  'review_request',
  'review_verdict',
]);

const ASSIGNMENT_SYSTEM_TYPES: ReadonlySet<string> = new Set([
  'delivery_check_prepared',
  'integration_conflict',
  'review_arbitration',
  'review_escalation_decision',
  'checkpoint_rollback',
]);

interface DirtyChannels {
  summary: boolean;
  assignments: boolean;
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
}

export interface ProjectionPublisherDeps {
  readonly store: Store;
  readonly rosterService: RosterService;
  readonly isClosed: () => boolean;
  readonly emitProjection: <E extends ProjectionEventName>(event: E, payload: KernelEvents[E]) => void;
}

/**
 * Compute authoritative per-seat resumable session & latest `context_reset` hints from SQLite rows.
 * Matches desktop `getSeatSession` semantics while covering full task history (no 20x200 paging backfill).
 */
export function computeSeatSessionHints(
  seats: readonly Seat[],
  sessions: readonly EngineSession[],
  resets: readonly ContextResetRow[],
): Record<SeatId, SeatSessionHint> {
  const sessionById = new Map<string, EngineSession>();
  const sessionsBySeat = new Map<SeatId, Array<{ session: EngineSession; order: number }>>();
  sessions.forEach((session, order) => {
    sessionById.set(session.id, session);
    let list = sessionsBySeat.get(session.seatId);
    if (!list) {
      list = [];
      sessionsBySeat.set(session.seatId, list);
    }
    list.push({ session, order });
  });

  const resetsBySeat = new Map<SeatId, ContextResetRow[]>();
  for (const row of resets) {
    let list = resetsBySeat.get(row.seatId);
    if (!list) {
      list = [];
      resetsBySeat.set(row.seatId, list);
    }
    list.push(row);
  }

  const hints = {} as Record<SeatId, SeatSessionHint>;
  for (const seat of seats) {
    const seatResets = resetsBySeat.get(seat.id) ?? [];
    const lastReset = seatResets.at(-1) ?? null;

    let resolved: EngineSession | null = null;
    if (seat.currentSessionId) {
      resolved = sessionById.get(seat.currentSessionId) ?? null;
    }
    if (!resolved) {
      // Truncate reset-invalidated sessions first, then pick newest nativeId (else newest overall),
      // preserving source array order on equal createdAt to match desktop `getSeatSession`.
      const own = (sessionsBySeat.get(seat.id) ?? [])
        .filter((x) => !isSessionInvalidatedByResets(x.session, seatResets))
        .sort((a, b) => b.session.createdAt - a.session.createdAt || a.order - b.order);
      resolved = own.find((x) => x.session.nativeId)?.session ?? own[0]?.session ?? null;
    }

    hints[seat.id] = {
      resumableSession: resolved
        ? {
            sessionId: resolved.id,
            nativeId: resolved.nativeId,
            backend: resolved.backend,
            model: resolved.model,
            state: resolved.state,
            createdAt: resolved.createdAt,
          }
        : null,
      lastContextResetSeq: lastReset ? lastReset.seq : null,
      lastContextResetAt: lastReset ? lastReset.createdAt : null,
    };
  }
  return hints;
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
 * `taskSummary/updated`, `assignment/updated`, `idleRoster/updated`, `attention/updated`.
 */
export class ProjectionPublisher {
  private closed = false;
  private flushScheduled = false;
  private generation = 0;
  private readonly dirty = new Map<TaskId, DirtyChannels>();
  private readonly cache = new Map<TaskId, PublishedCache>();

  constructor(private readonly deps: ProjectionPublisherDeps) {}

  close(): void {
    this.closed = true;
    this.generation++;
    this.flushScheduled = false;
    this.dirty.clear();
    this.cache.clear();
  }

  /**
   * Warm baseline cache from a `TaskSnapshot` read when a channel is not already dirty,
   * ensuring subsequent transitions (including pre-existing -> empty) always diff accurately.
   */
  seedTaskSnapshot(
    taskId: TaskId,
    data: {
      summary?: TaskSummary | null;
      assignments: readonly AssignmentView[];
      attention?: readonly AttentionItem[];
      idleSeatIds: readonly SeatId[];
    },
  ): void {
    if (this.closed || this.deps.isClosed()) return;
    const pending = this.dirty.get(taskId);
    const entry = this.cacheEntry(taskId);
    if (data.summary !== undefined && entry.summary === undefined && !pending?.summary) {
      entry.summary = JSON.stringify(data.summary);
    }
    if (entry.assignmentViews === undefined && !pending?.assignments) {
      entry.assignmentViews = new Map(data.assignments.map((view) => [view.id, JSON.stringify(view)]));
    }
    if (entry.idleRoster === undefined && !pending?.idleRoster) {
      entry.idleRoster = JSON.stringify(data.idleSeatIds);
      entry.idleSeatSet = new Set(data.idleSeatIds);
    }
    if (data.attention && entry.attention === undefined && !pending?.attention) {
      entry.attention = JSON.stringify(data.attention);
    }
  }

  onDomainEvent<E extends EventName>(event: E, payload: KernelEvents[E]): void {
    if (this.closed || this.deps.isClosed() || PROJECTION_EVENTS.has(event)) return;

    switch (event) {
      case 'task/updated': {
        const p = payload as RpcEvents['task/updated'];
        this.markDirty(p.task.id, { summary: true, idleRoster: true });
        return;
      }
      case 'seat/updated': {
        const p = payload as RpcEvents['seat/updated'];
        this.markDirty(p.seat.taskId, { summary: true, idleRoster: true });
        return;
      }
      case 'session/updated': {
        const p = payload as RpcEvents['session/updated'];
        this.markDirty(p.session.taskId, { idleRoster: true });
        return;
      }
      case 'approval/updated': {
        const p = payload as RpcEvents['approval/updated'];
        this.markDirty(p.approval.taskId, { summary: true, idleRoster: true, attention: true });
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
        this.markDirty(p.taskId, { summary: true, idleRoster: true });
        return;
      }
      case 'board/appended':
      case 'board/updated': {
        const ev = (payload as KernelEvents['board/appended']).event;
        const evType = payloadTypeOf(ev.payload);
        const isGate = ev.kind === 'gate';
        const isRollback = ev.kind === 'system' && evType === 'checkpoint_rollback';
        const touchesAssignments =
          ASSIGNMENT_BOARD_KINDS.has(ev.kind)
          || (isGate && evType === 'review_escalation')
          || (ev.kind === 'agent_message' && evType === 'report_done')
          || (ev.kind === 'system' && evType !== null && ASSIGNMENT_SYSTEM_TYPES.has(evType));
        const touchesIdleRoster = isRollback || this.boardEventMayTouchIdleSeat(ev);
        this.markDirty(ev.taskId, {
          summary: true,
          idleRoster: touchesIdleRoster,
          assignments: touchesAssignments,
          attention: isGate || isRollback,
        });
        return;
      }
      default:
        // High-frequency streams (`turn/item`, `engine/event`, `terminal/*`) and task-independent events
        // (`quota/updated`, `kernel/notice`, `experience/updated`, `talent/updated`, `merge/checkUpdated`)
        // do not mutate the 4 task projection channels.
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
      entry = {};
      this.cache.set(taskId, entry);
    }
    return entry;
  }

  private markDirty(
    taskId: TaskId,
    opts: {
      summary?: boolean;
      assignments?: boolean;
      idleRoster?: boolean;
      attention?: boolean;
    },
  ): void {
    let flags = this.dirty.get(taskId);
    if (!flags) {
      flags = {
        summary: false,
        assignments: false,
        idleRoster: false,
        attention: false,
      };
      this.dirty.set(taskId, flags);
    }
    if (opts.summary) flags.summary = true;
    if (opts.assignments) flags.assignments = true;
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

      if (flags.summary) {
        const summary = this.deps.store.tasks.getTaskSummary(taskId);
        const serialized = JSON.stringify(summary);
        if (entry.summary !== serialized) {
          entry.summary = serialized;
          this.deps.emitProjection('taskSummary/updated', { taskId, summary });
        }
      }

      if (this.closed || this.deps.isClosed()) return;
      if (flags.assignments) {
        const published = (entry.assignmentViews ??= new Map());
        for (const assignment of buildAssignmentViews(this.deps.store, taskId)) {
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
    }
  }
}
