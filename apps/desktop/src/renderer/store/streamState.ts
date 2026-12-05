import type { AgentMessagePayload, BoardEvent, NormEvent, SeatId, TaskId, TurnStep } from '@swarmide/shared';
import type { ActiveTurnSnapshot, ToolStep, ToolTiming } from '../components/timeline/types';
import type { BufferedEvent } from './taskState';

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

function deriveLastLineFromSteps(steps: TurnStep[], fallback = ''): string {
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    if (s.kind === 'text' && s.text.trim()) {
      const lines = s.text.trim().split('\n');
      return lines[lines.length - 1] ?? fallback;
    }
    if (s.kind === 'tool') return `工具：${s.title}`;
  }
  return fallback;
}

function joinStepsText(steps: TurnStep[], kind: 'text' | 'thought'): string {
  let out = '';
  for (const s of steps) if (s.kind === kind) out += s.text;
  return out;
}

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
      else if (s.kind === 'text' && s.text.trim()) flushedTexts.push(s.text.trim());
      else if (s.kind === 'thought' && s.text.trim()) flushedThoughts.push(s.text.trim());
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
  if (event.kind !== 'agent_message' || event.from.kind !== 'seat') return streams;
  if (!(event.payload as AgentMessagePayload | null | undefined)?.segment) return streams;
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
  const last = next[next.length - 1];
  if (last && last.kind === kind) next[next.length - 1] = { ...last, kind, text: last.text + delta, startedAt: last.startedAt ?? at, endedAt: at };
  else next.push({ kind, text: delta, startedAt: at, endedAt: at });
  return next;
}

