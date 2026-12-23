import { useState } from 'react';
import { Hash } from 'lucide-react';
import { BACKEND_LABEL, type BoardEventKind } from '@swarmide/shared';
import { Badge, Button, Card, EmptyState } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { MarkdownContent } from './MarkdownContent';
import { BackendIcon, SeatAvatar, formatModelShortName } from '../lib/avatars';

const KIND_LABELS: Record<BoardEventKind, string> = {
  user_message: '用户',
  agent_message: '发言',
  handoff: '交接',
  review_request: '提审',
  review_verdict: '审查结论',
  gate: '决策门禁',
  system: '系统',
};

export function BoardEventLog() {
  const { jumpToSeq } = useSwarmActions();
  const { snapshot, boardEvents, highlightedSeq } = useShallowSwarm((s) => ({
    snapshot: s.snapshot,
    boardEvents: s.boardEvents,
    highlightedSeq: s.highlightedSeq,
  }));
  const [kindFilter, setKindFilter] = useState<BoardEventKind | 'all'>('all');
  if (!snapshot) return <EmptyState variant="page">暂无任务看板</EmptyState>;

  const seatMap = new Map(snapshot.seats.map((s) => [s.id, s]));
  const filtered = kindFilter === 'all' ? boardEvents : boardEvents.filter((e) => e.kind === kindFilter);

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <div className="mx-auto flex w-full max-w-[828px] items-center justify-between gap-2 px-6 pt-3 pb-1">
        <div className="flex flex-wrap items-center gap-1.5">
          {(['all', 'user_message', 'agent_message', 'review_verdict', 'gate', 'system'] as const).map((k) => (
            <Button
              key={k}
              type="button"
              variant="ghost"
              aria-pressed={kindFilter === k}
              size="sm"
              onClick={() => setKindFilter(k)}
              className={cn(
                'h-7 px-2.5 text-xs font-normal text-muted-foreground',
                kindFilter === k && 'bg-accent font-medium text-foreground',
              )}
            >
              {k === 'all' ? `全部 (${boardEvents.length})` : KIND_LABELS[k]}
            </Button>
          ))}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-6 pt-2 pb-4">
        <div className="mx-auto max-w-[780px] space-y-2.5">
          {filtered.length === 0 && <EmptyState>当前筛选下暂无看板消息</EmptyState>}
          {filtered.map((ev) => {
            const rawHandle =
              ev.from.kind === 'user'
                ? '用户'
                : ev.from.kind === 'kernel'
                  ? '系统'
                  : (ev.fromSnapshot?.handle ?? seatMap.get(ev.from.seatId)?.handle ?? '成员');
            const senderHandle = rawHandle === '主理' ? '主控' : rawHandle;
            const recipients = ev.to.map((sid) => `@${seatMap.get(sid)?.handle ?? sid}`).join(' ');
            return (
              <Card
                key={ev.seq}
                id={`board-seq-${ev.seq}`}
                className={`gap-2 border-transparent bg-transparent p-3 shadow-none transition-colors ${highlightedSeq === ev.seq ? 'seq-highlight border-warning-line' : 'hover:bg-accent'}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void jumpToSeq(snapshot.task.id, ev.seq, 'board')}
                      className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm bg-muted px-1.5 py-0.5 font-mono text-2xs font-semibold text-foreground transition-colors hover:bg-accent"
                    >
                      <Hash className="size-2.5" />
                      {ev.seq}
                    </button>
                    <Badge variant="outline" className="rounded-sm border-transparent bg-muted text-muted-foreground">
                      {KIND_LABELS[ev.kind]}
                    </Badge>
                    {ev.from.kind === 'seat' && <SeatAvatar handle={senderHandle} size={18} />}
                    <span className="truncate text-ui font-semibold text-foreground">{senderHandle}</span>
                    {ev.fromSnapshot && (
                      <span className="hidden items-center gap-1 text-2xs text-muted-foreground sm:inline-flex">
                        <BackendIcon backend={ev.fromSnapshot.backend} size={11} />
                        {formatModelShortName(ev.fromSnapshot.modelId)} · {BACKEND_LABEL[ev.fromSnapshot.backend]}
                      </span>
                    )}
                    {recipients && <span className="truncate text-xs text-info-subtle-foreground">→ {recipients}</span>}
                  </div>
                  <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                    {new Date(ev.createdAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}
                  </span>
                </div>
                <div className="max-h-[320px] overflow-y-auto text-ui leading-relaxed text-foreground">
                  <MarkdownContent content={ev.body} className="!text-ui" />
                </div>
                {ev.refs.length > 0 && (
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <span className="text-2xs text-muted-foreground">引用：</span>
                    {ev.refs.map((refSeq) => (
                      <button
                        key={refSeq}
                        type="button"
                        onClick={() => void jumpToSeq(snapshot.task.id, refSeq, 'board')}
                        className="cursor-pointer rounded-sm bg-info-subtle px-1.5 py-0.5 font-mono text-2xs text-info-subtle-foreground transition-colors hover:bg-info-subtle"
                      >
                        #{refSeq}
                      </button>
                    ))}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      </div>
    </div>
  );
}
