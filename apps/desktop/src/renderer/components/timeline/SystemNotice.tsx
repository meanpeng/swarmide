import { Info, TriangleAlert } from 'lucide-react';
import type { BoardEvent } from '@swarmide/shared';
import { cn } from '@/lib/utils';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityLine } from './ActivityRow';
import { isImportantNotice } from './mainline';

/** 系统提示：普通状态变化是一行灰字，额度、停滞、失败、冲突这类需要处理的情况用警告条。 */
export function SystemNotice({ ev, isHighlighted = false, anchor = true }: { ev: BoardEvent; isHighlighted?: boolean; anchor?: boolean }) {
  const id = anchor ? `board-seq-${ev.seq}` : undefined;
  if (isImportantNotice(ev)) {
    return (
      <div
        id={id}
        data-testid="system-notice"
        data-tone="warning"
        className={cn(
          'flex min-w-0 items-start gap-2 rounded-lg bg-warning-subtle px-3 py-2 text-ui text-warning-subtle-foreground',
          isHighlighted && 'seq-highlight',
        )}
      >
        <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <div className="min-w-0 break-words">
          <MarkdownContent content={ev.body} inline />
        </div>
      </div>
    );
  }
  return (
    <ActivityLine
      id={id}
      data-testid="system-notice"
      className={cn(isHighlighted && 'seq-highlight')}
      icon={<Info className="text-muted-foreground" />}
      label={<MarkdownContent content={ev.body} inline />}
      meta={<span className="text-2xs text-muted-foreground">系统</span>}
    />
  );
}
