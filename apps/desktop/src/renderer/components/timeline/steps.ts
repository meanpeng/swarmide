import type { TurnStep } from '@swarmide/shared';
import type { LiveSeatStream } from '../../store/SwarmContext';

export function streamToSteps(stream: LiveSeatStream): TurnStep[] {
  if (stream.steps.length > 0) return stream.steps;
  return [
    ...(stream.thought ? [{ kind: 'thought' as const, text: stream.thought }] : []),
    ...(stream.text ? [{ kind: 'text' as const, text: stream.text }] : []),
    ...stream.activeTools.map((t) => ({
      kind: 'tool' as const,
      toolCallId: t.toolCallId,
      name: t.name,
      toolKind: t.kind,
      title: t.title,
      status: t.status,
      input: t.input,
      output: t.output,
      error: t.error,
      startedAt: t.startedAt,
      endedAt: t.completedAt,
    })),
  ];
}
