import {
  AUTO_RESUME_MAX_AGE_MS,
  DECISION_GATE_KINDS,
  hostResumeBlockedReason,
  isHostInterruptOrigin,
  type BackendKind,
  type BoardRecord,
  type BoardSeq,
  type DecisionOwner,
  type EngineCapabilities,
  type HostInterruptOrigin,
  type HostResumeBlockReason,
  type QuotaSnapshot,
  type RecoverySettings,
  type Seat,
  type SeatId,
  type Task,
  type TaskId,
} from '@swarmide/shared';
import type { Store } from '../../db/store';
import { emitSeat, readJsonMeta, writeJsonMeta, type OrchestratorContext } from '../context';
import { recordHostInterruptBarrier } from './host-interrupt-barriers';

const RECOVERY_SETTINGS_KEY = 'recovery_settings_v1';
const DEFAULT_RECOVERY_SETTINGS: RecoverySettings = { autoResumeOnRestart: true };

export function readStoredRecoverySettings(store: Store): RecoverySettings {
  const stored = readJsonMeta<Partial<RecoverySettings>>(store, RECOVERY_SETTINGS_KEY, {});
  return {
    autoResumeOnRestart:
      typeof stored.autoResumeOnRestart === 'boolean' ? stored.autoResumeOnRestart : DEFAULT_RECOVERY_SETTINGS.autoResumeOnRestart,
  };
}

export function writeStoredRecoverySettings(store: Store, patch: Partial<RecoverySettings>): RecoverySettings {
  const current = readStoredRecoverySettings(store);
  const next: RecoverySettings = {
    autoResumeOnRestart: typeof patch.autoResumeOnRestart === 'boolean' ? patch.autoResumeOnRestart : current.autoResumeOnRestart,
  };
  return writeJsonMeta(store, RECOVERY_SETTINGS_KEY, next);
}

export interface HostResumeDeps {
  probeBackends(): Promise<EngineCapabilities[]>;
  onShutdown: Promise<void>;
  wasAwaitingApproval(seatId: SeatId): boolean;
  retrySeat(taskId: TaskId, seatId: SeatId, opts: { mode: 'auto'; alsoResumingHandles?: string[]; drain: false }): Promise<unknown>;
}

export interface AutoResumeTaskCandidates {
  task: Task;
  seats: Array<{ seat: Seat; origin: HostInterruptOrigin }>;
}

export function collectAutoResumeCandidates(store: Store): AutoResumeTaskCandidates[] {
  if (!readStoredRecoverySettings(store).autoResumeOnRestart) return [];
  const candidatesByTask: AutoResumeTaskCandidates[] = [];
  for (const task of store.tasks.listTasks(false)) {
    if (task.status !== 'active' && task.status !== 'paused') continue;
    const seats: Array<{ seat: Seat; origin: HostInterruptOrigin }> = [];
    for (const seat of store.tasks.listSeats(task.id)) {
      if (seat.lifecycle !== 'active' || seat.runtime !== 'idle' || !isHostInterruptOrigin(seat.statusReason)) continue;
      seats.push({ seat, origin: seat.statusReason });
    }
    if (seats.length > 0) candidatesByTask.push({ task, seats });
  }
  return candidatesByTask;
}

function isPoolExhausted(snapshot: QuotaSnapshot, now: number): boolean {
  return snapshot.windows.some((w) => w.status === 'exhausted' && (w.resetsAt === null || w.resetsAt > now));
}

function isBackendQuotaExhausted(store: Store, backend: BackendKind, now: number): boolean {
  const pools = store.runtime.latestQuotas().filter((q) => q.backend === backend);
  return pools.length > 0 && pools.every((q) => isPoolExhausted(q, now));
}

function hasSeatQuotaGate(store: Store, taskId: TaskId, seatId: SeatId): boolean {
  const gates = [...store.gates.pendingGates(taskId, ['quota_blocked']), ...store.gates.scheduledQuotaWaits(taskId)];
  return gates.some((g) => (g.payload as { seatId?: string } | null)?.seatId === seatId);
}

