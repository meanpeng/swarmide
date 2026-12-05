import { useState } from 'react';
import { Archive, ArrowUpRight, Edit3, FolderCode, Loader2, Pin, PinOff, RotateCcw, Trash2 } from 'lucide-react';
import { BACKEND_LABEL, EXPERIENCE_CATEGORY_LABEL, type ExperienceEntry } from '@swarmide/shared';
import { Badge, Button, Card } from '@/components/ui';
import { cn } from '@/lib/utils';
import { formatModelShortName } from '../../lib/avatars';
import { EXPERIENCE_CATEGORY_BADGE_VARIANT, formatExperienceTime } from './experienceHelpers';

export interface ExperienceEntryCardProps {
  entry: ExperienceEntry;
  compact?: boolean;
  showScopeBadge?: boolean;
  isHistoricalSeat?: boolean;
  showPromote?: boolean;
  sourceTaskTitle?: string | null;
  onEdit: (entry: ExperienceEntry) => void;
  onTogglePin: (entry: ExperienceEntry) => Promise<void>;
  onToggleStatus: (entry: ExperienceEntry) => Promise<void>;
  onDelete: (entry: ExperienceEntry) => Promise<void>;
  onPromote?: (entry: ExperienceEntry) => Promise<void>;
}

export function ExperienceEntryCard({
  entry, compact = false, showScopeBadge = false, isHistoricalSeat = false,
  showPromote = false, sourceTaskTitle = null, onEdit, onTogglePin, onToggleStatus, onDelete, onPromote,
}: ExperienceEntryCardProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const isExpired = entry.status === 'expired';
  const busy = busyAction !== null;

  const runAction = async (name: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusyAction(name);
    setActionError(null);
    try {
      await fn();
      if (name === 'delete') setConfirmingDelete(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const modelLabel = entry.sourceModelId ? formatModelShortName(entry.sourceModelId) : null;
  const backendLabel = entry.sourceBackend ? BACKEND_LABEL[entry.sourceBackend] : null;
  const updatedText = formatExperienceTime(entry.updatedAt);

  return (
    <Card
      data-testid={`experience-entry-${entry.id}`}
      data-status={entry.status}
      data-pinned={entry.pinned ? 'true' : 'false'}
      className={cn(
        'gap-2 rounded-xl shadow-none transition-colors',
        compact ? 'p-3' : 'p-3.5',
        isExpired ? 'border-dashed border-border/80 bg-muted/25 opacity-80' : entry.pinned ? 'border-primary/30 bg-card' : 'bg-card',
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {entry.pinned && (
            <Badge variant="default" data-testid="exp-badge-pinned" className="gap-1">
              <Pin className="size-2.5" />置顶
            </Badge>
          )}
          <Badge variant={EXPERIENCE_CATEGORY_BADGE_VARIANT[entry.category]}>
            {EXPERIENCE_CATEGORY_LABEL[entry.category]}
          </Badge>
          {showScopeBadge && (
            <Badge variant={entry.scope === 'shared' ? 'success' : 'muted'}>
              {entry.scope === 'shared' ? '工作区公共' : `@${entry.seatHandle ?? '未指定岗位'}${isHistoricalSeat ? ' · 历史档案' : ''}`}
            </Badge>
          )}
          {isExpired && <Badge variant="muted" data-testid="exp-badge-expired">已过期</Badge>}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {confirmingDelete ? (
            <>
              <Button type="button" variant="destructive" size="sm" disabled={busy} data-testid={`exp-confirm-delete-${entry.id}`} onClick={() => void runAction('delete', () => onDelete(entry))} className="h-6 px-2 text-2xs">
                {busyAction === 'delete' && <Loader2 className="size-3 animate-spin" />}确认删除
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmingDelete(false)} className="h-6 px-2 text-2xs">
                取消
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" size="sm" disabled={busy} title={entry.pinned ? '取消置顶' : '置顶'} aria-label={entry.pinned ? '取消置顶' : '置顶'} data-testid={`exp-pin-${entry.id}`} onClick={() => void runAction('pin', () => onTogglePin(entry))} className="h-6 px-1.5 text-2xs text-muted-foreground hover:text-foreground">
                {busyAction === 'pin' ? <Loader2 className="size-3 animate-spin" /> : entry.pinned ? <PinOff className="size-3" /> : <Pin className="size-3" />}
                <span className="hidden sm:inline">{entry.pinned ? '取消置顶' : '置顶'}</span>
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} title="编辑" aria-label="编辑" data-testid={`exp-edit-${entry.id}`} onClick={() => onEdit(entry)} className="h-6 px-1.5 text-2xs text-muted-foreground hover:text-foreground">
                <Edit3 className="size-3" /><span className="hidden sm:inline">编辑</span>
              </Button>
              {showPromote && entry.scope === 'seat' && onPromote && (
                <Button type="button" variant="ghost" size="sm" disabled={busy} title="提升为工作区公共经验" aria-label="提升为公共" data-testid={`exp-promote-${entry.id}`} onClick={() => void runAction('promote', () => onPromote(entry))} className="h-6 px-1.5 text-2xs text-muted-foreground hover:text-foreground">
                  {busyAction === 'promote' ? <Loader2 className="size-3 animate-spin" /> : <ArrowUpRight className="size-3" />}
                  <span>提升为公共</span>
                </Button>
              )}
              <Button type="button" variant="ghost" size="sm" disabled={busy} title={isExpired ? '恢复生效' : '标记过期'} aria-label={isExpired ? '恢复生效' : '标记过期'} data-testid={`exp-status-${entry.id}`} onClick={() => void runAction('status', () => onToggleStatus(entry))} className="h-6 px-1.5 text-2xs text-muted-foreground hover:text-foreground">
                {busyAction === 'status' ? <Loader2 className="size-3 animate-spin" /> : isExpired ? <RotateCcw className="size-3" /> : <Archive className="size-3" />}
                <span>{isExpired ? '恢复' : '标记过期'}</span>
              </Button>
              <Button type="button" variant="ghost" size="sm" disabled={busy} title="删除" aria-label="删除" data-testid={`exp-delete-${entry.id}`} onClick={() => setConfirmingDelete(true)} className="h-6 px-1.5 text-2xs text-muted-foreground hover:text-destructive-subtle-foreground">
                <Trash2 className="size-3" />
              </Button>
            </>
          )}
        </div>
      </div>

      <div className="space-y-1">
        <div className={cn('text-ui font-medium leading-snug text-foreground break-words', isExpired && 'line-through decoration-muted-foreground/60 text-muted-foreground')}>
          {entry.title}
        </div>
        <p className="whitespace-pre-wrap text-xs leading-relaxed text-muted-foreground break-words">{entry.detail}</p>
      </div>

      {entry.paths.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <FolderCode className="size-3 shrink-0 text-muted-foreground" />
          {entry.paths.map((p) => (
            <span key={p} className="rounded-md border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{p}</span>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground">
        {sourceTaskTitle && <span className="truncate max-w-[180px]">来源任务：{sourceTaskTitle}</span>}
        {(modelLabel || backendLabel) && <span>来源模型：{[modelLabel, backendLabel].filter(Boolean).join(' · ')}</span>}
        {entry.hitCount > 0 && <span className="tabular-nums">命中 {entry.hitCount} 次</span>}
        {updatedText && <span className="tabular-nums">更新于 {updatedText}</span>}
      </div>

      {actionError && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{actionError}</p>}
    </Card>
  );
}
