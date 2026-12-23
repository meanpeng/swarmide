import { ChevronRight, Users, Activity } from 'lucide-react';
import type { AssignmentId, AssignmentView } from '@swarmide/shared';
import type { RequestActivity } from './requestActivity';
import { ASSIGNMENT_STATE_LABEL, type HandleOf } from './mainline';
import { cn } from '@/lib/utils';

export function RequestProgress({
  activity,
  assignments,
  handleOf,
  open,
  toggle,
}: {
  activity: RequestActivity;
  assignments: ReadonlyMap<AssignmentId, AssignmentView>;
  handleOf: HandleOf;
  open: boolean;
  toggle: () => void;
}) {
  const active = activity.assignments.flatMap((id) => {
    const a = assignments.get(id);
    return a && a.state !== 'accepted' && a.state !== 'cancelled' ? [a] : [];
  });
  const accepted = activity.assignments.filter((id) => assignments.get(id)?.state === 'accepted').length;
  const team = activity.members.length > 0 || activity.assignments.length > 0;
  const Icon = team ? Users : Activity;
  const label = [
    team ? '团队协作' : '执行详情',
    activity.members.length && `${activity.members.length} 位成员`,
    accepted && `${accepted} 项已验收`,
    active.length && `${active.length} 项进行中`,
    activity.checks && `${activity.checks} 次交付检查通过`,
    !team && activity.turns && `${activity.turns} 次调度`,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      type="button"
      data-testid="request-progress"
      aria-expanded={open}
      onClick={toggle}
      className="block w-full cursor-pointer rounded-lg px-2 py-1.5 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="flex items-center gap-2">
        <Icon aria-hidden className="size-3.5 shrink-0" />
        <span>{label}</span>
        <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 transition-transform', open && 'rotate-90')} />
      </span>
      {!open &&
        active.map((a) => (
          <span key={a.id} className="mt-1.5 ml-5 flex items-center gap-2 border-l border-border pl-3">
            <span className="shrink-0">@{handleOf(a.authorSeatId) ?? '成员'}</span>
            <span className="truncate text-foreground-secondary">{a.title}</span>
            <span
              className={cn(
                'ml-auto shrink-0',
                (a.state === 'needs_user' || a.state === 'changes_requested' || a.state === 'arbitrating') &&
                  'text-warning-subtle-foreground',
              )}
            >
              {ASSIGNMENT_STATE_LABEL[a.state]}
            </span>
          </span>
        ))}
    </button>
  );
}
