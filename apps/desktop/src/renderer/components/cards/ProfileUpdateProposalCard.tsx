import { useRef, useState } from 'react';
import { CheckCircle2, RefreshCw, Sparkles, XCircle } from 'lucide-react';
import { PROFILE_CLAIM_KIND_LABEL, type BoardSeq, type ProfileUpdateDiffLine, type ProfileUpdateProposalPayload, type TaskId } from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { MarkdownContent } from '../MarkdownContent';
import { useMountedRef } from '../shared';
import { ActivityDisclosure } from '../timeline/ActivityRow';
import { CardIconBadge, CardShell, ReceiptDot } from './cardPrimitives';
import { DIFF_OP_LABEL, errorText, formatDiffStatus, isRpcConflict } from './talentShared';
import { useAuthoritativeTalentGate } from './useAuthoritativeTalentGate';

function DiffLines({ diff }: { diff: ProfileUpdateDiffLine[] }) {
  return (
    <div className="divide-y divide-border rounded-lg border border-border bg-muted/30 text-xs">
      {diff.map((line, idx) => {
        const status = formatDiffStatus(line);
        return (
          <div key={`${line.op}-${line.kind}-${idx}`} data-testid="profile-proposal-diff-line" className="flex flex-wrap items-start gap-1.5 px-3 py-1.5">
            <Badge variant={line.op === 'archive' ? 'muted' : 'outline'} className="mt-0.5 shrink-0">{DIFF_OP_LABEL[line.op]}</Badge>
            <Badge variant="secondary" className="mt-0.5 shrink-0">{PROFILE_CLAIM_KIND_LABEL[line.kind]}</Badge>
            {status && <Badge variant={status.toStable ? 'warning' : 'muted'} className="mt-0.5 shrink-0">{status.label}</Badge>}
            <div className="min-w-0 flex-1 pt-0.5 text-foreground">
              {line.before && line.after && line.before !== line.after ? (
                <span><span className="text-muted-foreground line-through">{line.before}</span><span className="mx-1 text-muted-foreground">→</span><span>{line.after}</span></span>
              ) : line.op === 'archive' ? (
                <span className="text-muted-foreground line-through">{line.before ?? line.after ?? ''}</span>
              ) : (
                <span>{line.after ?? line.before ?? ''}</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function ProfileUpdateProposalCard({ taskId, gateSeq, payload: boardPayload }: { taskId: TaskId; gateSeq: BoardSeq; payload: ProfileUpdateProposalPayload }) {
  const { decideProfileProposal, refreshActiveSnapshot } = useSwarmActions();
  const { payload, refetch, applyResolved } = useAuthoritativeTalentGate(taskId, gateSeq, boardPayload);
  const [submitting, setSubmitting] = useState<'approve' | 'reject' | null>(null);
  const [error, setError] = useState<{ text: string; conflict: boolean } | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const lockRef = useRef(false);
  const mountedRef = useMountedRef();

  const promotions = payload.diff.filter((d) => d.statusAfter === 'stable' && d.statusBefore !== 'stable').length;
  const evidenceCount = new Set(payload.evidenceRecordIds).size;

  if (payload.status !== 'pending') {
    const approved = payload.status === 'approved';
    return (
      <ActivityDisclosure
        data-testid={`profile-proposal-receipt-${gateSeq}`} open={receiptOpen} onOpenChange={setReceiptOpen}
        icon={approved ? <CheckCircle2 className="text-muted-foreground" /> : <XCircle className="text-muted-foreground" />}
        label={(
          <>
            <span className="text-foreground/85">{approved ? '画像变更已批准' : '画像变更已拒绝'}</span>
            <ReceiptDot /><span className="font-mono">{payload.profileKey}</span>
            <ReceiptDot />{payload.diff.length} 项
            {approved && typeof payload.appliedRev === 'number' && <><ReceiptDot />版本 r{payload.appliedRev}</>}
          </>
        )}
      >
        <div className="text-muted-foreground"><MarkdownContent content={payload.rationale} compact preserveLineBreaks /></div>
        <DiffLines diff={payload.diff} />
      </ActivityDisclosure>
    );
  }

  const decide = async (decision: 'approve' | 'reject') => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSubmitting(decision);
    setError(null);
    try {
      const res = await decideProfileProposal({ taskId, gateSeq, decision });
      applyResolved({
        ...payload, status: res.decision === 'approve' ? 'approved' : 'rejected', decidedAt: Date.now(),
        ...(typeof res.rev === 'number' ? { appliedRev: res.rev } : {}),
      });
    } catch (err) {
      const conflict = isRpcConflict(err);
      if (conflict) {
        await refreshActiveSnapshot().catch(() => {});
        await refetch().catch(() => false);
      }
      if (!mountedRef.current) return;
      setError({ conflict, text: conflict ? `${errorText(err)}。画像在提议之后已有新版本，可拒绝后让主控基于最新画像重新提议。` : errorText(err) });
    } finally {
      if (mountedRef.current) {
        lockRef.current = false;
        setSubmitting(null);
      }
    }
  };

  return (
    <CardShell data-testid={`profile-proposal-card-${gateSeq}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CardIconBadge tone="info"><Sparkles className="size-3.5" /></CardIconBadge>
          <span className="text-ui font-semibold text-foreground">模型画像变更审批</span>
          <span className="truncate font-mono text-2xs text-muted-foreground">{payload.profileKey}</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-2xs tabular-nums text-muted-foreground">
          {promotions > 0 && <Badge variant="warning">{promotions} 项晋升稳定画像</Badge>}
          <span>{payload.diff.length} 项变更 · 关联 {evidenceCount} 条实测证据</span>
        </div>
      </div>

      <div className="text-xs text-muted-foreground"><MarkdownContent content={payload.rationale} compact preserveLineBreaks /></div>
      <DiffLines diff={payload.diff} />

      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-2xs text-destructive-subtle-foreground">
          {error.conflict && <RefreshCw className="mt-0.5 size-3 shrink-0" />}<span>{error.text}</span>
        </p>
      )}
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => void decide('reject')}>
          {submitting === 'reject' ? '处理中…' : '拒绝'}
        </Button>
        <Button type="button" size="sm" disabled={submitting !== null} onClick={() => void decide('approve')}>
          {submitting === 'approve' ? '应用中…' : promotions > 0 ? '批准并晋升' : '批准变更'}
        </Button>
      </div>
    </CardShell>
  );
}
