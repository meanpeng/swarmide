import { useState, type ReactNode } from 'react';
import { ExternalLink } from '@/lib/icons';
import type { BoardEvent, SeatId } from '@swarmide/shared';
import { BackendIcon, SeatAvatar, formatModelShortName, formatRuntimeLabel } from '../../lib/avatars';
import { cn } from '@/lib/utils';
import { MarkdownContent } from '../MarkdownContent';
import { MessageHoverMeta } from './MessageHoverMeta';

export function summarizeDiffStatBadge(diffStat?: string): string {
  if (!diffStat) return '';
  const lines = diffStat
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const last = lines[lines.length - 1]!;
  const fm = /^(\d+)\s+files?\s+changed\b/i.exec(last);
  if (!fm) return last;
  const ins = /(\d+)\s+insertions?\(\+\)/i.exec(last);
  const del = /(\d+)\s+deletions?\(-\)/i.exec(last);
  return [`${fm[1]} 文件`, ins && `+${ins[1]}`, del && `-${del[1]}`].filter(Boolean).join(' ');
}

export function MemberWorkCard({
  ev,
  senderSeatId,
  handle,
  backend,
  modelId,
  runtime,
  diffStat,
  liveLine,
  isHighlighted,
  onOpenDrawer,
  recipientHandle,
  incoming = false,
  content,
}: {
  ev: BoardEvent;
  senderSeatId: SeatId;
  handle: string;
  backend: 'claude-code' | 'codex' | 'antigravity';
  modelId: string;
  runtime: 'idle' | 'running' | 'queued' | 'awaiting_approval' | 'quota_blocked' | 'interrupted' | 'failed';
  diffStat?: string;
  liveLine?: string;
  isHighlighted: boolean;
  onOpenDrawer: (id: SeatId) => void;
  recipientHandle?: string;
  incoming?: boolean;
  /** 有过程步骤的回合用回合块代替纯正文。 */
  content?: ReactNode;
}) {
  const isLong = ev.body.length > 360 || ev.body.split('\n').length > 6;
  const [expanded, setExpanded] = useState(!isLong);
  const rt = formatRuntimeLabel(runtime);
  const diffStatBadge = summarizeDiffStatBadge(diffStat);

  return (
    <div
      id={`board-seq-${ev.seq}`}
      data-testid={`member-work-card-${ev.seq}`}
      data-incoming={incoming || undefined}
      className={cn(
        'group/member group/msg min-w-0 overflow-hidden',
        incoming && 'flex flex-col items-end',
        isHighlighted && 'seq-highlight rounded-lg',
      )}
    >
      <button
        type="button"
        onClick={() => onOpenDrawer(senderSeatId)}
        title={`查看 @${handle} 的详情`}
        className={cn(
          'flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
          incoming ? 'max-w-full' : '-mx-1.5 w-[calc(100%+12px)]',
        )}
      >
        <SeatAvatar handle={handle} size={18} runtime={liveLine ? runtime : undefined} />
        <span className={cn('text-ui font-medium text-foreground', incoming ? 'min-w-0 truncate' : 'shrink-0')}>{handle}</span>
        <span className="inline-flex min-w-0 items-center gap-1 truncate text-xs text-muted-foreground">
          <BackendIcon backend={backend} size={11} />
          {formatModelShortName(modelId)}
        </span>
        {recipientHandle && (
          <span
            title={incoming ? `@${recipientHandle}` : undefined}
            className={cn('text-xs text-muted-foreground', incoming ? 'min-w-0 truncate' : 'shrink-0')}
          >
            → @{recipientHandle}
          </span>
        )}
        {runtime !== 'idle' && (
          <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-muted-foreground">
            <span className={`size-1.5 rounded-full ${rt.dotClass}`} />
            {rt.text}
          </span>
        )}
        <span className="ml-auto flex min-w-0 shrink items-center gap-1.5 pl-2">
          <MessageHoverMeta at={ev.createdAt} />
          {diffStatBadge && (
            <span
              data-testid="member-work-card-diffstat"
              title={diffStat}
              className="max-w-[180px] truncate font-mono text-xs tabular-nums text-muted-foreground"
            >
              {diffStatBadge}
            </span>
          )}
          <ExternalLink className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/member:opacity-100" />
        </span>
      </button>

      <div className={incoming ? 'w-fit min-w-0 max-w-[76%] rounded-2xl bg-muted px-4 py-2' : 'pl-[26px]'}>
        <div className={`min-w-0 text-ui text-foreground ${!expanded ? 'relative max-h-[120px] overflow-hidden' : ''}`}>
          {content ?? (
            <div data-reply>
              <MarkdownContent content={ev.body} compact />
            </div>
          )}
          {!expanded && (
            <div
              className={cn(
                'pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t to-transparent',
                incoming ? 'from-card' : 'from-background',
              )}
            />
          )}
        </div>
        {isLong && (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="mt-1 cursor-pointer rounded-sm text-xs font-medium text-muted-foreground hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            {expanded ? '收起' : '展开全部'}
          </button>
        )}
        {runtime === 'running' && liveLine && (
          <div className="mt-1.5 truncate font-mono text-xs text-muted-foreground activity-shimmer">{liveLine}</div>
        )}
      </div>
    </div>
  );
}
