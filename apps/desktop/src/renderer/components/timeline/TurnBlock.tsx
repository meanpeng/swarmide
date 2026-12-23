import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { CornerDownRight, Lightbulb, Loader2 } from '@/lib/icons';
import {
  countTurnWork,
  isTurnWorkStep,
  type TurnMessagePayload,
  type BoardEvent,
  type CommandParams,
  type CommandResult,
  type PersistedTurnStep,
  type TurnMessagePart,
  type TurnStep,
  type TurnSummary,
} from '@swarmide/shared';
import { Badge } from '@/components/ui';
import { cn } from '@/lib/utils';
import { formatElapsed } from '../../lib/metricsFormat';
import { useOptionalSwarmSelector } from '../../store/SwarmContext';
import { MarkdownContent } from '../MarkdownContent';
import { useIntervalNow } from '../shared';
import { ActivityButton, ActivityDetails, type ActivityTone } from './ActivityRow';
import { SystemNotice } from './SystemNotice';
import type { TurnPart } from './mainline';
import { describeRunningStep, formatWorkCounts, WorkStepList } from './WorkSteps';
import { isEventBackedSwarmStep, isPlanToolName } from './toolMeta';
import { hasTurnFileDetails, TurnFilesList, TurnFilesStat } from './TurnChangeSummary';
import { readTurnEnd, TURN_STOP_LABEL, TurnEndActions } from './TurnEndRow';
import type { ToolStep, ToolTiming, WorkStep } from '../../store/timelineTypes';

type Row = { kind: 'step'; step: WorkStep; key: string } | { kind: 'event'; ev: BoardEvent; notice: boolean; key: string };

type HistoryPart = Extract<TurnMessagePart, { kind: 'work' }>;
type HistoryRow = { kind: 'history'; ev: BoardEvent; part: HistoryPart; key: string };
type FoldRow = Row | HistoryRow;
export type LoadTurnSteps = (params: CommandParams<'turn/steps'>) => Promise<CommandResult<'turn/steps'>>;

interface Fold {
  rows: FoldRow[];
  first: number | null;
  last: number | null;
}
interface TextSegment {
  kind: 'text';
  key: string;
  text: string;
  streaming: boolean;
}
type FlowItem = TextSegment | { kind: 'visible'; ev: BoardEvent };

const stamp = (fold: Fold, t: number | undefined) => {
  if (typeof t !== 'number' || !Number.isFinite(t)) return;
  fold.first = fold.first === null ? t : Math.min(fold.first, t);
  fold.last = fold.last === null ? t : Math.max(fold.last, t);
};

export interface LiveTurn {
  steps: TurnStep[];
  startedAt?: number;
  toolTimings?: Record<string, ToolTiming>;
  steered?: boolean;
  /** Suppresses lead-only `[SILENT]` marker prefixes while streaming so they never flash. */
  hideSilentMarker?: boolean;
}

/** Actions and context for a finished turn's process row. */
export interface TurnEndContext {
  projectDir: string | null;
  onOpenDiff?: () => void;
  /** Checkpoint actions shown on the right of the turn footer. */
  actions?: ReactNode;
}

const SILENT_MARKER = '[SILENT]';
const SILENT_LINE_RE = /^\s*\[SILENT\]\s*$/;

function sanitizeSilentLiveText(text: string, stillStreaming: boolean): string {
  const lines = text.split(/\r?\n/).filter((line) => !SILENT_LINE_RE.test(line));
  if (stillStreaming && lines.length > 0) {
    const tail = lines[lines.length - 1]!.trim();
    if (tail && SILENT_MARKER.startsWith(tail)) lines.pop();
  }
  return lines.join('\n').trim();
}

/**
 * 把回合拆成两部分（V1 单流三形态）：写给用户的文字和需要用户看到的事件按顺序原样显示；
 * 工具、思考、协作和提示全部收进回合末尾唯一的一行过程行。
 */
