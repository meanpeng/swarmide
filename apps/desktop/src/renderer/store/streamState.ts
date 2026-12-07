import type { AgentMessagePayload, BoardEvent, EngineEvent, SeatId, TaskId, TurnItemEvent, TurnStep } from '@swarmide/shared';
import type { TurnSummary } from '@swarmide/shared/v5';
import type { ActiveTurnSnapshot, ToolStep, ToolTiming } from './timelineTypes';
import { omitKey, type BufferedEvent } from './taskState';

export interface LiveSeatStream {
  taskId: TaskId;
  kernelTurnId?: string;
  turnId?: string | null;
  text: string;
  thought: string;
  lastLine: string;
  steps: TurnStep[];
  activeTools: {
    toolCallId: string; name: string; title: string; kind: string; status: string;
    input?: unknown; output?: string; error?: string; startedAt?: number; completedAt?: number;
  }[];
  toolTimings?: Record<string, ToolTiming>;
  completedItemIds?: readonly string[];
  flushedItemIds?: readonly string[];
  itemRevs?: Readonly<Record<string, number>>;
  steered?: boolean;
  startedAt?: number;
  updatedAt: number;
}

export const EMPTY_LIVE_STREAMS: Record<string, LiveSeatStream> = {};
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'denied', 'cancelled', 'unconfirmed']);

function emptyStream(
  taskId: TaskId,
  turnId: string | null,
  at: number,
  lastLine = '',
  steered?: boolean,
  kernelTurnId?: string,
): LiveSeatStream {
  return {
    taskId, ...(kernelTurnId ? { kernelTurnId } : {}), turnId, text: '', thought: '', lastLine, steps: [], activeTools: [], toolTimings: {},
    ...(steered !== undefined ? { steered } : {}), startedAt: at, updatedAt: at,
  };
}

function deriveLastLineFromSteps(steps: TurnStep[], fallback = ''): string {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.kind === 'text' && s.text.trim()) return s.text.trim().split('\n').at(-1) ?? fallback;
    if (s.kind === 'tool') return `工具：${s.title}`;
  }
  return fallback;
}

const joinStepsText = (steps: TurnStep[], kind: 'text' | 'thought'): string =>
  steps.reduce((acc, s) => (s.kind === kind ? acc + s.text : acc), '');

const toActiveTool = (s: ToolStep, prev?: LiveSeatStream['activeTools'][number]) => ({
  toolCallId: s.toolCallId, name: s.name, title: s.title, kind: s.toolKind, status: s.status,
  input: s.input !== undefined ? s.input : prev?.input,
  output: s.output !== undefined ? s.output : prev?.output,
  error: s.error !== undefined ? s.error : prev?.error,
  startedAt: s.startedAt ?? prev?.startedAt,
  completedAt: s.endedAt ?? prev?.completedAt,
});

function withDerivedSteps(cur: LiveSeatStream, steps: TurnStep[], fallbackLastLine = ''): Pick<LiveSeatStream, 'text' | 'thought' | 'steps' | 'activeTools' | 'toolTimings' | 'lastLine'> {
  const activeById = new Map(cur.activeTools.map((t) => [t.toolCallId, t]));
  const toolSteps = steps.filter((s): s is ToolStep => s.kind === 'tool');
  const toolTimings: Record<string, ToolTiming> = {};
  for (const s of toolSteps) {
    const prevTiming = cur.toolTimings?.[s.toolCallId];
    const startedAt = s.startedAt ?? prevTiming?.startedAt;
    const completedAt = s.endedAt ?? prevTiming?.completedAt;
    if (typeof startedAt === 'number') toolTimings[s.toolCallId] = { startedAt, completedAt };
  }
  return {
    text: joinStepsText(steps, 'text'),
    thought: joinStepsText(steps, 'thought'),
    steps,
    activeTools: toolSteps.map((s) => toActiveTool(s, activeById.get(s.toolCallId))),
    toolTimings,
    lastLine: deriveLastLineFromSteps(steps, fallbackLastLine),
  };
}

function addCompletedItemId(list: readonly string[] | undefined, itemId: string): readonly string[] {
  if (list?.includes(itemId)) return list;
  return list ? [...list, itemId] : [itemId];
}

function mergeUniqueIds(list: readonly string[] | undefined, ids: Iterable<string>): readonly string[] | undefined {
  let next: string[] | null = null;
  for (const id of ids) {
    if (!id) continue;
    if (next ? next.includes(id) : list?.includes(id)) continue;
    if (!next) next = list ? [...list] : [];
    next.push(id);
  }
  return next ?? list;
}

