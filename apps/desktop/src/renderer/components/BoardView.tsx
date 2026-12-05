import { useState } from 'react';
import { ArrowRight, ListTree } from 'lucide-react';
import { Badge, Button } from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { SeatAvatar } from '../lib/avatars';
import { DELIVERY_COLUMNS, DELIVERY_STATUS_LABEL, groupDeliveries, openBlockerCount, useDeliveries } from '../lib/deliveryView';
import { formatRelativeTime } from '../lib/metricsFormat';
import { BoardEventLog } from './BoardEventLog';
import { MarkdownContent } from './MarkdownContent';

const COLUMN_TONE: Record<string, string> = {
  working: 'bg-info', in_review: 'bg-primary', changes_requested: 'bg-warning', accepted: 'bg-success', merged: 'bg-muted-foreground',
};

export function BoardView() {
  const { openDelivery } = useSwarmActions();
  const snapshot = useSwarmSelector((s) => s.snapshot);
  const { deliveries, loaded } = useDeliveries();
  const [mode, setMode] = useState<'delivery' | 'log'>('delivery');
  if (!snapshot) return <div className="flex flex-1 items-center justify-center text-ui text-muted-foreground">暂无任务看板</div>;

  const grouped = groupDeliveries(deliveries);
  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-6 py-2.5">
        <div className="text-ui font-semibold text-foreground">{mode === 'delivery' ? `交付看板 · ${deliveries.length} 项` : '事件日志'}</div>
        <Button type="button" variant={mode === 'log' ? 'default' : 'outline'} size="sm" aria-pressed={mode === 'log'} onClick={() => setMode((m) => (m === 'log' ? 'delivery' : 'log'))}>
          <ListTree className="size-3" />事件日志
        </Button>
      </div>

      {mode === 'log' ? (
        <BoardEventLog />
      ) : deliveries.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 text-center text-ui leading-relaxed text-muted-foreground">
          {loaded ? '还没有成员交付。主控派活后，每一项交付会在这里按进度分列显示。' : '正在读取交付…'}
        </div>
      ) : (
        <div className="flex-1 overflow-auto px-6 py-4">
          <div className="flex min-w-[900px] gap-3">
            {DELIVERY_COLUMNS.map((col) => (
              <section key={col.id} data-testid={`board-column-${col.id}`} aria-label={col.label} className="min-w-[170px] flex-1 space-y-2 rounded-xl bg-muted/50 p-2">
                <header className="flex items-center gap-1.5 px-1 text-xs font-medium text-foreground">
                  <span className={`size-2 rounded-full ${COLUMN_TONE[col.id]}`} />
                  {col.label}
                  <span className="tabular-nums text-muted-foreground">{grouped[col.id].length}</span>
                </header>
                {grouped[col.id].length === 0 ? (
                  <div className="px-1 py-4 text-center text-xs text-muted-foreground/70">暂无</div>
                ) : (
                  grouped[col.id].map((d) => (
                    <button key={d.assignmentId} type="button" data-testid={`delivery-card-${d.assignmentId}`} onClick={() => openDelivery(d.assignmentId)} className="w-full cursor-pointer space-y-2 rounded-xl border border-border bg-card p-3 text-left transition-colors hover:border-input hover:bg-accent/30">
                      <div className="line-clamp-3 text-ui font-medium leading-snug text-foreground"><MarkdownContent content={d.title} inline interactiveLinks={false} /></div>
                      {d.status === 'escalated' && <Badge variant="destructive">{DELIVERY_STATUS_LABEL.escalated}</Badge>}
                      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground" title={d.checkerHandles[0] ? `@${d.authorHandle} 交付，@${d.checkerHandles[0]} 审查` : `@${d.authorHandle} 交付`}>
                        <SeatAvatar handle={d.authorHandle} size={18} />
                        <span className="truncate text-foreground/80">{d.authorHandle}</span>
                        {d.checkerHandles[0] && <><ArrowRight className="size-3 shrink-0 text-muted-foreground/70" /><span className="truncate">{d.checkerHandles[0]}</span></>}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
                        {d.reviewRound > 0 && <span className="tabular-nums">第 {d.reviewRound} 轮</span>}
                        {openBlockerCount(d) > 0 && <Badge variant="warning" className="px-1.5 py-0">阻断 {openBlockerCount(d)}</Badge>}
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
