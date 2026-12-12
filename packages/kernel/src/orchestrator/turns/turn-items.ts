import type { EpochMs, NormEvent, TurnId, TurnItemKind, TurnItemPhase, TurnStep } from '@swarmide/shared';
import { isRunningToolStatus } from '@swarmide/shared';
import { type ActiveTurnState, type OrchestratorContext, TERMINAL_TOOL_STATUS } from '../context';

/** Live turn item stream: folds engine events into a turn's steps and emits `turn/item` started/delta/completed pushes. */

const MAX_TOOL_OUTPUT = 8000;
type ToolStep = Extract<TurnStep, { kind: 'tool' }>;

const clip = (s: string | undefined) =>
  s === undefined || s.length <= MAX_TOOL_OUTPUT ? s : `${s.slice(0, MAX_TOOL_OUTPUT)}\n…（已截断，共 ${s.length} 字符）`;

function nextItemId(turn: ActiveTurnState): string {
  return `${turn.kernelTurnId}:${++turn.itemSeq}`;
}

function emitTurnItem(
  ctx: OrchestratorContext,
  turn: ActiveTurnState,
  itemId: string,
  itemKind: TurnItemKind,
  phase: TurnItemPhase,
  at: EpochMs,
  extra?: { delta?: string; step?: TurnStep },
  turnId: TurnId | null = turn.turnId,
): void {
  const seq = (turn.itemRevs.get(itemId) ?? 0) + 1;
  turn.itemRevs.set(itemId, seq);
  ctx.emit('turn/item', {
    taskId: turn.taskId,
    seatId: turn.seatId,
    kernelTurnId: turn.kernelTurnId,
    turnId,
    itemId,
    itemKind,
    phase,
    seq,
    ...(extra?.delta !== undefined ? { delta: extra.delta } : {}),
    ...(extra?.step !== undefined ? { step: structuredClone(extra.step) } : {}),
    at,
  });
}

export function closeOpenProse(ctx: OrchestratorContext, turn: ActiveTurnState, at: EpochMs, turnId: TurnId | null = turn.turnId): void {
  const itemId = turn.openProseItemId;
  if (!itemId) return;
  turn.openProseItemId = null;
  const step = turn.steps.find((s) => s.itemId === itemId);
  if (!step || (step.kind !== 'thought' && step.kind !== 'text')) return;
  if (step.endedAt === undefined) step.endedAt = at;
  emitTurnItem(ctx, turn, itemId, step.kind, 'completed', at, { step }, turnId);
}

export function closeOpenItems(ctx: OrchestratorContext, turn: ActiveTurnState, at: EpochMs, turnId: TurnId | null = turn.turnId): void {
  turn.itemsClosed = true;
  closeOpenProse(ctx, turn, at, turnId);
  if (!turn.openToolItemIds.size) return;
  for (const itemId of [...turn.openToolItemIds]) {
    turn.openToolItemIds.delete(itemId);
    const step = turn.steps.find((s): s is ToolStep => s.kind === 'tool' && s.itemId === itemId);
    if (!step) continue;
    if (isRunningToolStatus(step.status)) step.status = 'unconfirmed';
    if (step.endedAt === undefined) step.endedAt = at;
    emitTurnItem(ctx, turn, itemId, 'tool', 'completed', at, { step }, turnId);
  }
}

