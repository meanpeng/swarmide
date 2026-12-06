import type { Seat, SeatId, TaskId } from '@swarmide/shared';
import { SeatAvatar, formatRuntimeLabel } from '../../lib/avatars';
import { useActiveLiveStreams, type LiveSeatStream } from '../../store/SwarmContext';
import { streamToSteps } from './steps';
import { describeRunningStep } from './WorkSteps';
import type { WorkStep } from './types';

const ACTIVE_RUNTIMES = new Set<Seat['runtime']>(['running', 'queued', 'awaiting_approval']);

export const isTeamStatusSeat = (seat: Seat): boolean =>
  seat.role === 'member' && seat.lifecycle !== 'dismissed' && ACTIVE_RUNTIMES.has(seat.runtime);

/**
 * 主线模式下成员在干活时的底部状态条：每人一项，写他此刻在做什么，点击打开成员详情。
 * 成员的实时输出不进主线信息流。
 */
export function TeamStatusBar(props: { taskId: TaskId; seats: Seat[]; onOpenSeat: (seatId: SeatId) => void }) {
  const streams = useActiveLiveStreams();
  return props.seats.length > 0 ? <TeamStatusBarView {...props} streams={streams} /> : null;
}

export function TeamStatusBarView({ taskId, seats, streams, onOpenSeat }: {
  taskId: TaskId; seats: Seat[]; streams: Record<string, LiveSeatStream>; onOpenSeat: (seatId: SeatId) => void;
}) {
  if (seats.length === 0) return null;
  return (
    <div data-testid="team-status-bar" className="shrink-0 border-t border-border px-6 py-1.5">
      <div className="mx-auto flex w-full max-w-[780px] items-center gap-1 overflow-x-auto">
        {seats.map((seat) => {
          const stream = streams[seat.id];
          const live = stream && stream.taskId === taskId ? stream : null;
          const steps = live ? streamToSteps(live).filter((s): s is WorkStep => s.kind !== 'text') : [];
          const rt = formatRuntimeLabel(seat.runtime);
          const activity = seat.runtime === 'running'
            ? describeRunningStep(steps) ?? (live?.lastLine?.trim() || rt.text)
            : rt.text;
          return (
            <button
              key={seat.id}
              type="button"
              data-testid={`team-status-${seat.id}`}
              onClick={() => onOpenSeat(seat.id)}
              title={`查看 @${seat.handle} 的详情`}
              className="flex min-w-0 max-w-[280px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <SeatAvatar handle={seat.handle} size={16} runtime={seat.runtime} />
              <span className="shrink-0 font-medium text-foreground/85">@{seat.handle}</span>
              <span className={seat.runtime === 'running' ? 'min-w-0 truncate activity-shimmer' : 'min-w-0 truncate'}>{activity}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
