import { memo, useMemo, type ReactNode } from 'react';
import type { BoardEvent, SeatId } from '@swarmide/shared';
import { cn } from '@/lib/utils';
import { SeatLinkBase } from '../SeatLinkBase';
import { SeatAvatar } from '../../lib/avatars';
import { formatClockTime } from '../../lib/metricsFormat';
import { useSeatLiveStream } from '../../store/SwarmContext';
import type { ToolStep, ToolTiming } from '../../store/timelineTypes';
import { streamToSteps } from './steps';
import { TurnBlock, type LoadTurnSteps, type TurnEndContext } from './TurnBlock';
import { TurnCheckpointActions } from './TurnCheckpointActions';
import { TurnTrigger } from './CompactCollabEvent';
import { readCheckpointMarker, turnItemSeqs, type TurnTimelineItem } from './mainline';

type TimelineInspectHandler = (info: { tool: ToolStep; timing?: ToolTiming; seatHandle?: string }) => void;

export interface TurnRowContext {
  leadSeatId: SeatId;
  projectDir: string | null;
  handleOf: (id: SeatId) => string | undefined;
  onJumpToSeq: (seq: number) => void;
  onInspectTool: TimelineInspectHandler;
  onOpenDiff: () => void;
  loadTurnSteps?: LoadTurnSteps;
}

/** Checkpoint actions for a finished lead turn with a task-level checkpoint. */
export function turnEndContext(
  final: BoardEvent | null,
  ctx: Pick<TurnRowContext, 'leadSeatId' | 'projectDir' | 'onOpenDiff'>,
): TurnEndContext {
  const checkpoint = final ? readCheckpointMarker(final.payload) : null;
  const taskCheckpoint = Boolean(
    final && checkpoint && final.from.kind === 'seat' && final.from.seatId === ctx.leadSeatId && checkpoint.scope === 'task',
  );
  return {
    projectDir: ctx.projectDir,
    onOpenDiff: ctx.onOpenDiff,
    ...(taskCheckpoint && final && checkpoint ? { actions: <TurnCheckpointActions event={final} checkpoint={checkpoint} /> } : {}),
  };
}

/** Message header of the V1 stream: avatar, name and time; the turn's body is indented under it. */
export function TurnHeader({
  handle,
  at,
  running = false,
  trigger,
}: {
  handle: string;
  at: number | null;
  running?: boolean;
  trigger?: ReactNode;
}) {
  return (
    <div data-testid="turn-header" className="flex items-center gap-2 text-ui">
      <SeatAvatar handle={handle} size={18} runtime={running ? 'running' : undefined} />
      <span className="font-medium text-foreground">{handle}</span>
      {running ? (
        <span className="text-xs activity-shimmer">输出中…</span>
      ) : (
        at !== null && <span className="text-xs tabular-nums text-muted-foreground">{formatClockTime(at)}</span>
      )}
      {trigger}
    </div>
  );
}

export interface TimelineTurnRowProps {
  item: TurnTimelineItem;
  ctx: TurnRowContext;
  highlightedSeq: number | null;
  renderRow: (ev: BoardEvent, inFold?: boolean) => ReactNode;
  seatHandle?: string;
  review?: boolean;
  trigger?: BoardEvent;
}

export const TimelineTurnRow = memo(function TimelineTurnRow({
  item,
  ctx,
  highlightedSeq,
  renderRow,
  seatHandle,
  review,
  trigger,
}: TimelineTurnRowProps) {
  const stream = useSeatLiveStream(item.final ? null : item.seatId);
  const matchesTurn =
    stream &&
    (stream.kernelTurnId && item.kernelTurnId
      ? stream.kernelTurnId === item.kernelTurnId
      : stream.turnId !== null && stream.turnId === item.turnId);
  const live =
    stream && matchesTurn
      ? {
          steps: streamToSteps(stream),
          startedAt: stream.startedAt,
          toolTimings: stream.toolTimings,
          steered: Boolean(stream.steered),
          hideSilentMarker: item.seatId === ctx.leadSeatId,
        }
      : null;
  const seqs = useMemo(() => new Set(turnItemSeqs(item)), [item]);
  const forceOpenSeqs = useMemo(
    () => (highlightedSeq !== null && seqs.has(highlightedSeq) ? new Set([highlightedSeq]) : undefined),
    [highlightedSeq, seqs],
  );
  const highlighted =
    highlightedSeq !== null && item.parts.some((p) => (p.kind === 'steps' || p.kind === 'post') && p.ev.seq === highlightedSeq);
  const header = seatHandle ? (
    <TurnHeader
      handle={seatHandle}
      at={item.final ? null : (item.parts[0]?.ev.createdAt ?? null)}
      running={Boolean(live)}
      trigger={
        <>
          {review && <span className="text-xs text-muted-foreground">审查说明</span>}
          {trigger && <TurnTrigger ev={trigger} handleOf={ctx.handleOf} onJump={ctx.onJumpToSeq} />}
        </>
      }
    />
  ) : undefined;
  return (
    <SeatLinkBase seatId={item.seatId}>
      <div data-testid="timeline-turn" className={cn('group/msg relative space-y-1', highlighted && 'seq-highlight rounded-xl')}>
        {!seatHandle && trigger && <TurnTrigger ev={trigger} handleOf={ctx.handleOf} onJump={ctx.onJumpToSeq} />}
        <TurnBlock
          header={header}
          bodyClassName={seatHandle ? 'pl-[26px]' : undefined}
          parts={item.parts}
          loadSteps={ctx.loadTurnSteps}
          final={item.final}
          live={live}
          forceOpenSeqs={forceOpenSeqs}
          renderEvent={(ev) => renderRow(ev)}
          renderFoldEvent={(ev) => renderRow(ev, true)}
          onInspectTool={(tool, timing) => ctx.onInspectTool({ tool, timing, seatHandle })}
          end={turnEndContext(item.final, ctx)}
        />
      </div>
    </SeatLinkBase>
  );
});
