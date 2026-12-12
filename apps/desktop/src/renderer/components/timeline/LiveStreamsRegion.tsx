import { memo } from 'react';
import { CornerDownRight } from 'lucide-react';
import type { Seat, SeatId, TaskId } from '@swarmide/shared';
import { Badge } from '@/components/ui';
import { useActiveLiveStreams } from '../../store/SwarmContext';
import type { ToolStep, ToolTiming } from '../../store/timelineTypes';
import { streamToSteps } from './steps';
import { TurnBlock } from './TurnBlock';
import { TurnHeader } from './TimelineTurnRow';

export type SourceFilter = 'all' | 'system' | SeatId;

export interface LiveStreamsRegionProps {
  taskId: TaskId;
  leadSeatId: SeatId;
  focusSeatId: SeatId | null;
  timelineActivityMode: 'main' | 'all';
  seatById: Map<SeatId, Seat>;
  claimedTurnIds: ReadonlySet<string | null>;
  sourceFilter: SourceFilter;
  onInspectTool: (payload: { tool: ToolStep; timing?: ToolTiming; seatHandle?: string } | null) => void;
}

export const LiveStreamsRegion = memo(function LiveStreamsRegion({
  taskId,
  leadSeatId,
  focusSeatId,
  timelineActivityMode,
  seatById,
  claimedTurnIds,
  sourceFilter,
  onInspectTool,
}: LiveStreamsRegionProps) {
  const liveStreams = useActiveLiveStreams();
  const entries = Object.entries(liveStreams).filter(
    ([seatId, stream]) =>
      stream.taskId === taskId &&
      !claimedTurnIds.has(stream.kernelTurnId ?? stream.turnId ?? null) &&
      (focusSeatId
        ? seatId === focusSeatId
        : timelineActivityMode === 'main'
          ? seatId === leadSeatId
          : sourceFilter === 'all' || seatId === sourceFilter),
  );
  if (!entries.length) return null;
  return (
    <>
      {entries.map(([seatId, stream]) => {
        const seat = seatById.get(seatId as SeatId);
        return (
          <div key={seatId} data-testid={`live-stream-${seatId}`} className="space-y-2">
            <div className="flex items-center gap-2">
              {seat && <TurnHeader handle={seat.handle} at={null} running />}
              {stream.steered && (
                <Badge data-testid="live-steered-badge" variant="info" className="gap-1 px-2 py-0.5 text-2xs">
                  <CornerDownRight className="size-2.5" />
                  <span>已接收插话，调整中</span>
                </Badge>
              )}
            </div>
            <div className="pl-[26px]">
              <TurnBlock
                parts={[]}
                final={null}
                live={{
                  steps: streamToSteps(stream),
                  startedAt: stream.startedAt,
                  toolTimings: stream.toolTimings,
                  hideSilentMarker: seatId === leadSeatId,
                }}
                renderEvent={() => null}
                onInspectTool={(tool, timing) => onInspectTool({ tool, timing, seatHandle: seat?.handle })}
              />
            </div>
          </div>
        );
      })}
    </>
  );
});