function hasInterruptedApproval(store: Store, taskId: TaskId, seat: Seat, wasAwaitingApproval: boolean): boolean {
  if (wasAwaitingApproval) return true;
  if (store.workflow.pendingApprovals(taskId).some((a) => a.seatId === seat.id)) return true;
  const approvals = store.workflow.approvalsOfSeat(taskId, seat.id);
  if (!approvals.length) return false;
  const latestTurnStart = store.execution.latestSeatTurnStartAt(taskId, seat.id);
  for (let i = approvals.length - 1; i >= 0; i--) {
    const a = approvals[i]!;
    if (a.state === 'pending') return true;
    if (seat.currentSessionId && a.sessionId !== seat.currentSessionId) continue;
    if (a.state === 'expired' && a.decidedBy === null && a.decidedAt !== null) {
      const fromLatestTurn = latestTurnStart === null || a.decidedAt >= latestTurnStart;
      if (fromLatestTurn && !store.turnSummaries.hasNormalTurnEndSince(taskId, seat.id, a.decidedAt)) return true;
    }
    break;
  }
  return false;
}

function isAwaitingUserDecision(store: Store, task: Task, seat: Seat): boolean {
  const pendingUserGates = store.gates
    .pendingGates(task.id, DECISION_GATE_KINDS)
    .filter((g) => ((g.payload as DecisionOwner).decisionOwner ?? 'user') === 'user');
  for (const gate of pendingUserGates) {
    const p = gate.payload as Record<string, unknown> | null;
    const type = p?.type;
    if (type === 'ask_user') {
      if (p?.askerSeatId === seat.id || seat.role === 'lead') return true;
    } else if (type === 'staffing_proposal') {
      if (seat.role === 'lead') return true;
    } else if (type === 'review_escalation') {
      if (seat.role === 'lead' || p?.authorHandle === seat.handle) return true;
    }
  }
  return false;
}

/**
 * Computes when the seat was last active before the interruption, strictly from kernel-clock (`ctx.now()`) sources.
 * For `host_crash`, `engine_sessions.closed_at` is excluded because `reconcileDeadSessions` stamps it with restart time.
 */
function computeInterruptedAt(store: Store, task: Task, seat: Seat, origin: HostInterruptOrigin): number {
  const times: number[] = [];
  const session = seat.currentSessionId ? store.runtime.getSession(seat.currentSessionId) : null;
  if (origin === 'host_shutdown' && session?.closedAt != null) times.push(session.closedAt);
  if (session?.createdAt != null) times.push(session.createdAt);
  const turnAt = store.turnSummaries.lastKernelActivityOfSeat(task.id, seat.id);
  if (turnAt !== null) times.push(turnAt);
  const execAt = store.execution.latestSeatActivityAt(task.id, seat.id);
  if (execAt !== null) times.push(execAt);
  if (times.length === 0) times.push(seat.createdAt, task.updatedAt);
  return Math.max(...times);
}

/**
 * Cross-restart anti-loop check derived purely from declared `system:seat_resumed` board facts and `turn_summaries`:
 * if the seat's latest resume was automatic, require a real turn triggered at or after that resume to have finished
 * normally (`end_turn`). Keeps loops broken across crashes/pending mail, while clearing once a subsequent wakeup
 * actually completes normally (even if the old `seat_resumed` delivery stayed `unknown_outcome`).
 */
function isAutoResumeLoop(store: Store, taskId: TaskId, seatId: SeatId): boolean {
  const resumeEvents = store.execution.kernelEventsOfType(taskId, 'seat_resumed').filter((e) => e.payload.seatId === seatId);
  const latest = resumeEvents.at(-1);
  if (!latest || latest.payload.mode !== 'auto') return false;
  return !store.turnSummaries.hasNormalTurnEndSince(taskId, seatId, latest.createdAt, latest.seq as BoardSeq);
}

function evaluateBlockReason(
  store: Store,
  task: Task,
  seat: Seat,
  origin: HostInterruptOrigin,
  availableBackends: ReadonlySet<BackendKind>,
  wasAwaitingApproval: boolean,
  now: number,
): HostResumeBlockReason | null {
  if (task.status === 'paused') return 'task_paused';
  if (hasInterruptedApproval(store, task.id, seat, wasAwaitingApproval)) return 'awaiting_approval';
  if (isAwaitingUserDecision(store, task, seat)) return 'awaiting_user';
  if (hasSeatQuotaGate(store, task.id, seat.id) || isBackendQuotaExhausted(store, seat.model.backend, now)) return 'quota_exhausted';
  const interruptedAt = computeInterruptedAt(store, task, seat, origin);
  if (now - interruptedAt > AUTO_RESUME_MAX_AGE_MS) return 'expired';
  if (isAutoResumeLoop(store, task.id, seat.id)) return 'loop';
  if (!availableBackends.has(seat.model.backend)) return 'backend_unavailable';
  return null;
}

