import type { AssignmentState } from '@swarmide/shared';
import { cn } from '@/lib/utils';

const STAGES = ['实现', '检查', '审查', '验收'] as const;
type OpenState = Exclude<AssignmentState, 'accepted' | 'cancelled'>;
const STAGE_OF: Record<OpenState, number> = {
  working: 0,
  changes_requested: 0,
  verifying: 1,
  in_review: 2,
  arbitrating: 2,
  needs_user: 2,
};

/** Where an open assignment stands on its way to acceptance: passed stages, the current one, what is still ahead. */
export function StageTrack({ state, waitingOnUser }: { state: AssignmentState; waitingOnUser: boolean }) {
  if (state === 'accepted' || state === 'cancelled') return null;
  const at = STAGE_OF[state];
  const label = `第 ${at + 1} 步，共 ${STAGES.length} 步：${STAGES[at]}`;
  return (
    <div data-testid="stage-track" data-stage={at} role="img" aria-label={label} title={STAGES.join(' → ')} className="flex gap-1">
      {STAGES.map((stage, i) => (
        <span
          key={stage}
          className={cn(
            'h-[3px] flex-1 rounded-full',
            i < at ? 'bg-muted-foreground' : i > at ? 'bg-foreground/10' : waitingOnUser ? 'bg-warning' : 'bg-success',
          )}
        />
      ))}
    </div>
  );
}
