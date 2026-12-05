import { useRef, useState } from 'react';
import { AlertOctagon, CheckCircle2, FileCode2 } from 'lucide-react';
import type { BoardSeq, ReviewEscalationDecision, ReviewEscalationPayload, TaskId } from '@swarmide/shared';
import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { ActivityButton, ActivityDetails } from '../timeline/ActivityRow';
import { useSwarmActions } from '../../store/SwarmContext';
import { MarkdownContent } from '../MarkdownContent';

export function ReviewEscalationCard({
  taskId, gateSeq, payload, inDock = false,
}: { taskId: TaskId; gateSeq: BoardSeq; payload: ReviewEscalationPayload; inDock?: boolean }) {
  const { decideReviewEscalation } = useSwarmActions();
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [submitting, setSubmitting] = useState<ReviewEscalationDecision | null>(null);
  const lockRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const resolution = payload.status === 'resolved' || payload.resolution ? payload.resolution ?? '已裁决' : null;
  const decide = async (decision: ReviewEscalationDecision) => {
    if (lockRef.current) return;
    lockRef.current = true; setSubmitting(decision); setError(null);
    try { await decideReviewEscalation(taskId, gateSeq, decision); }
    catch (err) { lockRef.current = false; setSubmitting(null); setError(err instanceof Error ? err.message : String(err)); }
  };

  if (resolution) {
    return (
      <Collapsible open={receiptOpen} onOpenChange={setReceiptOpen}>
        <CollapsibleTrigger asChild>
          <ActivityButton
            icon={<CheckCircle2 className="text-muted-foreground" />}
            label={<><span className="text-foreground/85">审查升级已裁决</span><span className="mx-1.5 text-muted-foreground/60">·</span><MarkdownContent content={resolution} inline interactiveLinks={false} /></>}
            meta={<span className="text-2xs tabular-nums text-muted-foreground">第 {payload.round} 轮 · {payload.blockers.length} 条阻断</span>}
            expandable open={receiptOpen}
          />
        </CollapsibleTrigger>
        <CollapsibleContent asChild>
          <ActivityDetails className="space-y-2 py-1 text-xs">
            {payload.blockers.map((b, idx) => (
              <div key={idx} className="space-y-0.5 text-foreground">
                <div className="font-mono text-destructive-subtle-foreground">{b.file}{b.line !== null ? `:${b.line}` : ''}</div>
                <MarkdownContent content={b.why} compact preserveLineBreaks />
                {b.repro && <div className="text-2xs text-muted-foreground"><span className="font-medium">复现：</span><MarkdownContent content={b.repro} inline /></div>}
              </div>
            ))}
            {payload.suggestions.length > 0 && (
              <div className="space-y-1 border-t border-border pt-1.5">
                <div className="text-2xs font-medium text-muted-foreground">改进建议</div>
                <ul className="list-disc space-y-0.5 pl-4 text-foreground">
                  {payload.suggestions.map((s, i) => <li key={i}><MarkdownContent content={s} compact preserveLineBreaks /></li>)}
                </ul>
              </div>
            )}
          </ActivityDetails>
        </CollapsibleContent>
      </Collapsible>
    );
  }

  return (
    <div className={inDock ? 'space-y-2.5' : 'space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs'}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-destructive/10 text-destructive-subtle-foreground"><AlertOctagon className="size-3.5" /></span>
        <div className="min-w-0">
          <div className="truncate text-ui font-semibold text-foreground">审查升级决策（第 {payload.round} 轮 · {payload.blockers.length} 条阻断）</div>
          <div className="truncate text-xs text-muted-foreground">作者 @{payload.authorHandle} · 审查 @{payload.checkerHandle}</div>
        </div>
      </div>

      <div className="divide-y divide-border rounded-lg border border-border bg-muted/30 text-xs">
        {payload.blockers.map((b, idx) => (
          <div key={idx} className="space-y-0.5 px-3 py-2">
            <div className="flex items-center gap-1.5 font-mono text-xs font-medium text-destructive-subtle-foreground">
              <FileCode2 className="size-3 shrink-0" /><span className="truncate">{b.file}{b.line !== null ? `:${b.line}` : ''}</span>
            </div>
            <div className="text-foreground"><MarkdownContent content={b.why} compact preserveLineBreaks /></div>
            {b.repro && <div className="break-words text-2xs text-muted-foreground"><span className="font-medium">复现：</span><MarkdownContent content={b.repro} inline /></div>}
          </div>
        ))}
      </div>

      {payload.suggestions.length > 0 && (
        <div className="space-y-1 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs text-foreground">
          <div className="text-2xs font-medium text-muted-foreground">审查建议</div>
          <ul className="list-disc space-y-0.5 pl-4">{payload.suggestions.map((s, i) => <li key={i}><MarkdownContent content={s} compact preserveLineBreaks /></li>)}</ul>
        </div>
      )}

      {error && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{error}</p>}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => void decide('waive')}>{submitting === 'waive' ? '处理中…' : '豁免并接受'}</Button>
        <Button type="button" size="sm" disabled={submitting !== null} onClick={() => void decide('reopen')}>{submitting === 'reopen' ? '处理中…' : '退回继续修复'}</Button>
      </div>
    </div>
  );
}
