import { useState } from 'react';
import { BookCheck, CheckCircle2 } from 'lucide-react';
import type { FieldRecord } from '@swarmide/shared';
import { Button, Textarea } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { SeatAvatar } from '../../lib/avatars';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityDisclosure } from '../timeline/ActivityRow';

export function FieldRecordCard({ record, inDock = false }: { record: FieldRecord; inDock?: boolean }) {
  const { confirmFieldRecord } = useSwarmActions();
  const [summary, setSummary] = useState(record.summary);
  const [confirmed, setConfirmed] = useState(record.confirmedByUser);
  const [busy, setBusy] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);

  if (confirmed) {
    return (
      <ActivityDisclosure
        data-testid="field-record-receipt" open={receiptOpen} onOpenChange={setReceiptOpen}
        icon={<CheckCircle2 className="text-muted-foreground" />}
        label={<><span className="text-foreground/85">已写入人才库</span><span className="mx-1.5 text-muted-foreground/60">·</span>@{record.seatHandle}<span className="mx-1.5 text-muted-foreground/60">·</span><MarkdownContent content={summary} inline interactiveLinks={false} /></>}
      >
        <div className="text-foreground"><MarkdownContent content={summary} compact preserveLineBreaks /></div>
      </ActivityDisclosure>
    );
  }

  const m = record.metrics;
  const pills = [
    typeof m.reviewRounds === 'number' && `审查 ${m.reviewRounds} 轮`,
    typeof m.blockersUpheld === 'number' && typeof m.blockersRaised === 'number' && `阻断 ${m.blockersUpheld}/${m.blockersRaised}`,
    typeof m.wallMinutes === 'number' && `${m.wallMinutes} 分钟`,
    typeof m.outputTokens === 'number' && `${m.outputTokens.toLocaleString()} tok`,
  ].filter(Boolean) as string[];

  return (
    <div className={inDock ? 'space-y-2' : 'space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs'}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-success/10 text-success-subtle-foreground"><BookCheck className="size-3.5" /></span>
          <span className="shrink-0 text-ui font-semibold text-foreground">实测记录确认</span>
          <span className="inline-flex items-center gap-1 truncate text-xs text-muted-foreground"><SeatAvatar handle={record.seatHandle} size={15} /><span>@{record.seatHandle}</span></span>
        </div>
        {pills.length > 0 && <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{pills.join(' · ')}</span>}
      </div>
      <Textarea value={summary} onChange={(e) => setSummary(e.target.value)} rows={2} className="rounded-xl text-ui leading-relaxed" />
      <div className="flex justify-end">
        <Button type="button" size="sm" disabled={busy || !summary.trim()} onClick={async () => { setBusy(true); try { await confirmFieldRecord(record.id, summary); setConfirmed(true); } finally { setBusy(false); } }}>
          {busy ? '写入中…' : '确认写入人才库'}
        </Button>
      </div>
    </div>
  );
}
