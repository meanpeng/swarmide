import type {
  AutoApprovalSummaryPayload,
  BoardRecord,
  BoardSeq,
  ExperienceId,
  ExperienceRecalledEventPayload,
  ExperienceSystemEventPayload,
  KernelTurnId,
  NormEvent,
  PersistedTurnStep,
  TaskId,
  ToolKind,
  TurnFiles,
  TurnSummary,
} from '@swarmide/shared';
import type { Store } from '../../db/store';
import type { ActiveTurnState } from '../ports';
import { storedTurnMessage } from '../../util/turn-message';

const FAILED_TOOL_STATUSES = new Set(['failed', 'denied']);
const TOOL_KINDS = new Set<ToolKind>(['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'mcp', 'other']);

const sysType = (ev: BoardRecord): string | null =>
  ev.kind === 'system' && ev.payload && typeof ev.payload === 'object' ? String((ev.payload as { type?: unknown }).type ?? '') : null;

/** Steps of a kernel turn, concatenated across flushed segments and the final record. */
export function turnSteps(events: readonly BoardRecord[]): PersistedTurnStep[] {
  return events.flatMap((event) => (storedTurnMessage(event)?.steps ?? []).map((step) => ({ ...step, boardSeq: event.seq })));
}

/**
 * Builds the turn summary from every board event recorded for the kernel turn. Counting runs over all items
 * (segments interleave with still-running tools), never over a truncated "up to max itemId" prefix.
 */
export function buildTurnSummary(
  store: Store,
  turn: ActiveTurnState,
  end: Extract<NormEvent, { type: 'turn_end' }> | null,
  files: TurnFiles,
  now: number,
): TurnSummary {
  const events = store.board.eventsOfKernelTurn(turn.taskId, turn.kernelTurnId);
  const persistedSteps = turnSteps(events);
  const hasFinalRecord = events.some((ev) => Boolean(storedTurnMessage(ev)?.turnEnd));
  const persistedIds = new Set(persistedSteps.map((s) => s.itemId).filter((id): id is string => Boolean(id)));
  const allSteps = hasFinalRecord
    ? persistedSteps
    : [...persistedSteps, ...turn.steps.filter((s) => !s.itemId || !persistedIds.has(s.itemId))];
  const tools: Partial<Record<ToolKind, number>> = {};
  let failedTools = 0;
  let thoughtMs = 0;
  for (const step of allSteps) {
    if (step.kind === 'tool') {
      const kind = (TOOL_KINDS.has(step.toolKind as ToolKind) ? step.toolKind : 'other') as ToolKind;
      tools[kind] = (tools[kind] ?? 0) + 1;
      if (FAILED_TOOL_STATUSES.has(step.status)) failedTools++;
    } else if (step.kind === 'thought' && typeof step.startedAt === 'number' && typeof step.endedAt === 'number') {
      thoughtMs += Math.max(0, step.endedAt - step.startedAt);
    }
  }
  const recalled = new Set<ExperienceId>();
  const recorded = new Set<ExperienceId>();
  let autoApprovals = 0;
  let answerSeq: BoardSeq | null = null;
  for (const ev of events) {
    const type = sysType(ev);
    if (type === 'experience_recalled') for (const e of (ev.payload as ExperienceRecalledEventPayload).entries) recalled.add(e.id);
    else if (type === 'experience_recorded') recorded.add((ev.payload as ExperienceSystemEventPayload).entryId);
    else if (type === 'auto_approval_summary') {
      const p = ev.payload as AutoApprovalSummaryPayload;
      autoApprovals += p.sandboxTotal + p.policyTotal;
    } else if (ev.kind === 'agent_message' && ev.from.kind === 'seat' && ev.body.trim()) answerSeq = ev.seq;
  }
  const endedAt = end?.at ?? now;
  const durationMs =
    typeof end?.durationMs === 'number' && Number.isFinite(end.durationMs) ? end.durationMs : Math.max(0, endedAt - turn.startedAt);
  return {
    taskId: turn.taskId,
    kernelTurnId: turn.kernelTurnId as KernelTurnId,
    nativeTurnId: turn.turnId ?? end?.turnId ?? null,
    seatId: turn.seatId,
    startedAt: turn.startedAt,
    endedAt,
    durationMs,
    stopReason: end?.stopReason ?? null,
    thoughtMs,
    tools,
    failedTools,
    files,
    recalledExperienceIds: [...recalled],
    recordedExperienceIds: [...recorded],
    autoApprovals,
    triggerSeqs: [...turn.triggerSeqs] as BoardSeq[],
    answerSeq,
    updatedAt: now,
  };
}

export function turnStepsOf(store: Store, taskId: TaskId, kernelTurnId: string): PersistedTurnStep[] {
  return turnSteps(store.board.eventsOfKernelTurn(taskId, kernelTurnId));
}