function buildTurn(parts: TurnPart[], live: LiveTurn | null | undefined): { flow: FlowItem[]; process: Fold } {
  const flow: FlowItem[] = [];
  const process: Fold = { rows: [], first: null, last: null };
  const addText = (text: string, key: string, streaming = false) => {
    if (text.trim()) flow.push({ kind: 'text', key, text, streaming });
  };
  for (const part of parts) {
    if (part.kind === 'visible') {
      flow.push({ kind: 'visible', ev: part.ev });
      continue;
    }
    if (part.kind === 'post') {
      addText(part.ev.body, `post${part.ev.seq}`);
      continue;
    }
    if (part.kind === 'steps') {
      const { ev } = part;
      const outline = (ev.payload as TurnMessagePayload | null)?.parts;
      outline?.forEach((piece, index) => {
        const key = `p${ev.seq}-${index}`;
        if (piece.kind === 'text') addText(ev.body.slice(piece.from, piece.to), key);
        else {
          process.rows.push({ kind: 'history', ev, part: piece, key });
          stamp(process, piece.startedAt);
          stamp(process, piece.endedAt);
        }
      });
      if (!outline?.some((piece) => piece.kind === 'text')) addText(ev.body, `p${ev.seq}-text`);
      continue;
    }
    process.rows.push({ kind: 'event', ev: part.ev, notice: part.kind === 'notice', key: `e${part.ev.seq}` });
    stamp(process, part.ev.createdAt);
  }
  live?.steps.forEach((step, i) => {
    if (step.kind === 'text') {
      const streaming = i === live.steps.length - 1;
      const text = live.hideSilentMarker ? sanitizeSilentLiveText(step.text, streaming) : step.text;
      if (text) addText(text, `live-t${i}`, streaming);
      return;
    }
    // 派活、发帖这类工具已经有对应的看板事件；计划工具由底部计划抽屉展示。
    if (isEventBackedSwarmStep(step) || (step.kind === 'tool' && isPlanToolName(step.name))) return;
    process.rows.push({ kind: 'step', step, key: `live-s${i}` });
    stamp(process, step.startedAt);
    stamp(process, step.endedAt);
  });
  return { flow, process };
}

function RowList({
  rows,
  streaming,
  toolTimings,
  onInspectTool,
  renderEvent,
}: {
  rows: Row[];
  streaming: boolean;
  toolTimings?: Record<string, ToolTiming>;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void;
  renderEvent: (ev: BoardEvent) => ReactNode;
}) {
  const out: ReactNode[] = [];
  for (let i = 0; i < rows.length;) {
    const row = rows[i]!;
    if (row.kind === 'step') {
      const run: WorkStep[] = [];
      while (i < rows.length && rows[i]!.kind === 'step') run.push((rows[i++] as Extract<Row, { kind: 'step' }>).step);
      out.push(
        <WorkStepList
          key={row.key}
          steps={run}
          streaming={streaming && i === rows.length}
          toolTimings={toolTimings}
          onInspectTool={onInspectTool}
        />,
      );
      continue;
    }
    i++;
    if (row.notice) {
      out.push(<SystemNotice key={row.key} ev={row.ev} />);
    } else {
      out.push(
        <div key={row.key} className="py-0.5">
          {renderEvent(row.ev)}
        </div>,
      );
    }
  }
  return <>{out}</>;
}

const TAIL_ROWS = 3;

/** Identity of the settled work outline. Live ticks rebuild `fold.rows`, but this stays put until a segment's range changes. */
function historyKeyOf(rows: readonly FoldRow[]): string {
  let key = '';
  for (const row of rows) {
    if (row.kind !== 'history') continue;
    key += `${row.key}:${row.part.from}:${row.part.to};`;
  }
  return key;
}

const STOP_TONE: Partial<Record<keyof typeof TURN_STOP_LABEL, ActivityTone>> = {
  error: 'warning',
  quota_exhausted: 'warning',
  refusal: 'warning',
  max_tokens: 'warning',
};

