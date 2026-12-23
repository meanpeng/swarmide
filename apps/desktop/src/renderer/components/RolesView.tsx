import { useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { BACKEND_LABEL, type Seat } from '@swarmide/shared';
import { Button, PageHeader, PageSection } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useExperienceSlice, useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { SeatAvatar, formatModelShortName, formatPermissionLabel } from '../lib/avatars';
import { WorkspaceExperienceTab } from './experience/WorkspaceExperienceTab';
import { ExecutionScorecards } from './ExecutionScorecards';
import { EphemeralTag } from './EphemeralTag';

/** One seat of the current task: avatar (eyes show its state), engine and model, permission. */
function SeatRosterCard({ seat, onOpen }: { seat: Seat; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      data-testid={`roles-seat-${seat.id}`}
      className="flex min-w-0 cursor-pointer items-center gap-3 rounded-xl bg-muted px-3.5 py-3 text-left outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <SeatAvatar handle={seat.handle} size={32} runtime={seat.runtime} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 truncate text-ui font-semibold text-foreground">
          {seat.role === 'lead' ? '主控' : seat.handle}
          {seat.ephemeral && <EphemeralTag />}
        </div>
        <div className="truncate text-xs text-muted-foreground" title={BACKEND_LABEL[seat.model.backend]}>
          {formatModelShortName(seat.model.modelId)}
        </div>
      </div>
      <span className={cn('shrink-0 text-xs', seat.runtime === 'running' ? 'text-success-subtle-foreground' : 'text-muted-foreground')}>
        {seat.runtime === 'running' ? '运行中' : formatPermissionLabel(seat.permission)}
      </span>
    </button>
  );
}

export function RolesView() {
  const { selectTask, setFocusSeatId } = useSwarmActions();
  const { snapshot } = useShallowSwarm((s) => ({ snapshot: s.snapshot }));
  const { activeProjectDir, experienceEntries } = useExperienceSlice();
  const [view, setView] = useState<'roster' | 'experience'>('roster');
  const seats = useMemo(
    () =>
      (snapshot?.seats ?? [])
        .filter((s) => s.lifecycle !== 'dismissed')
        .sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead')),
    [snapshot],
  );
  const activeExperience = experienceEntries.filter((e) => e.status === 'active').length;
  const pendingExperience = experienceEntries.filter((e) => e.status === 'pending').length;

  if (view === 'experience') {
    return (
      <div className="flex flex-1 flex-col overflow-hidden bg-background">
        <PageHeader
          title={
            <button
              type="button"
              onClick={() => setView('roster')}
              className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground transition-colors hover:text-foreground"
            >
              <ChevronLeft className="size-4" />
              成员
            </button>
          }
        >
          <span className="text-sm font-semibold text-foreground">工作区经验</span>
        </PageHeader>
        <div className="flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto max-w-[960px]">
            <WorkspaceExperienceTab />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <PageHeader
        title="成员"
        actions={
          activeProjectDir && (
            <Button type="button" variant="ghost" size="sm" data-testid="roles-open-experience" onClick={() => setView('experience')}>
              工作区经验{activeExperience ? ` ${activeExperience} 条` : ''}
              {pendingExperience > 0 && <span className="text-warning-subtle-foreground">{pendingExperience} 待确认</span>}
              <ChevronRight className="size-3.5" />
            </Button>
          )
        }
      />
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-[960px] space-y-8">
          {snapshot && (
            <PageSection title="在岗成员" desc={`${snapshot.task.title}，${seats.length} 位`} testId="roles-active-seats">
              {seats.length <= 1 && <p className="text-xs text-muted-foreground">当前任务为单聊状态，仅主控在岗，尚未雇佣协作成员。</p>}
              <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2 xl:grid-cols-3">
                {seats.map((seat) => (
                  <SeatRosterCard
                    key={seat.id}
                    seat={seat}
                    onOpen={() => {
                      setFocusSeatId(seat.role === 'lead' ? null : seat.id);
                      void selectTask(snapshot.task.id);
                    }}
                  />
                ))}
              </div>
            </PageSection>
          )}

          <ExecutionScorecards taskId={snapshot?.task.id} />
        </div>
      </div>
    </div>
  );
}