/** Applies one engine event to an already matched turn (callers check turn identity first). */
export function applyTurnItemEvent(ctx: OrchestratorContext, turn: ActiveTurnState, ev: NormEvent): void {
  const evTurnId = turn.turnId ?? ev.turnId;
  const appendProse = (kind: 'thought' | 'text', text: string) => {
    const last = turn.steps.at(-1);
    if (last?.kind === kind && last.itemId && last.itemId === turn.openProseItemId) {
      last.text += text;
      last.endedAt = ev.at;
      emitTurnItem(ctx, turn, last.itemId, kind, 'delta', ev.at, { delta: text }, evTurnId);
      return;
    }
    closeOpenProse(ctx, turn, ev.at, evTurnId);
    const itemId = nextItemId(turn);
    const step: TurnStep = { kind, itemId, text, startedAt: ev.at, endedAt: ev.at };
    turn.steps.push(step);
    turn.openProseItemId = itemId;
    emitTurnItem(ctx, turn, itemId, kind, 'started', ev.at, { step: { kind, itemId, text: '', startedAt: ev.at } }, evTurnId);
    emitTurnItem(ctx, turn, itemId, kind, 'delta', ev.at, { delta: text }, evTurnId);
  };
  switch (ev.type) {
    case 'thought_delta':
      if (ev.text) appendProse('thought', ev.text);
      break;
    case 'text_delta':
      if (ev.text) {
        if (ev.messageId) turn.streamedMessageIds.add(ev.messageId);
        else turn.streamedNullMessageText = true;
        turn.textChunks.push(ev.text);
        appendProse('text', ev.text);
      }
      break;
    case 'message':
      if (ev.text) {
        const alreadyStreamed = ev.messageId ? turn.streamedMessageIds.has(ev.messageId) : turn.streamedNullMessageText;
        if (!alreadyStreamed) {
          turn.textChunks.push(ev.text);
          appendProse('text', ev.text);
          closeOpenProse(ctx, turn, ev.at, evTurnId);
        }
      }
      break;
    case 'tool_call': {
      const existingItemId = turn.toolItemIds.get(ev.toolCallId);
      if (existingItemId) {
        const ex = turn.steps.find((s): s is ToolStep => s.kind === 'tool' && s.itemId === existingItemId);
        // Once a tool item reaches terminal/unconfirmed status & emits `completed`, freeze it so live, snapshot, and persisted steps never diverge.
        if (!ex || !turn.openToolItemIds.has(existingItemId) || TERMINAL_TOOL_STATUS.has(ex.status) || ex.status === 'unconfirmed') break;
        ex.title = ev.title || ex.title;
        ex.status = ev.status;
        if (ev.input !== undefined) ex.input = ev.input;
        const isTerminal = TERMINAL_TOOL_STATUS.has(ev.status);
        if (isTerminal && ex.endedAt === undefined) ex.endedAt = ev.at;
        if (isTerminal) {
          if (turn.openToolItemIds.delete(existingItemId))
            emitTurnItem(ctx, turn, existingItemId, 'tool', 'completed', ev.at, { step: ex }, evTurnId);
        } else {
          emitTurnItem(ctx, turn, existingItemId, 'tool', 'delta', ev.at, { step: ex }, evTurnId);
        }
      } else {
        closeOpenProse(ctx, turn, ev.at, evTurnId);
        const itemId = nextItemId(turn);
        turn.toolItemIds.set(ev.toolCallId, itemId);
        const isTerminal = TERMINAL_TOOL_STATUS.has(ev.status);
        const step: ToolStep = {
          kind: 'tool',
          itemId,
          toolCallId: ev.toolCallId,
          name: ev.name,
          toolKind: ev.kind,
          title: ev.title,
          status: ev.status,
          input: ev.input,
          startedAt: ev.at,
          ...(isTerminal ? { endedAt: ev.at } : {}),
        };
        turn.steps.push(step);
        emitTurnItem(ctx, turn, itemId, 'tool', 'started', ev.at, { step }, evTurnId);
        if (isTerminal) emitTurnItem(ctx, turn, itemId, 'tool', 'completed', ev.at, { step }, evTurnId);
        else turn.openToolItemIds.add(itemId);
      }
      break;
    }
    case 'tool_update': {
      const existingItemId = turn.toolItemIds.get(ev.toolCallId);
      if (existingItemId) {
        const ex = turn.steps.find((s): s is ToolStep => s.kind === 'tool' && s.itemId === existingItemId);
        // Once a tool item reaches terminal/unconfirmed status & emits `completed`, freeze it so live, snapshot, and persisted steps never diverge.
        if (!ex || !turn.openToolItemIds.has(existingItemId) || TERMINAL_TOOL_STATUS.has(ex.status) || ex.status === 'unconfirmed') break;
        ex.status = ev.status;
        if (ev.output !== undefined) ex.output = clip(ev.output);
        else if (ev.outputDelta) ex.output = clip(`${ex.output ?? ''}${ev.outputDelta}`);
        if (ev.error !== undefined) ex.error = ev.error;
        const isTerminal = TERMINAL_TOOL_STATUS.has(ev.status);
        if (isTerminal && ex.endedAt === undefined) ex.endedAt = ev.at;
        if (isTerminal) {
          if (turn.openToolItemIds.delete(existingItemId))
            emitTurnItem(ctx, turn, existingItemId, 'tool', 'completed', ev.at, { step: ex }, evTurnId);
        } else {
          emitTurnItem(
            ctx,
            turn,
            existingItemId,
            'tool',
            'delta',
            ev.at,
            { ...(ev.outputDelta ? { delta: ev.outputDelta } : {}), step: ex },
            evTurnId,
          );
        }
      } else {
        // An approval mark for a call this turn never announced (e.g. a CLI-internal request) is not a tool step:
        // nothing would ever close it, so it would sit in the timeline as "待审批" forever. The approval itself is
        // still handled through its own approval_request event.
        if (ev.status === 'awaiting_approval') break;
        closeOpenProse(ctx, turn, ev.at, evTurnId);
        const itemId = nextItemId(turn);
        turn.toolItemIds.set(ev.toolCallId, itemId);
        const isTerminal = TERMINAL_TOOL_STATUS.has(ev.status);
        const step: ToolStep = {
          kind: 'tool',
          itemId,
          toolCallId: ev.toolCallId,
          name: ev.toolCallId,
          toolKind: 'other',
          title: ev.toolCallId,
          status: ev.status,
          output: clip(ev.output ?? ev.outputDelta),
          error: ev.error,
          startedAt: ev.at,
          ...(isTerminal ? { endedAt: ev.at } : {}),
        };
        turn.steps.push(step);
        emitTurnItem(ctx, turn, itemId, 'tool', 'started', ev.at, { step }, evTurnId);
        if (isTerminal) emitTurnItem(ctx, turn, itemId, 'tool', 'completed', ev.at, { step }, evTurnId);
        else turn.openToolItemIds.add(itemId);
      }
      break;
    }
    case 'error':
      turn.lastError = ev.message;
      break;
  }
}
