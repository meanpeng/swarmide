import { useState } from 'react';
import { Layers, Loader2, XCircle } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { ActivityButton, ActivityDetails } from './ActivityRow';
import { ReasoningBlock } from './ReasoningBlock';
import { ToolRow } from './ToolRow';
import { classifyTool, extractEditDiff, extractShellCommand, humanizeToolName, isEventBackedSwarmStep, isReadLikeTool, resolveToolTiming } from './toolMeta';
import type { ToolStep, ToolTiming, WorkStep } from './types';

type FlatUnit = { kind: 'step'; step: WorkStep; idx: number } | { kind: 'read_batch'; tools: ToolStep[]; idx: number };

function groupWorkStepsFlat(steps: WorkStep[]): FlatUnit[] {
  const out: FlatUnit[] = [];
  for (let i = 0; i < steps.length; ) {
    const cur = steps[i]!;
    if (cur.kind === 'tool' && isReadLikeTool(cur)) {
      const batch: ToolStep[] = [cur];
      let j = i + 1;
      while (j < steps.length && steps[j]!.kind === 'tool' && isReadLikeTool(steps[j] as ToolStep)) batch.push(steps[j++] as ToolStep);
      out.push(batch.length >= 2 ? { kind: 'read_batch', tools: batch, idx: i } : { kind: 'step', step: cur, idx: i });
      i = j;
    } else { out.push({ kind: 'step', step: cur, idx: i++ }); }
  }
  return out;
}

export function summarizeWorkLog(steps: WorkStep[], streaming: boolean): string {
  const running = [...steps].reverse().find((s): s is ToolStep => s.kind === 'tool' && (s.status === 'in_progress' || s.status === 'pending' || s.status === 'awaiting_approval'));
  if (streaming && running) {
    const cmd = extractShellCommand(running);
    if (cmd) return `正在运行 $ ${cmd.slice(0, 48)}`;
    const edit = extractEditDiff(running);
    if (edit) return `正在编辑 ${edit.shortName}`;
    return `正在执行：${humanizeToolName(running.name, running.title).label}`;
  }
  let read = 0, edit = 0, shell = 0, other = 0, hasThought = false;
  for (const s of steps) {
    if (s.kind === 'thought') hasThought = true;
    else {
      const c = classifyTool(s);
      if (c === 'read' || c === 'search') read++; else if (c === 'edit') edit++; else if (c === 'shell') shell++; else other++;
    }
  }
  const parts = [read && `查阅 ${read} 项`, edit && `编辑 ${edit} 个文件`, shell && `运行 ${shell} 条命令`, other && `${other} 项操作`].filter(Boolean);
  if (parts.length === 0 && hasThought) return streaming ? '思考中…' : '已思考';
  return `${streaming ? '执行中' : '执行过程'} · ${parts.join('、')}`;
}

export function WorkLogGroup({ steps: rawSteps, streaming, toolTimings, onInspectTool }: {
  steps: WorkStep[]; streaming: boolean; toolTimings?: Record<string, ToolTiming>;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void;
}) {
  const [open, setOpen] = useState(false);
  const steps = rawSteps.filter((s) => !isEventBackedSwarmStep(s));
  if (steps.length === 0) return null;
  if (steps.length === 1) {
    const only = steps[0]!;
    return only.kind === 'thought'
      ? <ReasoningBlock text={only.text} streaming={streaming} />
      : <ToolRow tool={only} timing={resolveToolTiming(only, toolTimings?.[only.toolCallId])} onInspect={onInspectTool} />;
  }

  const units = groupWorkStepsFlat(steps);
  const anyRunning = streaming || steps.some((s) => s.kind === 'tool' && (s.status === 'in_progress' || s.status === 'pending' || s.status === 'awaiting_approval'));
  const anyFailed = steps.some((s) => s.kind === 'tool' && (s.status === 'failed' || s.status === 'denied'));

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="work-log-fold">
      <CollapsibleTrigger asChild>
        <ActivityButton
          data-testid="work-log-toggle"
          icon={anyRunning ? <Loader2 className="animate-spin text-muted-foreground" /> : anyFailed ? <XCircle className="text-destructive" /> : <Layers className="text-muted-foreground" />}
          label={summarizeWorkLog(steps, streaming)}
          tone={anyRunning ? 'running' : 'default'}
          expandable open={open}
        />
      </CollapsibleTrigger>
      <CollapsibleContent data-testid="work-log-items" asChild>
        <ActivityDetails className="space-y-0.5">
          {units.map((u) =>
            u.kind === 'read_batch' ? (
              <div key={`rb-${u.idx}`} data-testid="read-tool-list" className="space-y-0">
                {u.tools.map((t, i) => <ToolRow key={t.toolCallId || `rb-${u.idx}-${i}`} tool={t} timing={resolveToolTiming(t, toolTimings?.[t.toolCallId])} onInspect={onInspectTool} compact />)}
              </div>
            ) : u.step.kind === 'thought' ? (
              <ReasoningBlock key={`thought-${u.idx}`} text={u.step.text} streaming={streaming && u.idx === steps.length - 1} />
            ) : (
              <ToolRow key={u.step.toolCallId || `tool-${u.idx}`} tool={u.step} timing={resolveToolTiming(u.step, toolTimings?.[u.step.toolCallId])} onInspect={onInspectTool} />
            ),
          )}
        </ActivityDetails>
      </CollapsibleContent>
    </Collapsible>
  );
}
