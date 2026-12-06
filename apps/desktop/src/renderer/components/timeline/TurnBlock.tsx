import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { CornerDownRight, Layers, Loader2 } from 'lucide-react';
import { isRunningToolStatus, type AgentMessagePayload, type BoardEvent, type TurnStep } from '@swarmide/shared';
import { Badge } from '@/components/ui';
import { formatElapsed } from '../../lib/metricsFormat';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityButton, ActivityDetails } from './ActivityRow';
import { SystemNotice } from './SystemNotice';
import { isAutoApprovalSummary, type TurnPart } from './mainline';
import { parsePersistedSteps } from './steps';
import { countWorkSteps, describeRunningStep, formatWorkCounts, WorkStepList } from './WorkSteps';
import { isEventBackedSwarmStep } from './toolMeta';
import type { ToolStep, ToolTiming, WorkStep } from './types';

type Row =
  | { kind: 'step'; step: WorkStep; key: string }
  | { kind: 'event'; ev: BoardEvent; notice: boolean; key: string };

interface Fold { kind: 'fold'; key: string; rows: Row[]; first: number | null; last: number | null }
interface TextSegment { kind: 'text'; key: string; text: string; streaming: boolean }
type Segment = Fold | TextSegment | { kind: 'visible'; ev: BoardEvent };

const stamp = (fold: Fold, t: number | undefined) => {
  if (typeof t !== 'number' || !Number.isFinite(t)) return;
  fold.first = fold.first === null ? t : Math.min(fold.first, t);
  fold.last = fold.last === null ? t : Math.max(fold.last, t);
};

function stepsOf(ev: BoardEvent): TurnStep[] {
  return parsePersistedSteps(ev) ?? (ev.body.trim() ? [{ kind: 'text' as const, text: ev.body }] : []);
}

export interface LiveTurn {
  steps: TurnStep[];
  startedAt?: number;
  toolTimings?: Record<string, ToolTiming>;
  steered?: boolean;
}

/**
 * 把回合拆成显示段：写给用户的文字原样显示；相邻文字之间的工具、思考、协作和提示收成一个折叠；
 * 需要用户看到的事件单独显示。
 */
function buildTurn(parts: TurnPart[], live: LiveTurn | null | undefined): Segment[] {
  const segments: Segment[] = [];
  let fold: Fold | null = null;
  let lastFold: Fold | null = null;
  const openFold = (key: string): Fold => {
    if (!fold) { fold = { kind: 'fold', key, rows: [], first: null, last: null }; segments.push(fold); lastFold = fold; }
    return fold;
  };
  const addText = (text: string, key: string, streaming = false) => {
    if (!text.trim()) return;
    fold = null;
    segments.push({ kind: 'text', key, text, streaming });
  };
  const addSteps = (steps: TurnStep[], keyBase: string, streamingTail: boolean) => {
    steps.forEach((step, i) => {
      if (step.kind === 'text') { addText(step.text, `${keyBase}-t${i}`, streamingTail && i === steps.length - 1); return; }
      // 派活、发帖这类工具已经有对应的看板事件，不重复记一步。
      if (isEventBackedSwarmStep(step)) return;
      const f = openFold(`${keyBase}-f${i}`);
      f.rows.push({ kind: 'step', step, key: `${keyBase}-s${i}` });
      stamp(f, step.startedAt);
      stamp(f, step.endedAt);
    });
  };
  for (const part of parts) {
    if (part.kind === 'visible') { fold = null; segments.push({ kind: 'visible', ev: part.ev }); continue; }
    if (part.kind === 'post') { addText(part.ev.body, `post${part.ev.seq}`); continue; }
    if (part.kind === 'steps') { addSteps(stepsOf(part.ev), `p${part.ev.seq}`, false); continue; }
    const row: Row = { kind: 'event', ev: part.ev, notice: part.kind === 'notice', key: `e${part.ev.seq}` };
    // 自动放行回执汇总的是本回合跑过的命令，放进最近一段过程里，不在回答后面另起一行。
    if (isAutoApprovalSummary(part.ev)) { ((lastFold as Fold | null) ?? openFold(`f${part.ev.seq}`)).rows.push(row); continue; }
    const f = openFold(`f${part.ev.seq}`);
    f.rows.push(row);
    stamp(f, part.ev.createdAt);
  }
  if (live) {
    addSteps(live.steps, 'live', true);
    if (segments.length === 0) openFold('live-empty');
  }
  return segments;
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return now;
}

