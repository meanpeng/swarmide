import { useMemo } from 'react';
import type { Seat, SeatId, TaskId } from '@swarmide/shared';
import { SeatAvatar, formatRuntimeLabel } from '../../lib/avatars';
import { buildLeadBarModel, buildMemberChecklist } from '../../lib/planModel';
import { useActiveLiveStreams, useSeatPlan, type LiveSeatStream } from '../../store/SwarmContext';
import { streamToSteps } from './steps';
import { describeRunningStep } from './WorkSteps';
import type { WorkStep } from '../../store/timelineTypes';
import { EphemeralTag } from '../EphemeralTag';
import { PlanDrawer } from './PlanDrawer';
import { MemberPlanChecklist } from './MemberPlanChecklist';

const ACTIVE_RUNTIMES = new Set<Seat['runtime']>(['running', 'queued', 'awaiting_approval']);

export const isTeamStatusSeat = (seat: Seat): boolean =>
  seat.role === 'member' && seat.lifecycle !== 'dismissed' && ACTIVE_RUNTIMES.has(seat.runtime);

export interface BottomBarParams {
  allSeats: readonly Seat[];
  focusSeatId: SeatId | null;
  leadSeatId: SeatId;
  /** False hides the bar entirely (e.g. the "全部动态" stream). */
  enabled: boolean;
}

export type BottomBarMode = 'member_plan' | 'lead_plan' | 'status' | null;

/** 底部条显示什么：聚焦成员 → 成员清单；主线/主控 → 主控计划抽屉，无计划时退化为运行中成员状态条。 */
export function useBottomBarMode({ allSeats, focusSeatId, leadSeatId, enabled }: BottomBarParams): BottomBarMode {
  const memberFocus = focusSeatId !== null && focusSeatId !== leadSeatId;
  const plan = useSeatPlan(memberFocus ? focusSeatId : leadSeatId);
  if (!enabled) return null;
  if (memberFocus) return buildMemberChecklist(plan) ? 'member_plan' : null;
  if (plan && plan.steps.length > 0) return 'lead_plan';
  return allSeats.some(isTeamStatusSeat) ? 'status' : null;
}

/** 一句话描述成员此刻在做什么：运行中取正在执行的步骤或最后一行输出，否则取运行态文案。 */
function describeSeatActivity(seat: Seat, streams: Record<string, LiveSeatStream>, taskId: TaskId): string {
  const stream = streams[seat.id];
  const live = stream && stream.taskId === taskId ? stream : null;
  const rt = formatRuntimeLabel(seat.runtime);
  if (seat.runtime !== 'running') return rt.text;
  const steps = live ? streamToSteps(live).filter((s): s is WorkStep => s.kind !== 'text') : [];
  return describeRunningStep(steps) ?? (live?.lastLine?.trim() || rt.text);
}

/**
 * 时间线底部的计划与状态容器。成员的实时输出不进主线信息流，这里写他此刻在做什么，点击打开成员详情。
 */
export function TeamStatusBar({
  taskId,
  allSeats,
  focusSeatId,
  leadSeatId,
  onOpenSeat,
}: {
  taskId: TaskId;
  allSeats: readonly Seat[];
  focusSeatId: SeatId | null;
  leadSeatId: SeatId;
  onOpenSeat: (seatId: SeatId) => void;
}) {
  const streams = useActiveLiveStreams();
  const memberFocus = focusSeatId !== null && focusSeatId !== leadSeatId;
  const plan = useSeatPlan(memberFocus ? focusSeatId : leadSeatId);
  const activeSeats = useMemo(() => allSeats.filter(isTeamStatusSeat), [allSeats]);
  const activityBySeatId = useMemo(
    () => Object.fromEntries(activeSeats.map((s) => [s.id, describeSeatActivity(s, streams, taskId)])),
    [activeSeats, streams, taskId],
  );
  if (memberFocus) {
    const handle = allSeats.find((s) => s.id === focusSeatId)?.handle ?? '';
    return <MemberPlanChecklist key={`${taskId}:${focusSeatId}`} model={buildMemberChecklist(plan)} handle={handle} />;
  }
  const leadModel = buildLeadBarModel({ plan, seats: allSeats, activeMemberSeats: activeSeats, activityBySeatId });
  if (leadModel.hasPlan) return <PlanDrawer key={taskId} model={leadModel} activityBySeatId={activityBySeatId} onOpenSeat={onOpenSeat} />;
  return <TeamStatusBarView taskId={taskId} seats={activeSeats} streams={streams} onOpenSeat={onOpenSeat} />;
}

export function TeamStatusBarView({
  taskId,
  seats,
  streams,
  onOpenSeat,
}: {
  taskId: TaskId;
  seats: readonly Seat[];
  streams: Record<string, LiveSeatStream>;
  onOpenSeat: (seatId: SeatId) => void;
}) {
  if (seats.length === 0) return null;
  return (
    <div data-testid="team-status-bar" className="shrink-0 border-t border-border px-6 py-1.5">
      <div className="mx-auto flex w-full max-w-[780px] items-center gap-1 overflow-x-auto">
        {seats.map((seat) => (
          <button
            key={seat.id}
            type="button"
            data-testid={`team-status-${seat.id}`}
            onClick={() => onOpenSeat(seat.id)}
            title={`查看 @${seat.handle} 的详情`}
            className="flex min-w-0 max-w-[280px] shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <SeatAvatar handle={seat.handle} size={16} runtime={seat.runtime} />
            <span className="shrink-0 font-medium text-foreground-secondary">@{seat.handle}</span>
            {seat.ephemeral && <EphemeralTag />}
            <span className={seat.runtime === 'running' ? 'min-w-0 truncate activity-shimmer' : 'min-w-0 truncate'}>
              {describeSeatActivity(seat, streams, taskId)}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
