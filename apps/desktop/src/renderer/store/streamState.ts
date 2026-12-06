import type { AgentMessagePayload, BoardEvent, NormEvent, SeatId, TaskId, TurnStep } from '@swarmide/shared';
import type { ActiveTurnSnapshot, ToolStep, ToolTiming } from '../components/timeline/types';
import { omitKey, type BufferedEvent } from './taskState';

export interface LiveSeatStream {
  taskId: TaskId;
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
  steered?: boolean;
  startedAt?: number;
  updatedAt: number;
}

export const EMPTY_LIVE_STREAMS: Record<string, LiveSeatStream> = {};
const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'denied', 'cancelled']);

function emptyStream(taskId: TaskId, turnId: string | null, at: number, lastLine = '', steered?: boolean): LiveSeatStream {
  return {
    taskId, turnId, text: '', thought: '', lastLine, steps: [], activeTools: [], toolTimings: {},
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

function consumeFlushedProse(rawText: string, flushedQueue: string[]): string | null {
  if (flushedQueue.length === 0) return rawText;
  if (!rawText.trim()) return null;
  let remaining = rawText;
  while (flushedQueue.length > 0) {
    const head = flushedQueue[0]!;
    const remTrimStart = remaining.trimStart();
    if (!remTrimStart) return null;
    const remTrimmed = remTrimStart.trimEnd();
    if (remTrimmed === head) { flushedQueue.shift(); return null; }
    if (remTrimStart.startsWith(head)) {
      flushedQueue.shift();
      remaining = remTrimStart.slice(head.length);
      if (!remaining.trim()) return null;
      continue;
    }
    if (head.startsWith(remTrimmed)) {
      flushedQueue[0] = head.slice(remTrimmed.length).trimStart();
      if (!flushedQueue[0]) flushedQueue.shift();
      return null;
    }
    break;
  }
  return remaining;
}

export function stripFlushedSegmentFromStream(cur: LiveSeatStream, event: BoardEvent): LiveSeatStream {
  if (event.turnId && cur.turnId && event.turnId !== cur.turnId) return cur;
  const payload = event.payload as AgentMessagePayload | null | undefined;
  const flushedSteps = Array.isArray(payload?.steps) ? payload.steps : null;

  const flushedToolIds = new Set<string>();
  const flushedTexts: string[] = [];
  const flushedThoughts: string[] = [];
  if (flushedSteps) {
    for (const s of flushedSteps) {
      if (s.kind === 'tool') flushedToolIds.add(s.toolCallId);
      else if (s.text.trim()) (s.kind === 'text' ? flushedTexts : flushedThoughts).push(s.text.trim());
    }
  } else if (event.body.trim()) {
    flushedTexts.push(event.body.trim());
  }

  const remainingSteps: TurnStep[] = [];
  for (const step of cur.steps) {
    if (step.kind === 'tool') {
      if (flushedSteps !== null ? !flushedToolIds.has(step.toolCallId) : !TERMINAL_TOOL_STATUSES.has(step.status)) remainingSteps.push(step);
    } else {
      const rest = consumeFlushedProse(step.text, step.kind === 'text' ? flushedTexts : flushedThoughts);
      if (rest) remainingSteps.push({ ...step, text: rest });
    }
  }

  const activeById = new Map(cur.activeTools.map((t) => [t.toolCallId, t]));
  const remainingToolSteps = remainingSteps.filter((s): s is ToolStep => s.kind === 'tool');
  const nextTimings: Record<string, ToolTiming> = {};
  if (cur.toolTimings) for (const s of remainingToolSteps) if (cur.toolTimings[s.toolCallId]) nextTimings[s.toolCallId] = cur.toolTimings[s.toolCallId]!;

  return {
    ...cur,
    text: joinStepsText(remainingSteps, 'text'),
    thought: joinStepsText(remainingSteps, 'thought'),
    steps: remainingSteps,
    activeTools: remainingToolSteps.map((s) => toActiveTool(s, activeById.get(s.toolCallId))),
    toolTimings: nextTimings,
    lastLine: deriveLastLineFromSteps(remainingSteps, ''),
  };
}

export function applySegmentFlushToStreams(streams: Record<string, LiveSeatStream>, event: BoardEvent): Record<string, LiveSeatStream> {
  if (event.kind !== 'agent_message' || event.from.kind !== 'seat' || !(event.payload as AgentMessagePayload | null | undefined)?.segment) return streams;
  const seatId = event.from.seatId;
  const cur = streams[seatId];
  if (!cur || cur.taskId !== event.taskId) return streams;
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
    taskId, turnId: turn.turnId ?? null, text: joinStepsText(steps, 'text'), thought: joinStepsText(steps, 'thought'),
    lastLine: deriveLastLineFromSteps(steps, '思考中…'), steps, activeTools, toolTimings,
    startedAt: turn.startedAt, updatedAt: turn.updatedAt ?? turn.startedAt ?? Date.now(),
  };
}

export function replayTaskStreamsFromSnapshot(taskId: TaskId, activeTurns: ActiveTurnSnapshot[], postSnapEvents: BufferedEvent[]): Record<string, LiveSeatStream> {
  let streams: Record<string, LiveSeatStream> = {};
  for (const turn of activeTurns) if (turn?.seatId) streams[turn.seatId] = buildStreamFromActiveTurn(taskId, turn);
  for (const item of postSnapEvents) {
    if (item.kind === 'engine/event' && item.taskId === taskId) streams = applyNormEvent(streams, taskId, item.seatId, item.event);
    else if (item.kind === 'board/appended' && item.event.taskId === taskId) streams = applySegmentFlushToStreams(streams, item.event);
  }
  return streams;
}

function appendProseStep(steps: TurnStep[], kind: 'text' | 'thought', delta: string, at: number): TurnStep[] {
  const next = steps.slice();
  const last = next.at(-1);
  if (last?.kind === kind) next[next.length - 1] = { ...last, kind, text: last.text + delta, startedAt: last.startedAt ?? at, endedAt: at };
  else next.push({ kind, text: delta, startedAt: at, endedAt: at });
  return next;
}

function upsertAt<T>(list: T[], idx: number, item: T): T[] {
  const next = list.slice();
  if (idx >= 0) next[idx] = item; else next.push(item);
  return next;
}

export function applyNormEvent(prev: Record<string, LiveSeatStream>, taskId: TaskId, seatId: SeatId, event: NormEvent): Record<string, LiveSeatStream> {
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
    case 'text_delta': {
      const text = cur.text + event.text;
      return patch({ text, steps: appendProseStep(cur.steps, 'text', event.text, event.at), lastLine: text.trim().split('\n').at(-1) ?? '' });
    }
    case 'thought_delta':
      return patch({ thought: cur.thought + event.text, steps: appendProseStep(cur.steps, 'thought', event.text, event.at) });
    case 'tool_call': {
      const prevTiming = cur.toolTimings?.[event.toolCallId];
      const startedAt = prevTiming?.startedAt ?? event.at;
      const completedAt = TERMINAL_TOOL_STATUSES.has(event.status) ? prevTiming?.completedAt ?? event.at : prevTiming?.completedAt;
      const stepIdx = cur.steps.findIndex((s) => s.kind === 'tool' && s.toolCallId === event.toolCallId);
      const prevStep = stepIdx >= 0 ? (cur.steps[stepIdx] as ToolStep) : null;
      const toolStep: ToolStep = {
        kind: 'tool', toolCallId: event.toolCallId, name: event.name, toolKind: event.kind, title: event.title, status: event.status,
        input: event.input !== undefined ? event.input : prevStep?.input, output: prevStep?.output, error: prevStep?.error,
        startedAt: prevStep?.startedAt ?? startedAt, endedAt: completedAt ?? prevStep?.endedAt,
      };
      const toolIdx = cur.activeTools.findIndex((t) => t.toolCallId === event.toolCallId);
      return patch({
        steps: upsertAt(cur.steps, stepIdx, toolStep),
        activeTools: upsertAt(cur.activeTools, toolIdx, toActiveTool(toolStep, toolIdx >= 0 ? cur.activeTools[toolIdx] : undefined)),
        toolTimings: { ...cur.toolTimings, [event.toolCallId]: { startedAt, completedAt } },
        lastLine: `工具：${event.title}`,
      });
    }
    case 'tool_update': {
      const prevStep = cur.steps.find((s): s is ToolStep => s.kind === 'tool' && s.toolCallId === event.toolCallId);
      const prevTiming = cur.toolTimings?.[event.toolCallId];
      const startedAt = prevStep?.startedAt ?? prevTiming?.startedAt ?? event.at;
      const prevEnd = prevStep?.endedAt ?? prevTiming?.completedAt;
      const completedAt = TERMINAL_TOOL_STATUSES.has(event.status) ? prevEnd ?? event.at : prevEnd;
      const mergeOut = (curOut?: string) => event.output ?? (event.outputDelta ? `${curOut ?? ''}${event.outputDelta}` : curOut);
      return patch({
        steps: cur.steps.map((s) => s.kind === 'tool' && s.toolCallId === event.toolCallId ? { ...s, status: event.status, output: mergeOut(s.output), error: event.error ?? s.error, startedAt: s.startedAt ?? startedAt, endedAt: completedAt } : s),
        activeTools: cur.activeTools.map((t) => t.toolCallId === event.toolCallId ? { ...t, status: event.status, output: mergeOut(t.output), error: event.error ?? t.error, startedAt: t.startedAt ?? startedAt, completedAt } : t),
        toolTimings: { ...cur.toolTimings, [event.toolCallId]: { startedAt, completedAt } },
      });
    }
    case 'turn_end':
      return omitKey(prev, seatId);
    default:
      return prev;
  }
}

export function applyNormEventToTaskStreams(prev: Record<string, Record<string, LiveSeatStream>>, taskId: TaskId, seatId: SeatId, event: NormEvent): Record<string, Record<string, LiveSeatStream>> {
  const taskStreams = prev[taskId] ?? EMPTY_LIVE_STREAMS;
  const nextTaskStreams = applyNormEvent(taskStreams, taskId, seatId, event);
  if (nextTaskStreams === taskStreams) return prev;
  return Object.keys(nextTaskStreams).length === 0 ? omitKey(prev, taskId) : { ...prev, [taskId]: nextTaskStreams };
}

export function applySegmentFlushToTaskStreams(prev: Record<string, Record<string, LiveSeatStream>>, event: BoardEvent): Record<string, Record<string, LiveSeatStream>> {
  const taskStreams = prev[event.taskId];
  if (!taskStreams) return prev;
  const nextTaskStreams = applySegmentFlushToStreams(taskStreams, event);
  return nextTaskStreams === taskStreams ? prev : { ...prev, [event.taskId]: nextTaskStreams };
}