function RowList({ rows, streaming, toolTimings, onInspectTool, renderEvent }: {
  rows: Row[]; streaming: boolean; toolTimings?: Record<string, ToolTiming>;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void; renderEvent: (ev: BoardEvent) => ReactNode;
}) {
  const out: ReactNode[] = [];
  for (let i = 0; i < rows.length; ) {
    const row = rows[i]!;
    if (row.kind === 'step') {
      const run: WorkStep[] = [];
      while (i < rows.length && rows[i]!.kind === 'step') run.push((rows[i++] as Extract<Row, { kind: 'step' }>).step);
      out.push(<WorkStepList key={row.key} steps={run} streaming={streaming && i === rows.length} toolTimings={toolTimings} onInspectTool={onInspectTool} />);
      continue;
    }
    i++;
    if (row.notice) {
      out.push(<SystemNotice key={row.key} ev={row.ev} />);
    } else {
      out.push(<div key={row.key} className="py-0.5">{renderEvent(row.ev)}</div>);
    }
  }
  return <>{out}</>;
}

const TAIL_ROWS = 3;

function ProcessFold({ fold, running, steered, turnStartedAt, forceOpen, toolTimings, onInspectTool, renderEvent }: {
  fold: Fold; running: boolean; steered?: boolean; turnStartedAt: number | null; forceOpen: boolean;
  toolTimings?: Record<string, ToolTiming>; onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void;
  renderEvent: (ev: BoardEvent) => ReactNode;
}) {
  const [open, setOpen] = useState(forceOpen);
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  const now = useNow(running);

  const work = fold.rows.flatMap((r) => (r.kind === 'step' ? [r.step] : []));
  const collab = fold.rows.filter((r) => r.kind === 'event' && !r.notice && !isAutoApprovalSummary(r.ev)).length;
  const counts = countWorkSteps(work);
  const start = turnStartedAt ?? fold.first;
  const elapsed = start !== null ? (running ? now : fold.last ?? start) - start : null;
  const dur = elapsed !== null && elapsed >= 1000 ? ` ${formatElapsed(elapsed)}` : '';

  let label: string;
  if (running) {
    const current = describeRunningStep(work);
    label = [`处理中${dur}`, current ?? (fold.rows.length === 0 ? '思考中…' : null)].filter(Boolean).join(' · ');
  } else {
    const workParts = formatWorkCounts(counts);
    const onlyThought = workParts.length === 0 && collab === 0 && counts.thought;
    label = [
      `${onlyThought ? '已思考' : '已处理'}${dur}`,
      workParts.join('、'),
      collab > 0 ? `协作 ${collab} 条` : '',
    ].filter(Boolean).join(' · ');
  }
  const meta = running && steered
    ? (
      <Badge data-testid="live-steered-badge" variant="info" className="gap-1 px-2 py-0.5 text-2xs">
        <CornerDownRight className="size-2.5" /><span>已接收插话，调整中</span>
      </Badge>
    )
    : counts.failed > 0 && !running
      ? <span data-testid="turn-process-failed" className="text-2xs text-muted-foreground">{counts.failed} 条未成功</span>
      : null;
  const expandable = fold.rows.length > 0;
  const shown = open ? fold.rows : running ? fold.rows.slice(-TAIL_ROWS) : [];

  return (
    <div data-testid="turn-process" data-running={running || undefined} className="min-w-0">
      <ActivityButton
        data-testid="turn-process-toggle"
        aria-expanded={expandable ? open : undefined}
        onClick={() => expandable && setOpen((v) => !v)}
        icon={running ? <Loader2 className="animate-spin text-muted-foreground" /> : <Layers className="text-muted-foreground" />}
        label={label}
        tone={running ? 'running' : 'default'}
        meta={meta}
        expandable={expandable}
        open={open}
      />
      {shown.length > 0 && (
        <ActivityDetails data-testid={open ? 'turn-process-items' : 'turn-process-tail'} className="space-y-0.5">
          <RowList rows={shown} streaming={running} toolTimings={toolTimings} onInspectTool={onInspectTool} renderEvent={renderEvent} />
        </ActivityDetails>
      )}
    </div>
  );
}