function recordBlockedSeat(
  ctx: OrchestratorContext,
  taskId: TaskId,
  seat: Seat,
  origin: HostInterruptOrigin,
  reason: HostResumeBlockReason,
): void {
  const { store } = ctx;
  const now = ctx.now();
  let blockedEvent: BoardRecord | null = null;
  store.tx(() => {
    store.tasks.updateSeat(taskId, seat.id, { runtime: 'idle', statusReason: hostResumeBlockedReason(reason) });
    if (reason === 'loop') {
      blockedEvent = store.board.appendEvent({
        taskId,
        kind: 'system',
        from: { kind: 'kernel' },
        body: `@${seat.handle} 上次自动续跑在正常结束前再次被中断，已停止自动续跑。请核对已完成的操作和当前状态后手动继续。`,
        payload: { type: 'seat_resume_blocked', seatId: seat.id, reason, previousReason: origin },
        createdAt: now,
      });
      // Advance barrier past any startup-reconcile kernel events so a loop-blocked seat never self-wakes.
      recordHostInterruptBarrier(store, taskId, seat.id);
    }
  });
  if (blockedEvent) ctx.emit('board/appended', { event: store.board.getEvent(taskId, (blockedEvent as BoardRecord).seq)! });
  emitSeat(ctx, taskId, seat.id);
}

/**
 * Runs once on startup after reconciliation and MCP attachment: probes engine availability and auto-resumes
 * interrupted (`host_crash` / `host_shutdown`) seats that pass all safety, exclusion, and anti-loop checks.
 * Members are enqueued before the task's lead, and a single `drainQueue()` enforces concurrency caps.
 */
export async function autoResumeInterruptedSeats(
  ctx: OrchestratorContext,
  deps: HostResumeDeps,
  precollected?: readonly AutoResumeTaskCandidates[],
): Promise<void> {
  const { store } = ctx;
  if (ctx.isClosed() || !readStoredRecoverySettings(store).autoResumeOnRestart) return;

  const candidatesByTask = precollected ?? collectAutoResumeCandidates(store);
  if (candidatesByTask.length === 0) return;

  const probed = await Promise.race([deps.probeBackends().catch(() => [] as EngineCapabilities[]), deps.onShutdown.then(() => null)]);
  if (ctx.isClosed() || probed === null) return;
  const availableBackends = new Set<BackendKind>(probed.filter((c) => c.cliVersion && c.cliVersion !== 'not_found').map((c) => c.backend));

  const now = ctx.now();
  let resumedAny = false;

  for (const { task, seats } of candidatesByTask) {
    if (ctx.isClosed()) return;
    const freshTask = store.tasks.getTask(task.id);
    if (!freshTask || (freshTask.status !== 'active' && freshTask.status !== 'paused')) continue;

    // Evaluate members before lead so we know which sibling members are resuming alongside the lead.
    const ordered = [...seats].sort((a, b) => (a.seat.role === 'lead' ? 1 : 0) - (b.seat.role === 'lead' ? 1 : 0));
    const eligibleMembers: Seat[] = [];
    let eligibleLead: Seat | null = null;

    for (const { seat: initialSeat, origin } of ordered) {
      const seat = store.tasks.getSeat(freshTask.id, initialSeat.id);
      if (!seat || seat.lifecycle !== 'active' || seat.runtime !== 'idle' || !isHostInterruptOrigin(seat.statusReason)) continue;
      const block = evaluateBlockReason(store, freshTask, seat, origin, availableBackends, deps.wasAwaitingApproval(seat.id), now);
      if (block) {
        recordBlockedSeat(ctx, freshTask.id, seat, origin, block);
        continue;
      }
      if (seat.role === 'lead') eligibleLead = seat;
      else eligibleMembers.push(seat);
    }

    const resumingHandles: string[] = [];
    for (const member of eligibleMembers) {
      if (ctx.isClosed()) return;
      try {
        await deps.retrySeat(freshTask.id, member.id, { mode: 'auto', drain: false });
        resumingHandles.push(member.handle);
        resumedAny = true;
      } catch (err) {
        console.error('自动续跑成员失败', member.id, err);
      }
    }
    if (eligibleLead && !ctx.isClosed()) {
      try {
        await deps.retrySeat(freshTask.id, eligibleLead.id, {
          mode: 'auto',
          alsoResumingHandles: resumingHandles.length ? resumingHandles : undefined,
          drain: false,
        });
        resumedAny = true;
      } catch (err) {
        console.error('自动续跑主控失败', eligibleLead.id, err);
      }
    }
  }

  if (resumedAny && !ctx.isClosed()) ctx.drainQueue();
}
