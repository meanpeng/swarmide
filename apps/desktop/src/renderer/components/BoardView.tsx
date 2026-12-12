import { useState } from 'react';
import { ArrowRight, ListTree } from 'lucide-react';
import { Badge, Button, EmptyState, PageToolbar } from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { SeatAvatar } from '../lib/avatars';
import {
  DELIVERY_COLUMNS,
  DELIVERY_STATUS_BADGE_VARIANT,
  DELIVERY_STATUS_LABEL,
  groupDeliveries,
  isSubstateDeliveryStatus,
  openBlockerCount,
  useDeliveries,
} from '../lib/deliveryView';
import { formatRelativeTime } from '../lib/metricsFormat';
import { BoardEventLog } from './BoardEventLog';
import { MarkdownContent } from './MarkdownContent';
import { DeliveryListAlert } from './diff/DeliveryListAlert';

const COLUMN_TONE: Record<string, string> = {
  working: 'bg-info',
  in_review: 'bg-primary',
  changes_requested: 'bg-warning',
  accepted: 'bg-success',
  merge_unknown: 'bg-muted-foreground',
  merged: 'bg-muted-foreground',
};

export function BoardView() {
  const { openDelivery } = useSwarmActions();
  const hasTask = useSwarmSelector((s) => Boolean(s.snapshot));
  const { deliveries, loaded, listError, refresh } = useDeliveries();
  const [mode, setMode] = useState<'delivery' | 'log'>('delivery');
  if (!hasTask) return <EmptyState variant="page">暂无任务看板</EmptyState>;

  const grouped = groupDeliveries(deliveries);
  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <PageToolbar
        title={mode === 'delivery' ? '交付看板' : '事件日志'}
        summary={mode === 'delivery' ? `${deliveries.length} 项` : undefined}
        actions={
          <Button
            type="button"
            variant={mode === 'log' ? 'default' : 'outline'}
            size="sm"
            aria-pressed={mode === 'log'}
            onClick={() => setMode((m) => (m === 'log' ? 'delivery' : 'log'))}
          >
            <ListTree className="size-3" />
            事件日志
          </Button>
        }
      />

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
        <div className="flex-1 overflow-auto px-6 py-4">
          {listError && <DeliveryListAlert error={listError} onRetry={refresh} className="mb-3" />}
          <div className="flex min-w-[900px] gap-3">
            {DELIVERY_COLUMNS.filter((col) => col.id !== 'merge_unknown' || grouped.merge_unknown.length > 0).map((col) => (
              <section
                key={col.id}
                data-testid={`board-column-${col.id}`}
                aria-label={col.label}
                className="min-w-[170px] flex-1 space-y-2 rounded-xl bg-surface p-2"
              >
                <header className="flex items-center gap-1.5 px-1 text-xs font-medium text-foreground">
                  <span className={`size-2 rounded-full ${COLUMN_TONE[col.id]}`} />
                  {col.label}
                  <span className="tabular-nums text-muted-foreground">{grouped[col.id].length}</span>
                </header>
                {grouped[col.id].length === 0 ? (
                  <EmptyState variant="list" className="py-4">
                    暂无
                  </EmptyState>
                ) : (
                  grouped[col.id].map((d) => (
                    <button
                      key={d.assignmentId}
                      type="button"
                      data-testid={`delivery-card-${d.assignmentId}`}
                      onClick={() => openDelivery(d.assignmentId)}
                      className="w-full cursor-pointer space-y-2 rounded-xl border border-border bg-card p-3 text-left transition-colors hover:border-input hover:bg-accent"
                    >
                      <div className="line-clamp-3 text-ui font-medium leading-snug text-foreground">
                        <MarkdownContent content={d.title} inline interactiveLinks={false} />
                      </div>
                      {isSubstateDeliveryStatus(d.status) && (
                        <Badge variant={DELIVERY_STATUS_BADGE_VARIANT[d.status]}>{DELIVERY_STATUS_LABEL[d.status]}</Badge>
                      )}
                      <div
                        className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
                        title={d.checkerHandles[0] ? `@${d.authorHandle} 交付，@${d.checkerHandles[0]} 审查` : `@${d.authorHandle} 交付`}
                      >
                        <SeatAvatar handle={d.authorHandle} size={18} />
                        <span className="truncate text-foreground-secondary">{d.authorHandle}</span>
                        {d.checkerHandles[0] && (
                          <>
                            <ArrowRight className="size-3 shrink-0 text-muted-foreground" />
                            <span className="truncate">{d.checkerHandles[0]}</span>
                          </>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
                        {d.reviewRound > 0 && <span className="tabular-nums">第 {d.reviewRound} 轮</span>}
                        {openBlockerCount(d) > 0 && (
                          <Badge variant="warning" className="px-1.5 py-0">
                            阻断 {openBlockerCount(d)}
                          </Badge>
                        )}
                        <span className="ml-auto">{formatRelativeTime(d.updatedAt)}</span>
                      </div>
                    </button>
                  ))
                )}
              </section>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
