import type { Seat, TaskId } from '@swarmide/shared';
import type { OrchestratorContext } from '../context';

export type AssignContextChoice = 'keep' | 'compact' | 'reset';

/** A carried-over session at or above this share of its window needs an explicit context choice. */
const ASSIGN_CONTEXT_USED_PCT = 30;
/** A carried-over session idle at least this long needs an explicit context choice. */
export const ASSIGN_CONTEXT_STALE_MS = 2 * 60 * 60 * 1000;

export interface AssignContextCheck {
  assigned: false;
  needsContextChoice: true;
  seatHandle: string;
  contextUsedPct: number | null;
  idleMinutes: number | null;
  lastAssignment: { title: string; state: string; minutesAgo: number } | null;
  hint: string;
}

/**
 * When the lead assigns to an idle member that still carries a large or stale session and did not say what to do
 * with it, return the member's state instead of assigning. Fresh members, busy members (follow-ups queue behind
 * current work) and explicit choices pass straight through.
 */
export function assignContextCheck(
  ctx: OrchestratorContext,
  taskId: TaskId,
  seat: Seat,
  choice: AssignContextChoice | null,
): AssignContextCheck | null {
  if (choice !== null || seat.role !== 'member' || seat.runtime !== 'idle' || !seat.currentSessionId) return null;
  const { store } = ctx;
  const session = store.runtime.getSession(seat.currentSessionId);
  if (!session) return null;
  const assignments = store.workflow.assignmentsOf(taskId, seat.id);
  if (assignments.some((a) => a.state !== 'accepted' && a.state !== 'cancelled')) return null;
  const c = session.context;
  const usedPct = c && c.usedTokens !== null && c.windowTokens ? Math.round((c.usedTokens / c.windowTokens) * 100) : null;
  const last = assignments.at(-1) ?? null;
  // Persisted turn times cover chats and reviews too; session context timestamps are not persisted.
  const lastActive = Math.max(store.turnSummaries.lastActivityOfSeat(taskId, seat.id) ?? 0, last?.updatedAt ?? 0, session.createdAt);
  const now = ctx.now();
  const stale = now - lastActive >= ASSIGN_CONTEXT_STALE_MS;
  if (!stale && (usedPct === null || usedPct < ASSIGN_CONTEXT_USED_PCT)) return null;
  const minutes = (ms: number) => Math.max(0, Math.round(ms / 60000));
  return {
    assigned: false,
    needsContextChoice: true,
    seatHandle: seat.handle,
    contextUsedPct: usedPct,
    idleMinutes: minutes(now - lastActive),
    lastAssignment: last ? { title: last.title, state: last.state, minutesAgo: minutes(now - last.updatedAt) } : null,
    hint: '未派出。该成员带着较多或较久的旧上下文：请带 context 重新调用 assign（续作 keep / 不相关新活 reset / 相关但用量高 compact）。',
  };
}
