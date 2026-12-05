import { useState } from 'react';
import { Hash } from 'lucide-react';
import { BACKEND_LABEL, type BoardEventKind } from '@swarmide/shared';
import { Badge, Button, Card } from '@/components/ui';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { MarkdownContent } from './MarkdownContent';
import { BackendIcon, SeatAvatar, formatModelShortName } from '../lib/avatars';

const KIND_LABELS: Record<BoardEventKind, string> = {
  user_message: '用户', agent_message: '发言', handoff: '交接', review_request: '提审',
  review_verdict: '审查结论', approval: '审批', gate: '决策门禁', system: '系统',
};

export function BoardEventLog() {
  const { jumpToSeq } = useSwarmActions();
  const { snapshot, boardEvents, highlightedSeq } = useShallowSwarm((s) => ({
    snapshot: s.snapshot, boardEvents: s.boardEvents, highlightedSeq: s.highlightedSeq,
  }));
  const [kindFilter, setKindFilter] = useState<BoardEventKind | 'all'>('all');
  if (!snapshot) return <div className="flex flex-1 items-center justify-center text-ui text-muted-foreground">暂无任务看板</div>;

  const seatMap = new Map(snapshot.seats.map((s) => [s.id, s]));
  const filtered = kindFilter === 'all' ? boardEvents : boardEvents.filter((e) => e.kind === kindFilter);

  return (
    <div className="flex flex-1 flex-col overflow-hidden bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border bg-muted/30 px-6 py-2.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {(['all', 'user_message', 'agent_message', 'review_verdict', 'gate', 'system'] as const).map((k) => (
            <Button key={k} type="button" variant={kindFilter === k ? 'default' : 'outline'} size="sm" onClick={() => setKindFilter(k)} className="h-6 rounded-full px-2.5 text-xs">
              {k === 'all' ? `全部 (${boardEvents.length})` : KIND_LABELS[k]}
            </Button>
          ))}
        </div>
        <span className="font-mono text-2xs text-muted-foreground">head #{snapshot.headSeq ?? 0}</span>
      </div>

      <div className="flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto max-w-[780px] space-y-2.5">
          {filtered.length === 0 && <div className="py-16 text-center text-ui text-muted-foreground">当前筛选下暂无看板消息</div>}
          {filtered.map((ev) => {
            const rawHandle = ev.from.kind === 'user' ? '用户' : ev.from.kind === 'kernel' ? '系统' : ev.fromSnapshot?.handle ?? seatMap.get(ev.from.seatId)?.handle ?? '职位';
            const senderHandle = rawHandle === '主理' ? '主控' : rawHandle;
            const recipients = ev.to.map((sid) => `@${seatMap.get(sid)?.handle ?? sid}`).join(' ');
            return (
              <Card key={ev.seq} id={`board-seq-${ev.seq}`} className={`gap-2 p-3.5 shadow-none transition-colors ${highlightedSeq === ev.seq ? 'seq-highlight border-warning/50' : 'hover:border-input'}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <button type="button" onClick={() => void jumpToSeq(snapshot.task.id, ev.seq, 'board')} className="inline-flex cursor-pointer items-center gap-0.5 rounded-sm bg-muted px-1.5 py-0.5 font-mono text-2xs font-semibold text-foreground transition-colors hover:bg-accent">
                      <Hash className="size-2.5" />{ev.seq}
                    </button>
                    <Badge variant="outline" className="rounded-sm bg-muted/40 text-muted-foreground">{KIND_LABELS[ev.kind]}</Badge>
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
                      <button key={refSeq} type="button" onClick={() => void jumpToSeq(snapshot.task.id, refSeq, 'board')} className="cursor-pointer rounded-sm bg-info/10 px-1.5 py-0.5 font-mono text-2xs text-info-subtle-foreground transition-colors hover:bg-info/20">#{refSeq}</button>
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
