import { isRunningToolStatus, type TurnWorkCounts } from '@swarmide/shared';
import { ReasoningBlock } from './ReasoningBlock';
import { ToolRow } from './ToolRow';
import { extractEditDiff, extractShellCommand, humanizeToolName, isPlanToolName, isReadLikeTool, resolveToolTiming } from './toolMeta';
import type { ToolStep, ToolTiming, WorkStep } from '../../store/timelineTypes';

type FlatUnit = { kind: 'step'; step: WorkStep; idx: number } | { kind: 'read_batch'; tools: ToolStep[]; idx: number };

function groupWorkStepsFlat(steps: WorkStep[]): FlatUnit[] {
  const out: FlatUnit[] = [];
  for (let i = 0; i < steps.length;) {
    const cur = steps[i]!;
    if (cur.kind === 'tool' && isReadLikeTool(cur)) {
      const batch: ToolStep[] = [cur];
      let j = i + 1;
      while (j < steps.length && steps[j]!.kind === 'tool' && isReadLikeTool(steps[j] as ToolStep)) batch.push(steps[j++] as ToolStep);
      out.push(batch.length >= 2 ? { kind: 'read_batch', tools: batch, idx: i } : { kind: 'step', step: cur, idx: i });
      i = j;
    } else {
      out.push({ kind: 'step', step: cur, idx: i++ });
    }
  }
  return out;
}

/** Plan tool calls are shown by the plan drawer, so the operation stream skips them. */
const withoutPlanTools = (steps: WorkStep[]): WorkStep[] =>
  steps.some((s) => s.kind === 'tool' && isPlanToolName(s.name))
    ? steps.filter((s) => !(s.kind === 'tool' && isPlanToolName(s.name)))
    : steps;

export const formatWorkCounts = (c: TurnWorkCounts): string[] =>
  [
    c.read && `查阅 ${c.read} 项`,
    c.edit && `编辑 ${c.edit} 个文件`,
    c.shell && `运行 ${c.shell} 条命令`,
    c.other && `${c.other} 项操作`,
  ].filter((x): x is string => Boolean(x));

/** 正在进行的那一步，用于运行中的折叠标题。 */
export function describeRunningStep(steps: WorkStep[]): string | null {
  const running = [...withoutPlanTools(steps)].reverse().find((s): s is ToolStep => s.kind === 'tool' && isRunningToolStatus(s.status));
  if (!running) return null;
  const cmd = extractShellCommand(running);
  if (cmd) return `正在运行 $ ${cmd.slice(0, 48)}`;
  const edit = extractEditDiff(running);
  if (edit) return `正在编辑 ${edit.shortName}`;
  return `正在执行：${humanizeToolName(running.name, running.title).label}`;
}

/** 平铺渲染一串工作步骤，连续的读取类工具合成一组。 */
export function WorkStepList({
  steps,
  streaming,
  toolTimings,
  onInspectTool,
}: {
  steps: WorkStep[];
  streaming: boolean;
  toolTimings?: Record<string, ToolTiming>;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void;
}) {
  const shown = withoutPlanTools(steps);
  return (
    <>
      {groupWorkStepsFlat(shown).map((u) =>
        u.kind === 'read_batch' ? (
          <div key={`rb-${u.idx}`} data-testid="read-tool-list" className="space-y-0">
            {u.tools.map((t, i) => (
              <ToolRow
                key={t.toolCallId || `rb-${u.idx}-${i}`}
                tool={t}
                timing={resolveToolTiming(t, toolTimings?.[t.toolCallId])}
                onInspect={onInspectTool}
                compact
              />
            ))}
          </div>
        ) : u.step.kind === 'thought' ? (
          <ReasoningBlock key={`thought-${u.idx}`} text={u.step.text} streaming={streaming && u.idx === shown.length - 1} />
        ) : (
          <ToolRow
            key={u.step.toolCallId || `tool-${u.idx}`}
            tool={u.step}
            timing={resolveToolTiming(u.step, toolTimings?.[u.step.toolCallId])}
            onInspect={onInspectTool}
          />
        ),
      )}
    </>
  );
}