/** 回合唯一的过程行：一行灰字汇总时长、工具、协作、召回与改动，展开后看步骤、协作事件和改动文件。 */
function ProcessRow({
  fold,
  final,
  live,
  turnStartedAt,
  forceOpen,
  onInspectTool,
  renderEvent,
  readSteps,
  end,
  copyText,
  summary: givenSummary,
}: {
  fold: Fold;
  final: BoardEvent | null;
  live: LiveTurn | null | undefined;
  turnStartedAt: number | null;
  forceOpen: boolean;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void;
  renderEvent: (ev: BoardEvent) => ReactNode;
  readSteps: (ev: BoardEvent) => Promise<PersistedTurnStep[]>;
  end?: TurnEndContext;
  copyText: string | null;
  summary?: TurnSummary;
}) {
  const running = Boolean(live);
  const [open, setOpen] = useState(forceOpen);
  useEffect(() => {
    if (forceOpen) setOpen(true);
  }, [forceOpen]);
  const now = useIntervalNow(running);
  const storedSummary = useOptionalSwarmSelector(
    (state) => (final?.kernelTurnId ? state.snapshot?.turnSummaries.find((turn) => turn.kernelTurnId === final.kernelTurnId) : undefined),
    undefined,
  );
  const summary = givenSummary ?? storedSummary;
  const historyKey = historyKeyOf(fold.rows);
  // `fold.rows` is a new array on every live tick. Keying on the outline keeps the same row objects,
  // so an expanded turn does not drop its loaded steps and fall back to the three-row tail between ticks.
  const history = useMemo(
    () => fold.rows.filter((row): row is HistoryRow => row.kind === 'history'),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [historyKey],
  );
  const [details, setDetails] = useState<{
    history: readonly HistoryRow[];
    rows: ReadonlyMap<string, Row[]> | null;
  } | null>(null);
  useEffect(() => {
    if (!open || !history.length) return;
    let current = true;
    void Promise.all(
      history.map(async ({ key, ev, part }) => {
        const steps = await readSteps(ev);
        const rows = steps
          .filter((step) => step.boardSeq === ev.seq)
          .slice(part.from, part.to)
          .filter(isTurnWorkStep);
        return [key, rows.map((step, index): Row => ({ kind: 'step', step, key: `${key}:${step.itemId ?? index}` }))] as const;
      }),
    )
      .then((entries) => {
        if (current) setDetails({ history, rows: new Map(entries) });
      })
      .catch(() => {
        if (current) setDetails({ history, rows: null });
      });
    return () => {
      current = false;
    };
  }, [open, history, readSteps]);

  const work = fold.rows.flatMap((r) => (r.kind === 'step' ? [r.step] : []));
  const collab = fold.rows.filter((r) => r.kind === 'event' && !r.notice).length;
  const counts = countTurnWork(work);
  for (const { part } of history) {
    counts.read += part.counts.read;
    counts.edit += part.counts.edit;
    counts.shell += part.counts.shell;
    counts.other += part.counts.other;
    counts.failed += part.counts.failed;
    counts.thought ||= part.counts.thought;
  }
  const turnEnd = final ? readTurnEnd(final.payload) : null;
  const start = turnStartedAt ?? fold.first;
  const elapsed = summary?.durationMs ?? turnEnd?.durationMs ?? (start !== null ? (running ? now : (fold.last ?? start)) - start : null);
  const dur = elapsed !== null && elapsed >= 1000 ? formatElapsed(elapsed) : null;

  let label: string;
  let tone: ActivityTone = 'default';
  if (running) {
    const current = describeRunningStep(work);
    label = [`处理中${dur ? ` ${dur}` : ''}`, current ?? (fold.rows.length === 0 ? '思考中…' : null)].filter(Boolean).join(' · ');
    tone = 'running';
  } else {
    const stop = turnEnd && turnEnd.stopReason !== 'end_turn' ? turnEnd.stopReason : null;
    const thoughtMs = summary?.thoughtMs ?? 0;
    const recalled = summary?.recalledExperienceIds.length ?? 0;
    label =
      [
        stop ? TURN_STOP_LABEL[stop] : null,
        dur,
        thoughtMs >= 1000 ? `思考 ${formatElapsed(thoughtMs)}` : null,
        ...formatWorkCounts(counts),
        collab > 0 ? `协作 ${collab} 条` : null,
        recalled > 0 ? `召回 ${recalled} 条经验` : null,
      ]
        .filter(Boolean)
        .join(' · ') || '已完成';
    if (stop) tone = STOP_TONE[stop] ?? 'default';
  }
  const files = summary?.files;
  const meta =
    running && live?.steered ? (
      <Badge data-testid="live-steered-badge" variant="info" className="gap-1 px-2 py-0.5 text-xs">
        <CornerDownRight className="size-2.5" />
        <span>已接收插话，调整中</span>
      </Badge>
    ) : (
      <span className="flex items-center gap-2 text-xs text-muted-foreground">
        {counts.failed > 0 && !running && <span data-testid="turn-process-failed">{counts.failed} 条未成功</span>}
        {files && !running && <TurnFilesStat files={files} />}
      </span>
    );
  const expandable = fold.rows.length > 0 || hasTurnFileDetails(files);
  const loaded = details?.history === history ? details.rows : undefined;
  const liveRows = fold.rows.filter((row): row is Row => row.kind !== 'history');
  const shown = open
    ? fold.rows.flatMap((row) => (row.kind === 'history' ? (loaded?.get(row.key) ?? []) : [row]))
    : running
      ? liveRows.slice(-TAIL_ROWS)
      : [];
  const loading = open && history.length > 0 && loaded === undefined;
  const unavailable = open && loaded === null;
  const showFiles = open && files && hasTurnFileDetails(files);

  return (
    <div data-testid="turn-process" data-running={running || undefined} data-stop-reason={turnEnd?.stopReason} className="min-w-0">
      <div className="group/turnend flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1">
          <ActivityButton
            data-testid="turn-process-toggle"
            aria-expanded={expandable ? open : undefined}
            onClick={() => {
              if (expandable) {
                if (unavailable) setDetails(null);
                setOpen((v) => !v);
              }
            }}
            icon={running ? <Loader2 className="animate-spin text-muted-foreground" /> : <Lightbulb className="text-muted-foreground" />}
            label={label}
            tone={tone}
            meta={meta}
            expandable={expandable}
            open={open}
          />
        </div>
        {final && <TurnEndActions finishedAt={final.createdAt} copyText={copyText} actions={end?.actions} />}
      </div>
      {(shown.length > 0 || loading || unavailable || showFiles) && (
        <ActivityDetails data-testid={open ? 'turn-process-items' : 'turn-process-tail'} className="space-y-0.5">
          {loading && <span role="status">正在读取步骤…</span>}
          {unavailable && <span role="status">步骤读取失败，请重新展开。</span>}
          <RowList
            rows={shown}
            streaming={running}
            toolTimings={live?.toolTimings}
            onInspectTool={onInspectTool}
            renderEvent={renderEvent}
          />
          {showFiles && (
            <div className="pt-1">
              <TurnFilesList files={files} projectDir={end?.projectDir ?? null} onOpenDiff={end?.onOpenDiff} />
            </div>
          )}
        </ActivityDetails>
      )}
    </div>
  );
}