export function stripFlushedSegmentFromStream(cur: LiveSeatStream, event: BoardEvent): LiveSeatStream {
  if (event.kernelTurnId && cur.kernelTurnId && event.kernelTurnId !== cur.kernelTurnId) return cur;
  if (event.turnId && cur.turnId && event.turnId !== cur.turnId) return cur;
  const payload = event.payload as AgentMessagePayload | null;
  const flushedItemIds = new Set(payload?.flushedItemIds ?? []);
  const nextFlushedIds = mergeUniqueIds(cur.flushedItemIds, flushedItemIds);
  const remainingSteps = cur.steps.filter((step) => !step.itemId || !flushedItemIds.has(step.itemId));

  if (remainingSteps.length === cur.steps.length && nextFlushedIds === cur.flushedItemIds) return cur;
  return {
    ...cur,
    ...(nextFlushedIds ? { flushedItemIds: nextFlushedIds } : {}),
    ...(remainingSteps.length === cur.steps.length ? {} : withDerivedSteps(cur, remainingSteps, '')),
  };
}

function finishStream(streams: Record<string, LiveSeatStream>, seatId: SeatId, kernelTurnId: string | null | undefined, turnId: string | null) {
  const stream = streams[seatId];
  if (!stream) return streams;
  const matches = stream.kernelTurnId && kernelTurnId
    ? stream.kernelTurnId === kernelTurnId
    : stream.turnId === turnId;
  return matches ? omitKey(streams, seatId) : streams;
}

export function applyBoardTurnMessage(streams: Record<string, LiveSeatStream>, event: BoardEvent): Record<string, LiveSeatStream> {
  if (event.kind !== 'agent_message' || event.from.kind !== 'seat') return streams;
  const payload = event.payload as AgentMessagePayload | null;
  const seatId = event.from.seatId;
  const cur = streams[seatId];
  if (!cur || cur.taskId !== event.taskId) return streams;
  if (payload?.turnEnd) return finishStream(streams, seatId, event.kernelTurnId, event.turnId);
  if (!payload?.segment) return streams;
  const next = stripFlushedSegmentFromStream(cur, event);
  return next === cur ? streams : { ...streams, [seatId]: next };
}

export function buildStreamFromActiveTurn(taskId: TaskId, turn: ActiveTurnSnapshot): LiveSeatStream {
  const steps: TurnStep[] = Array.isArray(turn.steps) ? [...turn.steps] : [];
  const toolTimings: Record<string, ToolTiming> = {};
  const activeTools = steps.filter((s): s is ToolStep => s.kind === 'tool').map((s) => {
    if (typeof s.startedAt === 'number') toolTimings[s.toolCallId] = { startedAt: s.startedAt, completedAt: s.endedAt };
    return toActiveTool(s);
  });
  return {
    taskId, ...(turn.kernelTurnId ? { kernelTurnId: turn.kernelTurnId } : {}), turnId: turn.turnId ?? null,
    text: joinStepsText(steps, 'text'), thought: joinStepsText(steps, 'thought'),
    lastLine: deriveLastLineFromSteps(steps, '思考中…'), steps, activeTools, toolTimings,
    startedAt: turn.startedAt, updatedAt: turn.updatedAt ?? turn.startedAt ?? Date.now(),
  };
}

export function replayTaskStreamsFromSnapshot(taskId: TaskId, activeTurns: ActiveTurnSnapshot[], postSnapEvents: BufferedEvent[]): Record<string, LiveSeatStream> {
  let streams: Record<string, LiveSeatStream> = {};
  for (const turn of activeTurns) if (turn?.seatId) streams[turn.seatId] = buildStreamFromActiveTurn(taskId, turn);
  for (const item of postSnapEvents) {
    if (item.kind === 'turn/item' && item.taskId === taskId) streams = applyTurnItemEvent(streams, item);
    else if (item.kind === 'engine/event' && item.taskId === taskId) streams = applyNormEvent(streams, taskId, item.seatId, item.event);
    else if (item.kind === 'board/appended' && item.event.taskId === taskId) streams = applyBoardTurnMessage(streams, item.event);
    else if (item.kind === 'turn/summary' && item.taskId === taskId) {
      const { seatId, kernelTurnId, nativeTurnId } = item.summary;
      streams = finishStream(streams, seatId, kernelTurnId, nativeTurnId);
    }
  }
  return streams;
}

function upsertAt<T>(list: T[], idx: number, item: T): T[] {
  const next = list.slice();
  if (idx >= 0) next[idx] = item; else next.push(item);
  return next;
}

