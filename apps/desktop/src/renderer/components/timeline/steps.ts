import type { AgentMessagePayload, BoardEvent, TurnStep } from '@swarmide/shared';
import type { LiveSeatStream } from '../../store/SwarmContext';

/** 分段或收尾消息里记录的回合步骤。 */
export function parsePersistedSteps(ev: BoardEvent): TurnStep[] | null {
  const p = ev.payload as AgentMessagePayload | null | undefined;
  return p && Array.isArray(p.steps) && p.steps.length > 0 ? p.steps : null;
}

export function streamToSteps(stream: LiveSeatStream): TurnStep[] {
  if (stream.steps.length > 0) return stream.steps;
  return [
    ...(stream.thought ? [{ kind: 'thought' as const, text: stream.thought }] : []),
    ...(stream.text ? [{ kind: 'text' as const, text: stream.text }] : []),
    ...stream.activeTools.map((t) => ({
      kind: 'tool' as const, toolCallId: t.toolCallId, name: t.name, toolKind: t.kind, title: t.title,
      status: t.status, input: t.input, output: t.output, error: t.error, startedAt: t.startedAt, endedAt: t.completedAt,
    })),
  ];
}
