import { useEffect, useRef, useState } from 'react';
import type { BoardEvent } from '@swarmide/shared';
import { ArrowDown } from '@/lib/icons';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';

export function useDetachedUnreadCount(taskId: string | undefined, following: boolean, visibleEvents: readonly BoardEvent[]): number {
  const [unreadBaseSeq, setUnreadBaseSeq] = useState<number | null>(null);
  const latestSeq = visibleEvents.at(-1)?.seq ?? 0;
  const latestSeqRef = useRef(latestSeq);
  latestSeqRef.current = latestSeq;

  useEffect(() => {
    if (following) setUnreadBaseSeq(null);
    else setUnreadBaseSeq((prev) => (prev === null ? latestSeqRef.current : prev));
  }, [following, taskId]);

  if (following || unreadBaseSeq === null) return 0;
  return visibleEvents.reduce((n, ev) => (ev.seq > unreadBaseSeq ? n + 1 : n), 0);
}

export interface ScrollToBottomButtonProps {
  visible: boolean;
  unreadCount: number;
  bottomBarMode: string | null;
  onClick: () => void;
}

export function ScrollToBottomButton({ visible, unreadCount, bottomBarMode, onClick }: ScrollToBottomButtonProps) {
  if (!visible) return null;
  const hasUnread = unreadCount > 0;
  const label = hasUnread ? `回到底部（${unreadCount} 条新消息）` : '回到底部';
  const bottomOffset = !bottomBarMode ? 'bottom-3' : bottomBarMode === 'lead_plan_status' ? 'bottom-20' : 'bottom-12';

  return (
    <Button
      type="button"
      variant="outline"
      size={hasUnread ? 'sm' : 'icon'}
      aria-label={label}
      title={label}
      data-testid="timeline-scroll-to-bottom"
      onClick={onClick}
      className={cn(
        'absolute right-3 z-20 rounded-full bg-background/95 shadow-md',
        hasUnread && 'h-8 gap-1.5 px-3 text-xs font-medium',
        bottomOffset,
      )}
    >
      <ArrowDown className={hasUnread ? 'size-3.5' : 'size-4'} />
      {hasUnread && <span data-testid="timeline-unread-indicator">{unreadCount} 条新消息</span>}
    </Button>
  );
}