export function applyNormEvent(prev: Record<string, LiveSeatStream>, taskId: TaskId, seatId: SeatId, event: NormEvent): Record<string, LiveSeatStream> {
  const existing = prev[seatId];
  const current: LiveSeatStream = existing && existing.taskId === taskId
    ? existing
    : { taskId, turnId: event.turnId, text: '', thought: '', lastLine: '', steps: [], activeTools: [], toolTimings: {}, startedAt: event.at, updatedAt: event.at };

  if (event.type === 'turn_started') {
    return { ...prev, [seatId]: { taskId, turnId: event.turnId, text: '', thought: '', lastLine: '思考中…', steps: [], activeTools: [], toolTimings: {}, steered: false, startedAt: event.at, updatedAt: event.at } };
  }
  if (event.type === 'steer_accepted') {
    return { ...prev, [seatId]: { ...current, taskId, turnId: event.turnId ?? current.turnId, steered: true, updatedAt: event.at } };
  }
  if (event.type === 'text_delta') {
    const text = current.text + event.text;
    const lines = text.trim().split('\n');
    return { ...prev, [seatId]: { ...current, taskId, turnId: event.turnId ?? current.turnId, text, steps: appendProseStep(current.steps, 'text', event.text, event.at), lastLine: lines[lines.length - 1] ?? '', updatedAt: event.at } };
  }
  if (event.type === 'thought_delta') {
    return { ...prev, [seatId]: { ...current, taskId, turnId: event.turnId ?? current.turnId, thought: current.thought + event.text, steps: appendProseStep(current.steps, 'thought', event.text, event.at), updatedAt: event.at } };
  }
  if (event.type === 'tool_call') {
    const prevTiming = current.toolTimings?.[event.toolCallId];
    const startedAt = prevTiming?.startedAt ?? event.at;
    const completedAt = TERMINAL_TOOL_STATUSES.has(event.status) ? prevTiming?.completedAt ?? event.at : prevTiming?.completedAt;
    const nextSteps = current.steps.slice();
    const stepIdx = nextSteps.findIndex((s) => s.kind === 'tool' && s.toolCallId === event.toolCallId);
    const prevStep = stepIdx >= 0 ? (nextSteps[stepIdx] as ToolStep) : null;
    const toolStep: ToolStep = {
      kind: 'tool', toolCallId: event.toolCallId, name: event.name, toolKind: event.kind, title: event.title, status: event.status,
      input: event.input !== undefined ? event.input : prevStep?.input, output: prevStep?.output, error: prevStep?.error,
      startedAt: prevStep?.startedAt ?? startedAt, endedAt: completedAt ?? prevStep?.endedAt,
    };
    if (stepIdx >= 0) nextSteps[stepIdx] = toolStep; else nextSteps.push(toolStep);

    const existingToolIdx = current.activeTools.findIndex((t) => t.toolCallId === event.toolCallId);
    const nextTools = current.activeTools.slice();
    const activeTool = toActiveTool(toolStep, existingToolIdx >= 0 ? current.activeTools[existingToolIdx] : undefined);
    if (existingToolIdx >= 0) nextTools[existingToolIdx] = activeTool; else nextTools.push(activeTool);

    return {
      ...prev,
      [seatId]: {
        ...current, taskId, turnId: event.turnId ?? current.turnId, steps: nextSteps, activeTools: nextTools,
        toolTimings: { ...(current.toolTimings ?? {}), [event.toolCallId]: { startedAt, completedAt } },
        lastLine: `工具：${event.title}`, updatedAt: event.at,
      },
    };
  }
  if (event.type === 'tool_update') {
    const prevStep = current.steps.find((s): s is ToolStep => s.kind === 'tool' && s.toolCallId === event.toolCallId);
    const prevTiming = current.toolTimings?.[event.toolCallId];
    const startedAt = prevStep?.startedAt ?? prevTiming?.startedAt ?? event.at;
    const completedAt = TERMINAL_TOOL_STATUSES.has(event.status) ? prevStep?.endedAt ?? prevTiming?.completedAt ?? event.at : prevStep?.endedAt ?? prevTiming?.completedAt;
    const mergeOut = (curOut?: string) => event.output ?? (event.outputDelta ? `${curOut ?? ''}${event.outputDelta}` : curOut);
    return {
      ...prev,
      [seatId]: {
        ...current, taskId, turnId: event.turnId ?? current.turnId,
        steps: current.steps.map((s) => s.kind === 'tool' && s.toolCallId === event.toolCallId ? { ...s, status: event.status, output: mergeOut(s.output), error: event.error ?? s.error, startedAt: s.startedAt ?? startedAt, endedAt: completedAt } : s),
        activeTools: current.activeTools.map((t) => t.toolCallId === event.toolCallId ? { ...t, status: event.status, output: mergeOut(t.output), error: event.error ?? t.error, startedAt: t.startedAt ?? startedAt, completedAt } : t),
        toolTimings: { ...(current.toolTimings ?? {}), [event.toolCallId]: { startedAt, completedAt } },
        updatedAt: event.at,
      },
    };
  }
  if (event.type === 'turn_end') {
    if (!(seatId in prev)) return prev;
    const next = { ...prev }; delete next[seatId];
    return next;
  }
  return prev;
}

export function applyNormEventToTaskStreams(prev: Record<string, Record<string, LiveSeatStream>>, taskId: TaskId, seatId: SeatId, event: NormEvent): Record<string, Record<string, LiveSeatStream>> {
  const taskStreams = prev[taskId] ?? EMPTY_LIVE_STREAMS;
  const nextTaskStreams = applyNormEvent(taskStreams, taskId, seatId, event);
  if (nextTaskStreams === taskStreams) return prev;
  if (Object.keys(nextTaskStreams).length === 0) {
    if (!(taskId in prev)) return prev;
    const next = { ...prev }; delete next[taskId]; return next;
  }
  return { ...prev, [taskId]: nextTaskStreams };
}

export function applySegmentFlushToTaskStreams(prev: Record<string, Record<string, LiveSeatStream>>, event: BoardEvent): Record<string, Record<string, LiveSeatStream>> {
  const taskStreams = prev[event.taskId];
  if (!taskStreams) return prev;
  const nextTaskStreams = applySegmentFlushToStreams(taskStreams, event);
  return nextTaskStreams === taskStreams ? prev : { ...prev, [event.taskId]: nextTaskStreams };
}
