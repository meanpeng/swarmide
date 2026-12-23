import { useState } from 'react';
import { ArrowRight, ListTree } from 'lucide-react';
import { Button, EmptyState } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { SeatAvatar } from '../lib/avatars';
import {
  DELIVERY_COLUMNS,
  DELIVERY_STATUS_LABEL,
  groupDeliveries,
  isSubstateDeliveryStatus,
  openBlockerCount,
  useDeliveries,
  type DeliveryEntry,
} from '../lib/deliveryView';
import { formatRelativeTime } from '../lib/metricsFormat';
import { BoardEventLog } from './BoardEventLog';
import { MarkdownContent } from './MarkdownContent';
import { DeliveryListAlert } from './diff/DeliveryListAlert';

/** One delivery: what it is, who made it and who checks it, and what holds it up. */
function DeliveryCard({ d, onOpen }: { d: DeliveryEntry; onOpen: () => void }) {
  const blockers = openBlockerCount(d);
  const waitingOnUser = d.status === 'needs_user';
  return (
    <button
      type="button"
      data-testid={`delivery-card-${d.assignmentId}`}
      onClick={onOpen}
      className="w-full cursor-pointer space-y-2 rounded-xl bg-muted p-3 text-left outline-none transition-colors hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <div className="line-clamp-3 text-ui font-medium leading-snug text-foreground">
        <MarkdownContent content={d.title} inline interactiveLinks={false} />
      </div>
      {(isSubstateDeliveryStatus(d.status) || blockers > 0) && (
        <div className={cn('text-xs', waitingOnUser ? 'font-medium text-warning-subtle-foreground' : 'text-muted-foreground')}>
          {[isSubstateDeliveryStatus(d.status) && DELIVERY_STATUS_LABEL[d.status], blockers > 0 && `阻断 ${blockers}`]
            .filter(Boolean)
            .join('，')}
        </div>
      )}
      <div
        className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
        title={d.checkerHandles[0] ? `@${d.authorHandle} 交付，@${d.checkerHandles[0]} 审查` : `@${d.authorHandle} 交付`}
      >
        <SeatAvatar handle={d.authorHandle} size={18} />
        {d.checkerHandles[0] ? (
          <>
            <ArrowRight className="size-3 shrink-0" />
            <SeatAvatar handle={d.checkerHandles[0]} size={18} />
          </>
        ) : (
          <span className="truncate">{d.authorHandle}</span>
        )}
        {d.reviewRound > 1 && <span className="ml-1 tabular-nums">第 {d.reviewRound} 轮</span>}
        <span className="ml-auto shrink-0">{formatRelativeTime(d.updatedAt)}</span>
      </div>
    </button>
  );
}

export function BoardView() {
  const { openDelivery } = useSwarmActions();
  const hasTask = useSwarmSelector((s) => Boolean(s.snapshot));
  const { deliveries, loaded, listError, refresh } = useDeliveries();
  const [mode, setMode] = useState<'delivery' | 'log'>('delivery');
  if (!hasTask) return <EmptyState variant="page">暂无任务看板</EmptyState>;

  const grouped = groupDeliveries(deliveries);
  // What waits on the user leads its column.
  grouped.changes_requested.sort((a, b) => Number(b.status === 'needs_user') - Number(a.status === 'needs_user'));
  const waiting = deliveries.filter((d) => d.status === 'needs_user').length;
  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 px-6">
        <span className="text-ui font-medium text-warning-subtle-foreground">
          {mode === 'delivery' && waiting > 0 && `${waiting} 项等你决定`}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-pressed={mode === 'log'}
          onClick={() => setMode((m) => (m === 'log' ? 'delivery' : 'log'))}
          className={cn('text-muted-foreground hover:text-foreground', mode === 'log' && 'bg-accent text-foreground')}
        >
          <ListTree className="size-3.5" />
          事件日志
        </Button>
      </div>

      {mode === 'log' ? (
        <BoardEventLog />
      ) : deliveries.length === 0 && listError ? (
        <div className="px-6 py-4">
          <DeliveryListAlert error={listError} onRetry={refresh} />
        </div>
      ) : deliveries.length === 0 ? (
        <EmptyState variant="page" className="leading-relaxed">
          {loaded ? '还没有成员交付。主控派活后，每一项交付会在这里按进度分列显示。' : '正在读取交付…'}
        </EmptyState>
      ) : (
        <div className="flex-1 overflow-auto px-6 pb-6">
          {listError && <DeliveryListAlert error={listError} onRetry={refresh} className="mb-3" />}
          <div className="flex min-w-fit gap-4">
            {DELIVERY_COLUMNS.filter((col) => col.id !== 'merge_unknown' || grouped.merge_unknown.length > 0).map((col) => {
              const items = grouped[col.id];
              return (
                <section
                  key={col.id}
                  data-testid={`board-column-${col.id}`}
                  aria-label={col.label}
                  className={items.length === 0 ? 'w-[88px] shrink-0' : 'min-w-[200px] max-w-[360px] flex-1 space-y-2'}
                >
                  {/* An empty stage keeps its place in the order but gives its width to the others. */}
                  <header
                    className={cn('flex h-7 items-center gap-1.5 px-1 text-xs font-medium', items.length === 0 && 'text-muted-foreground')}
                  >
                    {col.label}
                    <span className="tabular-nums text-muted-foreground">{items.length}</span>
                  </header>
                  {items.map((d) => (
                    <DeliveryCard key={d.assignmentId} d={d} onOpen={() => openDelivery(d.assignmentId)} />
                  ))}
                </section>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
