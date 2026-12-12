import { useRef, useState } from 'react';
import { AlertOctagon, CheckCircle2, FileCode2 } from 'lucide-react';
import type { BoardSeq, ReviewEscalationDecision, ReviewEscalationPayload, TaskId } from '@swarmide/shared';
import { Button, FeedbackLine, FieldLabel } from '@/components/ui';
import { ActivityDisclosure } from '../timeline/ActivityRow';
import { useSwarmActions } from '../../store/SwarmContext';
import { MarkdownContent } from '../MarkdownContent';
import { errorMessage } from '../shared';
import { DecisionCardHeader, CardShell, ReceiptDot } from './cardPrimitives';

function EscalationItems({ payload, compact }: { payload: ReviewEscalationPayload; compact?: boolean }) {
  return (
    <>
      <div className={compact ? 'space-y-2' : 'divide-y divide-border rounded-lg border border-border bg-surface text-xs'}>
        {payload.blockers.map((b, idx) => (
          <div key={idx} className={compact ? 'space-y-0.5 text-foreground' : 'space-y-0.5 px-3 py-2'}>
            <div
              className={
                compact
                  ? 'font-mono text-destructive-subtle-foreground'
                  : 'flex items-center gap-1.5 font-mono text-xs font-medium text-destructive-subtle-foreground'
              }
            >
              {!compact && <FileCode2 className="size-3 shrink-0" />}
              <span className={compact ? undefined : 'truncate'}>
                {b.file}
                {b.line !== null ? `:${b.line}` : ''}
              </span>
            </div>
            <div className="text-foreground">
              <MarkdownContent content={b.why} compact preserveLineBreaks />
            </div>
            {b.repro && (
              <div className="break-words text-2xs text-muted-foreground">
                <span className="font-medium">复现：</span>
                <MarkdownContent content={b.repro} inline />
              </div>
            )}
          </div>
        ))}
      </div>
      {payload.suggestions.length > 0 && (
        <div
          className={
            compact
              ? 'space-y-1 border-t border-border pt-1.5'
              : 'space-y-1 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-foreground'
          }
        >
          <FieldLabel>{compact ? '改进建议' : '审查建议'}</FieldLabel>
          <ul className="list-disc space-y-0.5 pl-4 text-foreground">
            {payload.suggestions.map((s, i) => (
              <li key={i}>
                <MarkdownContent content={s} compact preserveLineBreaks />
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

export function ReviewEscalationCard({
  taskId,
  gateSeq,
  payload,
  inDock = false,
}: {
  taskId: TaskId;
  gateSeq: BoardSeq;
  payload: ReviewEscalationPayload;
  inDock?: boolean;
}) {
  const { decideReviewEscalation } = useSwarmActions();
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [submitting, setSubmitting] = useState<ReviewEscalationDecision | null>(null);
  const lockRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  const resolution = payload.status === 'resolved' || payload.resolution ? (payload.resolution ?? '已裁决') : null;
  const decide = async (decision: ReviewEscalationDecision) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSubmitting(decision);
    setError(null);
    try {
      await decideReviewEscalation(taskId, gateSeq, decision);
    } catch (err) {
      lockRef.current = false;
      setSubmitting(null);
      setError(errorMessage(err));
    }
  };

  if (resolution) {
    return (
      <ActivityDisclosure
        open={receiptOpen}
        onOpenChange={setReceiptOpen}
        icon={<CheckCircle2 className="text-muted-foreground" />}
        label={
          <>
            <span className="text-foreground-secondary">派工单已由你决定</span>
            <ReceiptDot />
            <MarkdownContent content={resolution} inline interactiveLinks={false} />
          </>
        }
        meta={
          <span className="text-2xs tabular-nums text-muted-foreground">
            第 {payload.round} 轮 · {payload.blockers.length} 条阻断
          </span>
        }
      >
        <EscalationItems payload={payload} compact />
      </ActivityDisclosure>
    );
  }

  return (
    <CardShell inDock={inDock}>
      <DecisionCardHeader
        icon={<AlertOctagon className="size-3.5" />}
        tone="destructive"
        pending={!inDock}
        title={`需要你决定（第 ${payload.round} 轮 · ${payload.blockers.length} 条阻断）`}
        description={`作者 @${payload.authorHandle} · 审查 @${payload.checkerHandle}`}
      />
      <EscalationItems payload={payload} />
      <FeedbackLine text={error} />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={submitting !== null} onClick={() => void decide('cancel')}>
          {submitting === 'cancel' ? '处理中…' : '取消这项派工'}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => void decide('waive')}>
          {submitting === 'waive' ? '处理中…' : '豁免并接受'}
        </Button>
        <Button type="button" size="sm" disabled={submitting !== null} onClick={() => void decide('reopen')}>
          {submitting === 'reopen' ? '处理中…' : '退回继续修复'}
        </Button>
      </div>
    </CardShell>
  );
}
