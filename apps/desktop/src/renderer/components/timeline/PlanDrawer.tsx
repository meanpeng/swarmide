import { useEffect, useRef, useState, type RefObject } from 'react';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import type { PlanStatus, Seat, SeatId } from '@swarmide/shared';
import { cn } from '@/lib/utils';
import { SeatAvatar } from '../../lib/avatars';
import type { LeadBarMember, LeadBarModel, LeadBarStage } from '../../lib/planModel';
import { EphemeralTag } from '../EphemeralTag';

/**
 * 主控视角的紧凑时间轴计划抽屉（方案一）：收起态只显当前阶段与该阶段成员，展开态向上列出全部阶段。
 * 点击成员胶囊打开成员详情。
 */
export function PlanDrawer({
  model,
  activityBySeatId,
  onOpenSeat,
}: {
  model: LeadBarModel;
  activityBySeatId?: Readonly<Record<string, string>>;
  onOpenSeat: (seatId: SeatId) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const focusRef = useTogglePairFocus(expanded);
  if (!model.hasPlan || !model.collapsed) return null;
  const toggle = () => {
    focusRef.pending.current = true;
    setExpanded((v) => !v);
  };
  const offPlan = model.offPlanActive.map((seat) => offPlanMember(seat, activityBySeatId?.[seat.id]));
  return (
    <div data-testid="plan-drawer" data-expanded={expanded || undefined} className="shrink-0 border-t border-border px-6">
      <div className="mx-auto w-full max-w-[780px]">
        {expanded ? (
          <div data-testid="plan-drawer-panel" className="py-1.5">
            <div className="flex h-7 items-center gap-2 text-xs">
              <span className="font-medium text-foreground">任务计划</span>
              <span className="text-muted-foreground">
                · {model.doneCount}/{model.totalCount} 阶段
              </span>
              <ToggleButton expanded onToggle={toggle} buttonRef={focusRef.target} className="ml-auto" />
            </div>
            <div className="max-h-[260px] overflow-y-auto">
              <ol className="relative py-1">
                <span aria-hidden="true" className="absolute bottom-4 left-[7px] top-4 w-px bg-border" />
                {model.stages.map((stage) => (
                  <StageRow key={stage.key} stage={stage} onOpenSeat={onOpenSeat} />
                ))}
              </ol>
              {offPlan.length > 0 && (
                <div data-testid="plan-off-plan" className="flex flex-wrap items-center gap-1 border-t border-border pt-1.5 pl-6">
                  <span className="text-2xs text-muted-foreground">计划外</span>
                  {offPlan.map((m) => (
                    <MemberPill key={m.seatId} member={m} onOpenSeat={onOpenSeat} />
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : (
          <CollapsedRow model={model} offPlan={offPlan} onToggle={toggle} onOpenSeat={onOpenSeat} toggleRef={focusRef.target} />
        )}
      </div>
    </div>
  );
}

/** 展开/收起会替换切换按钮；用户切换后把焦点交给新出现的那个按钮，键盘用户不丢焦点。 */
export function useTogglePairFocus(expanded: boolean) {
  const target = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  useEffect(() => {
    if (!pending.current) return;
    pending.current = false;
    target.current?.focus();
  }, [expanded]);
  return { target, pending };
}

function CollapsedRow({
  model,
  offPlan,
  onToggle,
  onOpenSeat,
  toggleRef,
}: {
  model: LeadBarModel;
  offPlan: LeadBarMember[];
  onToggle: () => void;
  onOpenSeat: (seatId: SeatId) => void;
  toggleRef: RefObject<HTMLButtonElement | null>;
}) {
  const stage = model.collapsed!;
  const allDone = model.totalCount > 0 && model.doneCount === model.totalCount;
  return (
    <div data-testid="plan-drawer-collapsed" className="group flex h-9 min-w-0 items-center gap-2 text-xs" onClick={onToggle}>
      <button
        ref={toggleRef}
        type="button"
        data-testid="plan-drawer-toggle"
        aria-expanded={false}
        title={`展开任务计划：${stage.title}`}
        className="flex min-w-0 max-w-[45%] shrink-0 cursor-pointer items-center gap-1.5 rounded-md py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <ProgressBadge done={model.doneCount} total={model.totalCount} allDone={allDone} />
        <span data-testid="plan-drawer-title" className="min-w-0 truncate font-medium text-foreground">
          {stage.shortTitle}
        </span>
      </button>
      <div
        data-testid="plan-drawer-members"
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto scroll-smooth [scrollbar-width:none]"
      >
        {stage.members.map((m, i) => (
          <MemberPill key={m.seatId ?? `l-${i}`} member={m} onOpenSeat={onOpenSeat} />
        ))}
        {offPlan.length > 0 && stage.members.length > 0 && <span aria-hidden="true" className="mx-0.5 h-3 w-px shrink-0 bg-border" />}
        {offPlan.map((m) => (
          <MemberPill key={m.seatId} member={m} onOpenSeat={onOpenSeat} testId={`plan-off-plan-${m.seatId}`} />
        ))}
      </div>
      <span
        aria-hidden="true"
        data-testid="plan-drawer-expand"
        className="ml-auto flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors group-hover:bg-accent group-hover:text-foreground"
      >
        <ChevronUp className="size-3.5" />
      </span>
    </div>
  );
}

function ProgressBadge({ done, total, allDone }: { done: number; total: number; allDone: boolean }) {
  return (
    <span
      data-testid="plan-progress"
      className={cn('flex shrink-0 items-center gap-1 tabular-nums', allDone ? 'text-success-subtle-foreground' : 'text-muted-foreground')}
    >
      {allDone ? (
        <Check className="size-3" aria-hidden="true" />
      ) : (
        <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-info" />
      )}
      {done}/{total}
    </span>
  );
}

function ToggleButton({
  expanded,
  onToggle,
  buttonRef,
  className,
}: {
  expanded: boolean;
  onToggle: () => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
  className?: string;
}) {
  const Icon = expanded ? ChevronDown : ChevronUp;
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-expanded={expanded}
      aria-label={expanded ? '收起任务计划' : '展开任务计划'}
      data-testid="plan-drawer-collapse"
      onClick={onToggle}
      className={cn(
        'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60',
        className,
      )}
    >
      <Icon className="size-3.5" />
    </button>
  );
}

function StageRow({ stage, onOpenSeat }: { stage: LeadBarStage; onOpenSeat: (seatId: SeatId) => void }) {
  const active = stage.status === 'in_progress';
  return (
    <li data-testid={`plan-stage-${stage.index}`} data-status={stage.status} className="relative flex min-w-0 gap-2 py-1 pr-1.5">
      <StatusNode status={stage.status} />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div
          className={cn(
            'min-w-0 truncate text-xs leading-4',
            active ? 'font-semibold text-foreground' : stage.status === 'completed' ? 'text-muted-foreground' : 'text-muted-foreground',
          )}
          title={stage.title}
        >
          <span className="tabular-nums">{stage.index + 1}.</span> {stage.title}
        </div>
        {stage.members.length > 0 && (
          <div className="flex flex-wrap items-center gap-1">
            {stage.members.map((m, i) => (
              <MemberPill key={m.seatId ?? `l-${i}`} member={m} onOpenSeat={onOpenSeat} />
            ))}
          </div>
        )}
      </div>
    </li>
  );
}

export function StatusNode({ status, className }: { status: PlanStatus; className?: string }) {
  const base = 'relative z-[1] mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full';
  if (status === 'completed') {
    return (
      <span data-node="completed" className={cn(base, 'bg-success text-success-foreground', className)}>
        <Check className="size-2.5" strokeWidth={3} />
      </span>
    );
  }
  if (status === 'in_progress') {
    return (
      <span data-node="in_progress" className={cn(base, 'bg-info-subtle', className)}>
        <span className="size-1.5 animate-pulse rounded-full bg-info" />
      </span>
    );
  }
  return <span data-node="pending" className={cn(base, 'border border-faint-foreground bg-background', className)} />;
}

const offPlanMember = (seat: Seat, activity: string | undefined): LeadBarMember => ({
  seatId: seat.id,
  label: seat.handle,
  state: 'running',
  runtime: seat.runtime,
  ephemeral: Boolean(seat.ephemeral),
  dismissed: false,
  ...(activity ? { activity } : {}),
});

function MemberPill({ member, onOpenSeat, testId }: { member: LeadBarMember; onOpenSeat: (seatId: SeatId) => void; testId?: string }) {
  const visual = member.dismissed ? 'dismissed' : member.state;
  const className = cn(
    'flex min-w-0 max-w-[260px] shrink-0 items-center gap-1 rounded-md border px-1.5 py-0.5 text-xs outline-none transition-colors',
    visual === 'running' && 'border-transparent text-foreground',
    visual === 'done' && 'border-transparent text-muted-foreground opacity-80',
    visual === 'pending' && 'border-dashed border-border text-muted-foreground',
    visual === 'dismissed' && 'border-transparent text-faint-foreground opacity-60',
    member.seatId && 'cursor-pointer hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60',
  );
  const content = (
    <>
      {visual === 'running' ? (
        <SeatAvatar handle={member.label} size={14} runtime={member.runtime ?? 'running'} />
      ) : visual === 'done' ? (
        <Check aria-hidden="true" className="size-3 shrink-0 text-success" />
      ) : (
        <span aria-hidden="true" className="size-2 shrink-0 rounded-full border border-faint-foreground" />
      )}
      <span className={cn('shrink-0', visual === 'running' && 'font-medium')}>@{member.label}</span>
      {member.ephemeral && <EphemeralTag />}
      {visual === 'dismissed' && <span className="shrink-0 text-2xs">已离开</span>}
      {visual === 'running' && member.activity && (
        <span className="min-w-0 truncate text-muted-foreground activity-shimmer">{member.activity}</span>
      )}
    </>
  );
  const common = { 'data-testid': testId ?? `plan-member-${member.seatId ?? member.label}`, 'data-state': visual, className };
  if (!member.seatId) return <span {...common}>{content}</span>;
  const seatId = member.seatId;
  return (
    <button
      type="button"
      {...common}
      title={`查看 @${member.label} 的详情`}
      onClick={(e) => {
        e.stopPropagation();
        onOpenSeat(seatId);
      }}
    >
      {content}
    </button>
  );
}