function mergeToolStep(prev: ToolStep, incoming: ToolStep | null, event: TurnItemEvent): ToolStep {
  const isFinalPhase = event.phase === 'completed';
  const prevTerminal = TERMINAL_TOOL_STATUSES.has(prev.status);
  const nextStatus = incoming
    ? (prevTerminal && !isFinalPhase && !TERMINAL_TOOL_STATUSES.has(incoming.status) ? prev.status : incoming.status)
    : prev.status;
  const startedAt = prev.startedAt ?? incoming?.startedAt ?? event.at;
  const endedAt = incoming?.endedAt ?? prev.endedAt ?? (isFinalPhase || TERMINAL_TOOL_STATUSES.has(nextStatus) ? event.at : undefined);
  const output = incoming?.output !== undefined
    ? incoming.output
    : (!incoming && event.delta ? `${prev.output ?? ''}${event.delta}` : prev.output);
  return {
    ...prev,
    itemId: event.itemId,
    name: incoming?.name || prev.name,
    toolKind: incoming?.toolKind || prev.toolKind,
    title: incoming?.title || prev.title,
    status: nextStatus,
    input: incoming?.input !== undefined ? incoming.input : prev.input,
    output,
    error: incoming?.error !== undefined ? incoming.error : prev.error,
    startedAt,
    ...(endedAt !== undefined ? { endedAt } : {}),
  };
}

export function applyTurnItemEvent(prev: Record<string, LiveSeatStream>, event: TurnItemEvent): Record<string, LiveSeatStream> {
  const existing = prev[event.seatId];
  let cur: LiveSeatStream;
  if (existing && existing.taskId === event.taskId) {
    if (existing.kernelTurnId && existing.kernelTurnId !== event.kernelTurnId) {
      // Never let a stale delta/completed or older-timestamp started from another turn replace the active turn stream.
      if (event.phase !== 'started' || (existing.startedAt !== undefined && event.at < existing.startedAt)) return prev;
      cur = emptyStream(event.taskId, event.turnId, event.at, '', undefined, event.kernelTurnId);
    } else {
      cur = existing;
    }
  } else {
    if (event.phase === 'completed' && !event.step) return prev;
    cur = emptyStream(event.taskId, event.turnId, event.at, '', undefined, event.kernelTurnId);
  }

  // Never resurrect an item that was already flushed into a persisted segment.
  if (cur.flushedItemIds?.includes(event.itemId)) return prev;
  // Drop duplicate / out-of-order replays using per-item monotonic revision when present.
  if (event.seq !== undefined) {
    const prevRev = cur.itemRevs?.[event.itemId];
    if (prevRev !== undefined && event.seq <= prevRev) return prev;
  }

  const alreadyCompleted = cur.completedItemIds?.includes(event.itemId) ?? false;
  let nextSteps = cur.steps;
  let completedItemIds = cur.completedItemIds;
  const itemRevs = event.seq !== undefined ? { ...cur.itemRevs, [event.itemId]: event.seq } : cur.itemRevs;

  if (event.itemKind === 'tool') {
    const incoming = event.step?.kind === 'tool' ? event.step : null;
    const idx = cur.steps.findIndex(
      (s) => s.itemId === event.itemId || (incoming !== null && s.kind === 'tool' && s.toolCallId === incoming.toolCallId),
    );
    const prevTool = idx >= 0 && cur.steps[idx]?.kind === 'tool' ? (cur.steps[idx] as ToolStep) : null;
    if (event.phase === 'delta' && (alreadyCompleted || (prevTool && TERMINAL_TOOL_STATUSES.has(prevTool.status)))) {
      return prev;
    }
    if (event.phase === 'completed') completedItemIds = addCompletedItemId(completedItemIds, event.itemId);
    if (prevTool) {
      nextSteps = upsertAt(cur.steps, idx, mergeToolStep(prevTool, incoming, event));
    } else if (incoming) {
      const startedAt = incoming.startedAt ?? event.at;
      const endedAt = incoming.endedAt ?? (event.phase === 'completed' || TERMINAL_TOOL_STATUSES.has(incoming.status) ? event.at : undefined);
      nextSteps = [...cur.steps, { ...incoming, itemId: event.itemId, startedAt, ...(endedAt !== undefined ? { endedAt } : {}) }];
    }
  } else {
    const kind = event.itemKind;
    const incoming = event.step?.kind === kind ? event.step : null;
    const idx = cur.steps.findIndex((s) => s.itemId === event.itemId);
    const prevProse = idx >= 0 && cur.steps[idx]?.kind === kind ? (cur.steps[idx] as Extract<TurnStep, { kind: 'text' | 'thought' }>) : null;
    if (event.phase === 'started') {
      if (prevProse) {
        if (prevProse.startedAt === undefined) {
          nextSteps = upsertAt(cur.steps, idx, { ...prevProse, startedAt: incoming?.startedAt ?? event.at });
        }
      } else {
        const initText = incoming ? incoming.text : (event.delta ?? '');
        nextSteps = [...cur.steps, { kind, itemId: event.itemId, text: initText, startedAt: incoming?.startedAt ?? event.at, endedAt: incoming?.endedAt ?? event.at }];
      }
    } else if (event.phase === 'delta') {
      if (alreadyCompleted) return prev;
      const delta = event.delta ?? '';
      if (prevProse) {
        nextSteps = upsertAt(cur.steps, idx, { ...prevProse, text: prevProse.text + delta, startedAt: prevProse.startedAt ?? event.at, endedAt: event.at });
      } else {
        nextSteps = [...cur.steps, { kind, itemId: event.itemId, text: delta, startedAt: event.at, endedAt: event.at }];
      }
    } else {
      completedItemIds = addCompletedItemId(completedItemIds, event.itemId);
      if (prevProse) {
        nextSteps = upsertAt(cur.steps, idx, {
          ...prevProse,
          text: incoming ? incoming.text : prevProse.text,
          startedAt: prevProse.startedAt ?? incoming?.startedAt ?? event.at,
          endedAt: incoming?.endedAt ?? event.at,
        });
      } else if (incoming) {
        nextSteps = [...cur.steps, { ...incoming, itemId: event.itemId, startedAt: incoming.startedAt ?? event.at, endedAt: incoming.endedAt ?? event.at }];
      }
    }
  }

  return {
    ...prev,
    [event.seatId]: {
      ...cur,
      taskId: event.taskId,
      kernelTurnId: event.kernelTurnId,
      turnId: event.turnId ?? cur.turnId,
      ...(completedItemIds ? { completedItemIds } : {}),
      ...(itemRevs ? { itemRevs } : {}),
      updatedAt: event.at,
      ...withDerivedSteps(cur, nextSteps, cur.lastLine),
    },
  };
}

