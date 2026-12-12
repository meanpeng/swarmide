import { useState, type ReactNode } from 'react';
import { Archive, ArrowUpRight, Check, Edit3, FolderCode, Loader2, Pin, PinOff, RotateCcw, Trash2 } from 'lucide-react';
import { BACKEND_LABEL, EXPERIENCE_CATEGORY_LABEL, type ExperienceEntry } from '@swarmide/shared';
import { Badge, Button, Card } from '@/components/ui';
import { cn } from '@/lib/utils';
import { formatModelShortName } from '../../lib/avatars';
import { errorMessage } from '../shared';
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

function CardActionButton({
  title,
  ariaLabel,
  testId,
  disabled,
  className,
  onClick,
  children,
}: {
  title: string;
  ariaLabel?: string;
  testId: string;
  disabled: boolean;
  className?: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={disabled}
      title={title}
      aria-label={ariaLabel ?? title}
      data-testid={testId}
      onClick={onClick}
      className={cn('h-6 px-1.5 text-2xs text-muted-foreground hover:text-foreground', className)}
    >
      {children}
    </Button>
  );
}

export function ExperienceEntryCard({
  entry,
  compact = false,
  showScopeBadge = false,
  isHistoricalSeat = false,
  showPromote = false,
  sourceTaskTitle = null,
  onEdit,
  onTogglePin,
  onToggleStatus,
  onDelete,
  onPromote,
}: ExperienceEntryCardProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const isExpired = entry.status === 'expired';
  const isPending = entry.status === 'pending';
  const busy = busyAction !== null;

  const runAction = async (name: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusyAction(name);
    setActionError(null);
    try {
      await fn();
      if (name === 'delete') setConfirmingDelete(false);
    } catch (err) {
      setActionError(errorMessage(err));
    } finally {
      setBusyAction(null);
    }
  };

  const modelParts = [
    entry.sourceModelId && formatModelShortName(entry.sourceModelId),
    entry.sourceBackend && BACKEND_LABEL[entry.sourceBackend],
  ].filter(Boolean);
  const updatedText = formatExperienceTime(entry.updatedAt);

  return (
    <Card
      data-testid={`experience-entry-${entry.id}`}
      data-status={entry.status}
      data-pinned={entry.pinned ? 'true' : 'false'}
      className={cn(
        'gap-2 rounded-xl shadow-none transition-colors',
        compact ? 'p-3' : 'p-3.5',
        isExpired ? 'border-dashed border-border bg-surface opacity-80' : entry.pinned ? 'border-faint-foreground bg-card' : 'bg-card',
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {entry.pinned && (
            <Badge variant="default" data-testid="exp-badge-pinned" className="gap-1">
              <Pin className="size-2.5" />
              置顶
            </Badge>
          )}
          <Badge variant={EXPERIENCE_CATEGORY_BADGE_VARIANT[entry.category]}>{EXPERIENCE_CATEGORY_LABEL[entry.category]}</Badge>
          {showScopeBadge && (
            <Badge variant={entry.scope === 'shared' ? 'success' : 'muted'}>
              {entry.scope === 'shared' ? '工作区公共' : `@${entry.seatHandle ?? '未指定成员'}${isHistoricalSeat ? ' · 历史档案' : ''}`}
            </Badge>
          )}
          {isPending && <Badge variant="warning">待确认</Badge>}
          {isExpired && (
            <Badge variant="muted" data-testid="exp-badge-expired">
              已过期
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {confirmingDelete ? (
            <>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                data-testid={`exp-confirm-delete-${entry.id}`}
                onClick={() => void runAction('delete', () => onDelete(entry))}
                className="h-6 px-2 text-2xs"
              >
                {busyAction === 'delete' && <Loader2 className="size-3 animate-spin" />}
                {isPending ? '确认驳回' : '确认删除'}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setConfirmingDelete(false)}
                className="h-6 px-2 text-2xs"
              >
                取消
              </Button>
            </>
          ) : (
            <>
              {!isPending && (
                <CardActionButton
                  title={entry.pinned ? '取消置顶' : '置顶'}
                  testId={`exp-pin-${entry.id}`}
                  disabled={busy}
                  onClick={() => void runAction('pin', () => onTogglePin(entry))}
                >
                  {busyAction === 'pin' ? (
                    <Loader2 className="size-3 animate-spin" />
                  ) : entry.pinned ? (
                    <PinOff className="size-3" />
                  ) : (
                    <Pin className="size-3" />
                  )}
                  <span className="hidden sm:inline">{entry.pinned ? '取消置顶' : '置顶'}</span>
                </CardActionButton>
              )}
              <CardActionButton title="编辑" testId={`exp-edit-${entry.id}`} disabled={busy} onClick={() => onEdit(entry)}>
                <Edit3 className="size-3" />
                <span className="hidden sm:inline">编辑</span>
              </CardActionButton>
              {!isPending && showPromote && entry.scope === 'seat' && onPromote && (
                <CardActionButton
                  title="提升为工作区公共经验"
                  ariaLabel="提升为公共"
                  testId={`exp-promote-${entry.id}`}
                  disabled={busy}
                  onClick={() => void runAction('promote', () => onPromote(entry))}
                >
                  {busyAction === 'promote' ? <Loader2 className="size-3 animate-spin" /> : <ArrowUpRight className="size-3" />}
                  <span>提升为公共</span>
                </CardActionButton>
              )}
              <CardActionButton
                title={isPending ? '批准生效' : isExpired ? '恢复生效' : '标记过期'}
                testId={`exp-status-${entry.id}`}
                disabled={busy}
                onClick={() => void runAction('status', () => onToggleStatus(entry))}
              >
                {busyAction === 'status' ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : isPending ? (
                  <Check className="size-3" />
                ) : isExpired ? (
                  <RotateCcw className="size-3" />
                ) : (
                  <Archive className="size-3" />
                )}
                <span>{isPending ? '批准生效' : isExpired ? '恢复' : '标记过期'}</span>
              </CardActionButton>
              <CardActionButton
                title={isPending ? '驳回' : '删除'}
                testId={`exp-delete-${entry.id}`}
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
                className="hover:text-destructive-subtle-foreground"
              >
                <Trash2 className="size-3" />
              </CardActionButton>
            </>
          )}
        </div>
      </div>

      <div className="space-y-1">
        <div
          className={cn(
            'break-words text-ui font-medium leading-snug text-foreground',
            isExpired && 'text-muted-foreground line-through decoration-muted-foreground/60',
          )}
        >
          {entry.title}
        </div>
        <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-muted-foreground">{entry.detail}</p>
      </div>

      {entry.paths.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <FolderCode className="size-3 shrink-0 text-muted-foreground" />
          {entry.paths.map((p) => (
            <span key={p} className="rounded-md border border-border bg-surface px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">
              {p}
            </span>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-2xs text-muted-foreground">
        {sourceTaskTitle && <span className="max-w-[180px] truncate">来源任务：{sourceTaskTitle}</span>}
        {modelParts.length > 0 && <span>来源模型：{modelParts.join(' · ')}</span>}
        {entry.hitCount > 0 && <span className="tabular-nums">主动查阅 {entry.hitCount} 次</span>}
        {updatedText && <span className="tabular-nums">更新于 {updatedText}</span>}
      </div>

      {actionError && (
        <p role="alert" className="text-2xs text-destructive-subtle-foreground">
          {actionError}
        </p>
      )}
    </Card>
  );
}

export function ExperienceLoadMore({
  hasMore,
  loadingMore,
  loadedCount,
  totalCount,
  testId,
  className,
  onLoadMore,
}: {
  hasMore: boolean;
  loadingMore: boolean;
  loadedCount: number;
  totalCount: number | null;
  testId: string;
  className?: string;
  onLoadMore: () => void;
}) {
  if (!hasMore) return null;
  return (
    <div className="flex justify-center pt-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={loadingMore}
        data-testid={testId}
        onClick={onLoadMore}
        className={className}
      >
        {loadingMore && <Loader2 className="size-3.5 animate-spin" />}
        {loadingMore ? '加载中…' : totalCount !== null ? `加载更多（已显示 ${loadedCount} / ${totalCount}）` : '加载更多'}
      </Button>
    </div>
  );
}