/**
 * 一个回合：写给用户的文字原样显示，文字之间的过程各收成一行折叠，用户需要处理的事件单独显示。
 * 运行中的回合在最后一段过程下露出最近几步。
 */
export function TurnBlock({
  parts, final, live, forceOpenSeqs, renderEvent, renderFoldEvent = renderEvent, onInspectTool, footer, anchors = true, markdownClassName = '',
}: {
  parts: TurnPart[];
  final: BoardEvent | null;
  live?: LiveTurn | null;
  forceOpenSeqs?: ReadonlySet<number>;
  /** 打断过程、单独显示的事件（插话、决策卡、警告）。 */
  renderEvent: (ev: BoardEvent) => ReactNode;
  /** 收在过程折叠里的事件，用紧凑写法。 */
  renderFoldEvent?: (ev: BoardEvent) => ReactNode;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void;
  /** 收尾区域；answer 是回合最后一段文字，用于复制。 */
  footer?: (info: { answer: string | null }) => ReactNode;
  /** 为每条主控分段消息留一个定位锚点；外层已有锚点时关掉。 */
  anchors?: boolean;
  markdownClassName?: string;
}) {
  const segments = buildTurn(parts, live);
  const turnEnd = final ? (final.payload as AgentMessagePayload | null)?.turnEnd : undefined;
  const totalMs = typeof turnEnd?.durationMs === 'number' ? turnEnd.durationMs : null;
  const turnStartedAt = final && totalMs !== null ? final.createdAt - totalMs : live?.startedAt ?? null;
  const lastSegment = segments[segments.length - 1];
  const texts = segments.filter((s): s is TextSegment => s.kind === 'text');
  const answer = texts.length ? texts[texts.length - 1]!.text : null;

  return (
    <div className="relative space-y-2">
      {/* 定位锚点绝对定位，不占回合内的间距。 */}
      {anchors && parts.filter((p) => p.kind === 'steps' || p.kind === 'post').map((p) => <span key={p.ev.seq} id={`board-seq-${p.ev.seq}`} className="absolute left-0 top-0 size-0" aria-hidden="true" />)}
      {segments.map((seg, i) =>
        seg.kind === 'visible' ? (
          <Fragment key={`v${seg.ev.seq}`}>{renderEvent(seg.ev)}</Fragment>
        ) : seg.kind === 'text' ? (
          <div key={seg.key} data-testid="turn-text"><MarkdownContent content={seg.text} streaming={seg.streaming} className={markdownClassName} /></div>
        ) : (
          <ProcessFold
            key={seg.key}
            fold={seg}
            running={Boolean(live) && (seg === lastSegment || seg.rows.some((r) => r.kind === 'step' && r.step.kind === 'tool' && isRunningToolStatus(r.step.status)))}
            steered={Boolean(live?.steered) && seg === lastSegment}
            turnStartedAt={i === 0 ? turnStartedAt : null}
            forceOpen={Boolean(forceOpenSeqs) && seg.rows.some((r) => r.kind === 'event' && forceOpenSeqs!.has(r.ev.seq))}
            toolTimings={live?.toolTimings}
            onInspectTool={onInspectTool}
            renderEvent={renderFoldEvent}
          />
        ),
      )}
      {footer?.({ answer })}
    </div>
  );
}