export function applyTurnItemEventToTaskStreams(
  prev: Record<string, Record<string, LiveSeatStream>>,
  event: TurnItemEvent,
): Record<string, Record<string, LiveSeatStream>> {
  const taskStreams = prev[event.taskId] ?? EMPTY_LIVE_STREAMS;
  const nextTaskStreams = applyTurnItemEvent(taskStreams, event);
  if (nextTaskStreams === taskStreams) return prev;
  return Object.keys(nextTaskStreams).length === 0 ? omitKey(prev, event.taskId) : { ...prev, [event.taskId]: nextTaskStreams };
}

export function applyNormEvent(prev: Record<string, LiveSeatStream>, taskId: TaskId, seatId: SeatId, event: EngineEvent): Record<string, LiveSeatStream> {
  const existing = prev[seatId];
  const cur = existing?.taskId === taskId ? existing : emptyStream(taskId, event.turnId, event.at);
  const patch = (fields: Partial<LiveSeatStream>) => ({
    ...prev, [seatId]: { ...cur, taskId, turnId: event.turnId ?? cur.turnId, updatedAt: event.at, ...fields },
  });

  switch (event.type) {
    case 'turn_started':
      return { ...prev, [seatId]: emptyStream(taskId, event.turnId, event.at, '思考中…', false) };
    case 'steer_accepted':
      return patch({ steered: true });
    default:
      return prev;
  }
}

export function applyNormEventToTaskStreams(prev: Record<string, Record<string, LiveSeatStream>>, taskId: TaskId, seatId: SeatId, event: EngineEvent): Record<string, Record<string, LiveSeatStream>> {
  const taskStreams = prev[taskId] ?? EMPTY_LIVE_STREAMS;
  const nextTaskStreams = applyNormEvent(taskStreams, taskId, seatId, event);
  if (nextTaskStreams === taskStreams) return prev;
  return Object.keys(nextTaskStreams).length === 0 ? omitKey(prev, taskId) : { ...prev, [taskId]: nextTaskStreams };
}

export function applyBoardTurnMessageToTaskStreams(prev: Record<string, Record<string, LiveSeatStream>>, event: BoardEvent): Record<string, Record<string, LiveSeatStream>> {
  const taskStreams = prev[event.taskId];
  if (!taskStreams) return prev;
  const nextTaskStreams = applyBoardTurnMessage(taskStreams, event);
  return nextTaskStreams === taskStreams ? prev : { ...prev, [event.taskId]: nextTaskStreams };
}

export function applyTurnSummaryToTaskStreams(prev: Record<string, Record<string, LiveSeatStream>>, summary: TurnSummary): Record<string, Record<string, LiveSeatStream>> {
  const streams = prev[summary.taskId] ?? EMPTY_LIVE_STREAMS;
  const next = finishStream(streams, summary.seatId, summary.kernelTurnId, summary.nativeTurnId);
  if (next === streams) return prev;
  return Object.keys(next).length ? { ...prev, [summary.taskId]: next } : omitKey(prev, summary.taskId);
}
