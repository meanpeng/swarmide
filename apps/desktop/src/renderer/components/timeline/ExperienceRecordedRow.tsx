import { useState } from 'react';
import { BookMarked, ChevronRight, ExternalLink, Loader2, Undo2 } from 'lucide-react';
import { EXPERIENCE_CATEGORY_LABEL, type BoardEvent, type ExperienceSystemEventPayload, type SeatId } from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { ActivityDetails } from './ActivityRow';
import { EXPERIENCE_ACTION_LABEL, EXPERIENCE_CATEGORY_BADGE_VARIANT } from '../experience/experienceHelpers';

export interface ExperienceRecordedRowProps {
  ev: BoardEvent;
  payload: ExperienceSystemEventPayload;
  isHighlighted: boolean;
  onOpenDrawer?: (seatId: SeatId) => void;
}

export function ExperienceRecordedRow({ ev, payload, isHighlighted, onOpenDrawer }: ExperienceRecordedRowProps) {
  const { undoExperience } = useSwarmActions();
  const { snapshot, experienceEntries } = useShallowSwarm((s) => ({
    snapshot: s.snapshot, experienceEntries: s.experienceEntries,
  }));
  const [open, setOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [localUndone, setLocalUndone] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  const isUndone = Boolean(payload.undone || localUndone);
  const actionLabel = EXPERIENCE_ACTION_LABEL[payload.action];
  const categoryLabel = EXPERIENCE_CATEGORY_LABEL[payload.category];
  const scopeLabel = payload.scope === 'shared' ? '工作区公共' : payload.seatHandle ? `岗位 @${payload.seatHandle}` : '岗位';
  const matchedEntry = experienceEntries.find((e) => e.id === payload.entryId) ?? null;
  const targetSeat =
    snapshot?.seats.find((s) => s.id === payload.actorSeatId) ??
    (payload.seatHandle ? snapshot?.seats.find((s) => s.handle === payload.seatHandle) : undefined) ??
    null;

  const handleUndo = async () => {
    if (undoing || isUndone) return;
    setUndoing(true);
    setUndoError(null);
    try {
      const res = await undoExperience(ev.taskId, ev.seq);
      if (res.undone || res.action === 'already_undone') setLocalUndone(true);
    } catch (err) {
      setUndoError((err instanceof Error ? err.message : String(err)) || '撤销失败，该条目可能已被后续修改。');
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div id={`board-seq-${ev.seq}`} data-testid="experience-recorded-row" data-seq={ev.seq} data-undone={isUndone ? 'true' : 'false'} className={cn('min-w-0', isHighlighted && 'seq-highlight rounded-xl')}>
      <div className="group/activity flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-accent/50">
        <button type="button" data-testid={`exp-notice-toggle-${ev.seq}`} aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1 text-left text-ui outline-none focus-visible:ring-2 focus-visible:ring-ring/60 rounded-sm">
          <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center text-muted-foreground"><BookMarked className="size-3.5" /></span>
          <span className={cn('min-w-0 truncate text-muted-foreground group-hover/activity:text-foreground', isUndone && 'line-through decoration-muted-foreground/60 opacity-75')}>
            @{payload.actorHandle} {actionLabel}了{scopeLabel}{categoryLabel}「{payload.title}」
          </span>
          <ChevronRight aria-hidden="true" className={cn('size-3 shrink-0 text-muted-foreground transition-[transform,opacity] duration-150', open ? 'rotate-90 opacity-100' : 'opacity-60 group-hover/activity:opacity-100')} />
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
          <Button type="button" variant="ghost" size="sm" disabled={isUndone || undoing} data-testid={`exp-notice-undo-${ev.seq}`} onClick={() => void handleUndo()} className="h-6 px-2 text-2xs text-muted-foreground hover:text-foreground">
            {isUndone ? '已撤销' : <>{undoing ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}<span>{undoing ? '撤销中…' : '撤销'}</span></>}
          </Button>
        </div>
      </div>

      {undoError && (
        <div role="alert" data-testid={`exp-notice-error-${ev.seq}`} className="ml-[30px] mt-1 rounded-lg border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 text-2xs text-destructive-subtle-foreground">
          {undoError}
        </div>
      )}

      {open && (
        <ActivityDetails data-testid={`exp-notice-details-${ev.seq}`} className="space-y-2 py-1.5 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={EXPERIENCE_CATEGORY_BADGE_VARIANT[payload.category]}>{categoryLabel}</Badge>
            <Badge variant={payload.scope === 'shared' ? 'success' : 'muted'}>{scopeLabel}</Badge>
            <Badge variant="outline">{actionLabel}</Badge>
            {isUndone && <Badge variant="muted">已撤销</Badge>}
          </div>
          <div className="font-medium text-foreground">{payload.title}</div>
          {matchedEntry ? (
            <>
              <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">{matchedEntry.detail}</p>
              {matchedEntry.paths.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {matchedEntry.paths.map((p) => <span key={p} className="rounded border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{p}</span>)}
                </div>
              )}
            </>
          ) : ev.body ? (
            <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">{ev.body}</p>
          ) : null}
          {targetSeat && onOpenDrawer && (
            <div className="pt-0.5">
              <Button type="button" variant="outline" size="sm" data-testid={`exp-notice-open-drawer-${ev.seq}`} onClick={() => onOpenDrawer(targetSeat.id)} className="h-6 px-2 text-2xs">
                <ExternalLink className="size-3" />查看 @{targetSeat.handle} 岗位经验
              </Button>
            </div>
          )}
        </ActivityDetails>
      )}
    </div>
  );
}