/**
 * 一个回合：文字和需要用户看到的事件按顺序显示，过程收成末尾一行；运行中的回合在过程行下露出最近几步。
 */
export function TurnBlock({
  parts,
  final,
  live,
  loadSteps,
  forceOpenSeqs,
  renderEvent,
  renderFoldEvent = renderEvent,
  onInspectTool,
  end,
  summary,
  anchors = true,
  markdownClassName = '',
  header,
  bodyClassName,
}: {
  parts: TurnPart[];
  final: BoardEvent | null;
  live?: LiveTurn | null;
  loadSteps?: LoadTurnSteps;
  forceOpenSeqs?: ReadonlySet<number>;
  /** 打断过程、单独显示的事件（插话、决定卡、警告）。 */
  renderEvent: (ev: BoardEvent) => ReactNode;
  /** 收在过程行里的事件，用紧凑写法。 */
  renderFoldEvent?: (ev: BoardEvent) => ReactNode;
  onInspectTool?: (tool: ToolStep, timing?: ToolTiming) => void;
  end?: TurnEndContext;
  /** 回合摘要；不传时按最终消息的 kernelTurnId 从快照读取。 */
  summary?: TurnSummary;
  /** 为每条主控分段消息留一个定位锚点；外层已有锚点时关掉。 */
  anchors?: boolean;
  markdownClassName?: string;
  /** 回合发送者头（头像与名称）；置于前置用户插话之后，紧贴回合正文。 */
  header?: ReactNode;
  /** 回合正文的额外容器样式（如头下缩进）。 */
  bodyClassName?: string;
}) {
  const { flow, process } = useMemo(() => buildTurn(parts, live), [parts, live]);
  const latestSeqByTurn = useMemo(() => {
    const seqs = new Map<string, number>();
    for (const { ev } of parts)
      if (ev.kernelTurnId) {
        seqs.set(ev.kernelTurnId, Math.max(seqs.get(ev.kernelTurnId) ?? 0, ev.seq));
      }
    return seqs;
  }, [parts]);
  const requests = useRef(new Map<string, { through: number; result: Promise<PersistedTurnStep[]> }>());
  const readSteps = useCallback(
    (event: BoardEvent): Promise<PersistedTurnStep[]> => {
      if (!loadSteps || !event.kernelTurnId) return Promise.reject(new Error('Turn details unavailable'));
      const key = `${event.taskId}:${event.kernelTurnId}`;
      const current = requests.current.get(key);
      if (current && current.through >= event.seq) return current.result;
      const result = loadSteps({ taskId: event.taskId, kernelTurnId: event.kernelTurnId })
        .then((res) => res.steps)
        .catch((error) => {
          if (requests.current.get(key)?.result === result) requests.current.delete(key);
          throw error;
        });
      requests.current.set(key, { through: latestSeqByTurn.get(event.kernelTurnId) ?? event.seq, result });
      return result;
    },
    [latestSeqByTurn, loadSteps],
  );
  const turnEnd = final ? readTurnEnd(final.payload) : null;
  const totalMs = typeof turnEnd?.durationMs === 'number' ? turnEnd.durationMs : null;
  const turnStartedAt = final && totalMs !== null ? final.createdAt - totalMs : (live?.startedAt ?? null);
  const texts = flow.filter((item): item is TextSegment => item.kind === 'text');
  const copyText = texts.length ? texts.map((t) => t.text).join('\n\n') : null;
  const forceOpen = Boolean(forceOpenSeqs) && process.rows.some((r) => r.kind !== 'step' && forceOpenSeqs!.has(r.ev.seq));
  const showProcess = Boolean(live) || Boolean(final) || process.rows.length > 0;
  let leadingEnd = 0;
  while (leadingEnd < flow.length) {
    const item = flow[leadingEnd]!;
    if (item.kind === 'visible' && item.ev.kind === 'user_message') leadingEnd++;
    else break;
  }
  const leadingUser = leadingEnd > 0 ? flow.slice(0, leadingEnd) : [];
  const bodyFlow = leadingEnd > 0 ? flow.slice(leadingEnd) : flow;
  const renderFlow = (items: FlowItem[]) =>
    items.map((item) =>
      item.kind === 'visible' ? (
        <Fragment key={`v${item.ev.seq}`}>{renderEvent(item.ev)}</Fragment>
      ) : (
        <div key={item.key} data-reply data-testid="turn-text">
          <MarkdownContent content={item.text} streaming={item.streaming} className={markdownClassName} />
        </div>
      ),
    );

  return (
    <div className="relative space-y-2">
      {/* 定位锚点绝对定位，不占回合内的间距。 */}
      {anchors &&
        parts
          .filter((p) => p.kind === 'steps' || p.kind === 'post')
          .map((p) => <span key={p.ev.seq} id={`board-seq-${p.ev.seq}`} className="absolute left-0 top-0 size-0" aria-hidden="true" />)}
      {leadingUser.length > 0 && <div className="space-y-2">{renderFlow(leadingUser)}</div>}
      <div className={cn(header && 'space-y-1')}>
        {header}
        <div className={cn('space-y-2', bodyClassName)}>
          {renderFlow(bodyFlow)}
          {showProcess && (
            <ProcessRow
              fold={process}
              final={final}
              live={live}
              turnStartedAt={turnStartedAt}
              forceOpen={forceOpen}
              onInspectTool={onInspectTool}
              renderEvent={renderFoldEvent}
              readSteps={readSteps}
              end={end}
              copyText={copyText}
              summary={summary}
            />
          )}
        </div>
      </div>
    </div>
  );
}
