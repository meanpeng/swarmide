import type { AgentMessagePayload, BoardEvent, TurnStep } from '@swarmide/shared';
import type { LiveSeatStream } from '../../store/SwarmContext';
import { MarkdownContent } from '../MarkdownContent';
import { WorkLogGroup } from './WorkLogGroup';
import type { ToolStep, ToolTiming, WorkStep } from './types';

export type StepChunk =
  | { kind: 'text'; text: string; key: string; isLast: boolean }
  | { kind: 'work'; steps: WorkStep[]; key: string; isLast: boolean };

export function chunkTurnSteps(steps: TurnStep[]): StepChunk[] {
  const chunks: StepChunk[] = [];
  for (let i = 0; i < steps.length; ) {
    const cur = steps[i]!;
    if (cur.kind === 'text') {
      chunks.push({ kind: 'text', text: cur.text, key: `text-${i}`, isLast: i === steps.length - 1 });
      i++;
    } else {
      const work: WorkStep[] = [];
      const start = i;
      while (i < steps.length && steps[i]!.kind !== 'text') work.push(steps[i++] as WorkStep);
      chunks.push({ kind: 'work', steps: work, key: `work-${start}`, isLast: i === steps.length });
    }
  }
  return chunks;
}

export function parsePersistedSteps(ev: BoardEvent): TurnStep[] | null {
  const p = ev.payload as AgentMessagePayload | null | undefined;
  return p && typeof p === 'object' && Array.isArray(p.steps) && p.steps.length > 0 ? p.steps : null;
}

export function parseLegacyToolCalls(ev: BoardEvent): ToolStep[] {
  const p = ev.payload as AgentMessagePayload | null | undefined;
  return p && typeof p === 'object' && Array.isArray(p.toolCalls) ? p.toolCalls : [];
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

export function StepsRenderer({
  steps, streaming = false, toolTimings, onInspectTool, markdownClassName = '',
}: {
  steps: TurnStep[]; streaming?: boolean; toolTimings?: Record<string, ToolTiming>;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void; markdownClassName?: string;
}) {
  return (
    <div className="space-y-2">
      {chunkTurnSteps(steps).map((c) =>
        c.kind === 'work' ? (
          <WorkLogGroup key={c.key} steps={c.steps} streaming={streaming && c.isLast} toolTimings={toolTimings} onInspectTool={onInspectTool} />
        ) : (
          <div key={c.key}><MarkdownContent content={c.text} streaming={streaming && c.isLast} className={markdownClassName} /></div>
        ),
      )}
    </div>
  );
}
