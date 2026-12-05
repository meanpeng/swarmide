import { useState } from 'react';
import { CheckCircle2, Columns2 } from 'lucide-react';
import { BACKEND_LABEL, type BrainstormPayload } from '@swarmide/shared';
import { Badge, Button, Card } from '@/components/ui';
import { useShallowSwarm } from '../useShallowSelector';
import { BackendIcon, SeatAvatar, formatModelShortName } from '../../lib/avatars';
import { MarkdownContent } from '../MarkdownContent';

export function BrainstormCard({ payload }: { payload: BrainstormPayload }) {
  const { client, snapshot } = useShallowSwarm((s) => ({ client: s.client, snapshot: s.snapshot }));
  const [selectedId, setSelectedId] = useState<string | null>(payload.selectedProposalId ?? null);
  const [busy, setBusy] = useState(false);
  const allSubmitted = payload.proposals.every((p) => p.status === 'submitted');

  const handleSelect = async (proposalId: string, title: string, handle: string) => {
    if (!client || !snapshot || busy) return;
    setBusy(true);
    try {
      setSelectedId(proposalId);
      await client.call('composer/send', {
        taskId: snapshot.task.id,
        text: `我选定头脑风暴方案「${title}」（来自 ${handle}），请主控按此方向推进落地。`,
        mentions: [], focusSeatId: null, clientMessageId: `bs-pick-${proposalId}-${Date.now()}`,
      });
    } finally { setBusy(false); }
  };

  return (
    <Card className="rounded-xl bg-card p-3.5 shadow-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-info/10 text-info-subtle-foreground"><Columns2 className="size-4" /></span>
          <div>
            <div className="text-ui font-semibold text-foreground">头脑风暴方案对比</div>
            <div className="text-xs text-muted-foreground"><MarkdownContent content={payload.topic} inline /></div>
          </div>
        </div>
        <Badge variant="outline">{selectedId ? '已选定方案' : allSubmitted ? '全部已交稿' : '收集中…'}</Badge>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {payload.proposals.map((item) => {
          const isChosen = selectedId === item.id;
          return (
            <div key={item.id} className={`flex flex-col justify-between gap-3 rounded-xl border p-3.5 transition-colors ${isChosen ? 'border-info bg-info/5' : 'border-border bg-card'}`}>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-1.5"><SeatAvatar handle={item.handle} size={20} /><span className="truncate text-xs font-semibold text-foreground">{item.handle}</span></div>
                  <span className="inline-flex shrink-0 items-center gap-1 text-2xs text-muted-foreground"><BackendIcon backend={item.backend} size={11} />{formatModelShortName(item.modelId)} · {BACKEND_LABEL[item.backend]}</span>
                </div>
                <div className="text-ui font-semibold leading-snug text-foreground"><MarkdownContent content={item.title} inline /></div>
                <div className="text-xs text-muted-foreground"><MarkdownContent content={item.summary} compact preserveLineBreaks /></div>
                {item.pros.length > 0 && (
                  <div className="space-y-1 pt-0.5">
                    <div className="text-2xs font-medium text-success-subtle-foreground">优势</div>
                    <ul className="list-disc space-y-0.5 pl-4 text-xs text-foreground">{item.pros.map((pro, i) => <li key={i}><MarkdownContent content={pro} compact preserveLineBreaks /></li>)}</ul>
                  </div>
                )}
                {item.tradeoffs.length > 0 && (
                  <div className="space-y-1">
                    <div className="text-2xs font-medium text-warning-subtle-foreground">权衡</div>
                    <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">{item.tradeoffs.map((t, i) => <li key={i}><MarkdownContent content={t} compact preserveLineBreaks /></li>)}</ul>
                  </div>
                )}
              </div>
              <div className="flex justify-end pt-1">
                {isChosen ? (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-info-subtle-foreground"><CheckCircle2 className="size-3.5" />已选定</span>
                ) : (
                  <Button type="button" variant="outline" size="sm" disabled={!allSubmitted || busy || selectedId !== null} onClick={() => void handleSelect(item.id, item.title, item.handle)}>选定此方案</Button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
