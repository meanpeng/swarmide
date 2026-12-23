import { useState, type ReactNode } from 'react';
import { Archive, ArrowUpRight, Loader2, Pencil, Pin, PinOff, RotateCcw, Trash2 } from 'lucide-react';
import { EXPERIENCE_CATEGORY_LABEL, type ExperienceEntry } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { formatModelShortName } from '../../lib/avatars';
import { errorMessage } from '../shared';
import { formatExperienceTime } from './experienceHelpers';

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
      className={cn('h-6 min-w-6 px-1.5 text-xs text-muted-foreground hover:text-foreground [&_svg]:size-3.5', className)}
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

  const source = [
    sourceTaskTitle && `来源任务：${sourceTaskTitle}`,
    entry.sourceModelId && `来源模型：${formatModelShortName(entry.sourceModelId)}`,
    entry.hitCount > 0 && `主动查阅 ${entry.hitCount} 次`,
  ].filter(Boolean);
  const updatedText = formatExperienceTime(entry.updatedAt);

  return (
    <article
      data-testid={`experience-entry-${entry.id}`}
      data-status={entry.status}
      data-pinned={entry.pinned ? 'true' : 'false'}
      className={cn('group/exp space-y-1.5 rounded-xl bg-muted', compact ? 'px-3.5 py-3' : 'px-4 py-3.5')}
    >
      <div className="flex min-h-6 items-start justify-between gap-3">
        <h3 className={cn('min-w-0 break-words text-ui font-medium leading-6', isExpired ? 'text-muted-foreground' : 'text-foreground')}>
          {entry.pinned && (
            <Pin role="img" aria-label="已置顶" data-testid="exp-badge-pinned" className="mr-1.5 inline size-3 fill-current" />
          )}
          {entry.title}
        </h3>
        {/* A pending entry waits for a decision, so its buttons stay; the rest appear on hover or keyboard focus. */}
        <div
          className={cn(
            'flex shrink-0 items-center gap-0.5',
            !isPending &&
              !confirmingDelete &&
              !busy &&
              'opacity-0 transition-opacity group-focus-within/exp:opacity-100 group-hover/exp:opacity-100',
          )}
        >
          {confirmingDelete ? (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => setConfirmingDelete(false)}
                className="h-6 px-2 text-xs"
              >
                取消
              </Button>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={busy}
                data-testid={`exp-confirm-delete-${entry.id}`}
                onClick={() => void runAction('delete', () => onDelete(entry))}
                className="h-6 px-2 text-xs"
              >
                {busyAction === 'delete' && <Loader2 className="size-3 animate-spin" />}
                {isPending ? '确认驳回' : '确认删除'}
              </Button>
            </>
          ) : isPending ? (
            <>
              <CardActionButton title="编辑" testId={`exp-edit-${entry.id}`} disabled={busy} onClick={() => onEdit(entry)}>
                编辑
              </CardActionButton>
              <CardActionButton title="驳回" testId={`exp-delete-${entry.id}`} disabled={busy} onClick={() => setConfirmingDelete(true)}>
                驳回
              </CardActionButton>
              <Button
                type="button"
                size="sm"
                disabled={busy}
                data-testid={`exp-status-${entry.id}`}
                onClick={() => void runAction('status', () => onToggleStatus(entry))}
                className="ml-1 h-6 px-2.5 text-xs"
              >
                {busyAction === 'status' && <Loader2 className="size-3 animate-spin" />}
                批准生效
              </Button>
            </>
          ) : (
            <>
              {showPromote && entry.scope === 'seat' && onPromote && (
                <CardActionButton
                  title="提升为工作区公共经验"
                  ariaLabel="提升为公共"
                  testId={`exp-promote-${entry.id}`}
                  disabled={busy}
                  onClick={() => void runAction('promote', () => onPromote(entry))}
                >
                  {busyAction === 'promote' ? <Loader2 className="animate-spin" /> : <ArrowUpRight />}
                </CardActionButton>
              )}
              <CardActionButton
                title={entry.pinned ? '取消置顶' : '置顶'}
                testId={`exp-pin-${entry.id}`}
                disabled={busy}
                onClick={() => void runAction('pin', () => onTogglePin(entry))}
              >
                {busyAction === 'pin' ? <Loader2 className="animate-spin" /> : entry.pinned ? <PinOff /> : <Pin />}
              </CardActionButton>
              <CardActionButton title="编辑" testId={`exp-edit-${entry.id}`} disabled={busy} onClick={() => onEdit(entry)}>
                <Pencil />
              </CardActionButton>
              <CardActionButton
                title={isExpired ? '恢复生效' : '标记过期'}
                testId={`exp-status-${entry.id}`}
                disabled={busy}
                onClick={() => void runAction('status', () => onToggleStatus(entry))}
              >
                {busyAction === 'status' ? <Loader2 className="animate-spin" /> : isExpired ? <RotateCcw /> : <Archive />}
              </CardActionButton>
              <CardActionButton
                title="删除"
                testId={`exp-delete-${entry.id}`}
                disabled={busy}
                onClick={() => setConfirmingDelete(true)}
                className="hover:text-destructive-subtle-foreground"
              >
                <Trash2 />
              </CardActionButton>
            </>
          )}
        </div>
      </div>

      <p className="whitespace-pre-wrap break-words text-ui leading-relaxed text-foreground-secondary">{entry.detail}</p>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pt-0.5 text-xs text-muted-foreground">
        {isPending && <span className="font-medium text-warning-subtle-foreground">待确认</span>}
        {isExpired && (
          <span data-testid="exp-badge-expired" className="font-medium">
            已过期
          </span>
        )}
        <span>{EXPERIENCE_CATEGORY_LABEL[entry.category]}</span>
        {showScopeBadge && (
          <span>
            {entry.scope === 'shared' ? '工作区公共' : `@${entry.seatHandle ?? '未指定成员'}${isHistoricalSeat ? '（历史）' : ''}`}
          </span>
        )}
        {entry.paths.map((p) => (
          <code key={p} className="font-mono">
            {p}
          </code>
        ))}
        {updatedText && (
          <span className="tabular-nums" title={source.join('\n') || undefined}>
            {updatedText.slice(0, 10)}
          </span>
        )}
      </div>

      {actionError && (
        <p role="alert" className="text-xs text-destructive-subtle-foreground">
          {actionError}
        </p>
      )}
    </article>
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
