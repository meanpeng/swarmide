import { useState } from 'react';
import { BookCheck, ChevronRight, Loader2, Undo2 } from 'lucide-react';
import { ROLE_CATEGORY_LABEL, type BoardEvent, type FieldRecordAutoConfirmedPayload } from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { formatEffortLabel } from '../../lib/avatars';
import { ActivityDetails } from './ActivityRow';
import { errorText } from '../cards/talentShared';

export interface FieldRecordRecordedRowProps {
  ev: BoardEvent;
  payload: FieldRecordAutoConfirmedPayload;
  isHighlighted: boolean;
}

/** 完全放行模式下实测记录自动落库后的轻量通知行，提供一键撤销（风格对齐经验记录通知）。 */
export function FieldRecordRecordedRow({ ev, payload, isHighlighted }: FieldRecordRecordedRowProps) {
  const { revokeFieldRecords } = useSwarmActions();
  const [open, setOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [localRevoked, setLocalRevoked] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  const isRevoked = Boolean(payload.revokedAt || localRevoked);
  const handles = Array.from(new Set(payload.records.map((r) => `@${r.seatHandle}`)));
  const count = payload.recordIds.length;

  const handleUndo = async () => {
    if (undoing || isRevoked) return;
    setUndoing(true);
    setUndoError(null);
    try {
      await revokeFieldRecords({ recordIds: payload.recordIds, reason: '用户在时间线一键撤销自动记录' });
      // 已被撤销/忽略的记录内核会跳过，这里以整批不再生效为准。
      setLocalRevoked(true);
    } catch (err) {
      setUndoError(errorText(err));
    } finally {
      setUndoing(false);
    }
  };

  return (
    <div
      id={`board-seq-${ev.seq}`} data-testid="field-record-recorded-row" data-seq={ev.seq} data-revoked={isRevoked ? 'true' : 'false'}
      className={cn('min-w-0', isHighlighted && 'seq-highlight rounded-xl')}
    >
      <div className="group/activity flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-accent/50">
        <button
          type="button" data-testid={`field-record-notice-toggle-${ev.seq}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-1 text-left text-ui outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center text-muted-foreground"><BookCheck className="size-3.5" /></span>
          <span className={cn('min-w-0 truncate text-muted-foreground group-hover/activity:text-foreground', isRevoked && 'line-through decoration-muted-foreground/60 opacity-75')}>
            已自动记录 {count} 条模型实测{handles.length ? `：${handles.join('、')}` : ''}
          </span>
          <ChevronRight aria-hidden="true" className={cn('size-3 shrink-0 text-muted-foreground transition-[transform,opacity] duration-150', open ? 'rotate-90 opacity-100' : 'opacity-60 group-hover/activity:opacity-100')} />
        </button>
        <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">
          <Button
            type="button" variant="ghost" size="sm" disabled={isRevoked || undoing || count === 0}
            data-testid={`field-record-notice-undo-${ev.seq}`} onClick={() => void handleUndo()}
            className="h-6 px-2 text-2xs text-muted-foreground hover:text-foreground"
          >
            {isRevoked ? '已撤销' : <>{undoing ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}<span>{undoing ? '撤销中…' : '撤销'}</span></>}
          </Button>
        </div>
      </div>

      {undoError && (
        <div role="alert" data-testid={`field-record-notice-error-${ev.seq}`} className="ml-[30px] mt-1 rounded-lg border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 text-2xs text-destructive-subtle-foreground">
          {undoError}
        </div>
      )}

      {open && (
        <ActivityDetails data-testid={`field-record-notice-details-${ev.seq}`} className="space-y-2 py-1.5 text-xs">
          <p className="text-muted-foreground">完全放行模式下主控提交的实测记录已直接写入人才库；如不认可，可整批撤销，撤销后不再计入模型简历指标。</p>
          {payload.records.map((r) => (
            <div key={r.id} className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <span className="font-semibold text-foreground">@{r.seatHandle}</span>
                {r.roleCategory && <Badge variant="muted">{ROLE_CATEGORY_LABEL[r.roleCategory]}</Badge>}
                {r.profileKey && <span className="font-mono">{r.profileKey}</span>}
                {r.effort && formatEffortLabel(r.effort) && <span>· {formatEffortLabel(r.effort)}</span>}
              </div>
              <p className={cn('whitespace-pre-wrap leading-relaxed text-foreground', isRevoked && 'text-muted-foreground line-through decoration-muted-foreground/50')}>{r.summary}</p>
            </div>
          ))}
        </ActivityDetails>
      )}
    </div>
  );
}
