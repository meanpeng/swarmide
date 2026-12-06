import { useState } from 'react';
import { Loader2, Undo2 } from 'lucide-react';
import { ROLE_CATEGORY_LABEL, type FieldRecord, type FieldRecordId } from '@swarmide/shared';
import { Badge, Button, Card } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { SeatAvatar, formatEffortLabel } from '../../lib/avatars';
import { MarkdownContent } from '../MarkdownContent';
import {
  ATTRIBUTION_LABEL, CONFOUNDER_LABEL, RECORD_STATUS_LABEL, errorText, isReadonlyRosterRecord, recordMetricPills, recordStatusOf,
} from './talentShared';

function FieldRecordItem({ rec, modelName, compact }: { rec: FieldRecord; modelName?: string; compact?: boolean }) {
  const { revokeFieldRecords } = useSwarmActions();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [localRevoked, setLocalRevoked] = useState(false);
  const status = localRevoked ? 'revoked' : recordStatusOf(rec);
  const readonly = isReadonlyRosterRecord(rec);
  const pills = recordMetricPills(rec);

  const revoke = async () => {
    if (busy || status !== 'confirmed' || readonly) return;
    setBusy(true);
    setError(null);
    try {
      const res = await revokeFieldRecords({ recordIds: [rec.id as FieldRecordId], reason: '用户在人才库撤销实测记录' });
      if (res.revoked.some((r) => r.id === rec.id)) setLocalRevoked(true);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card data-testid={`field-record-item-${rec.id}`} data-status={status} data-readonly={readonly ? 'true' : undefined} className={cn('gap-1.5 rounded-xl shadow-none', compact ? 'p-3' : 'p-3.5')}>
      <div className="flex items-start justify-between gap-2 text-xs">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <SeatAvatar handle={rec.seatHandle} size={18} />
          {modelName && <span className="font-semibold text-foreground">{modelName}</span>}
          <span className="text-muted-foreground">曾任 @{rec.seatHandle}</span>
          {rec.roleCategory && <Badge variant="muted">{ROLE_CATEGORY_LABEL[rec.roleCategory]}</Badge>}
          {rec.effort && formatEffortLabel(rec.effort) && <Badge variant="outline">{formatEffortLabel(rec.effort)}</Badge>}
          {readonly
            ? <Badge variant="muted">roster.md 手写记录</Badge>
            : <Badge variant={rec.evaluator === 'user' ? 'info' : 'secondary'}>{rec.evaluator === 'user' ? '用户评价' : '主控评价'}</Badge>}
          {rec.attributionQuality && rec.attributionQuality !== 'clean' && <Badge variant="warning">{ATTRIBUTION_LABEL[rec.attributionQuality]}</Badge>}
          {(rec.confounders ?? []).map((c) => <Badge key={c} variant="outline">排除：{CONFOUNDER_LABEL[c]}</Badge>)}
          {status !== 'confirmed' && <Badge variant="muted">{RECORD_STATUS_LABEL[status]}</Badge>}
        </div>
        {readonly ? (
          <span data-testid={`field-record-readonly-${rec.id}`} className="shrink-0 text-2xs text-muted-foreground" title="不在数据库中，如需删除请直接编辑 roster.md">只读</span>
        ) : status === 'confirmed' ? (
          <Button
            type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void revoke()}
            data-testid={`field-record-revoke-${rec.id}`} className="h-6 shrink-0 px-2 text-2xs text-muted-foreground hover:text-foreground"
          >
            {busy ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}{busy ? '撤销中…' : '撤销'}
          </Button>
        ) : null}
      </div>
      <div className={cn('text-ui text-foreground', status === 'revoked' && 'text-muted-foreground line-through decoration-muted-foreground/50')}>
        <MarkdownContent content={rec.summary} compact preserveLineBreaks />
      </div>
      {(pills.length > 0 || rec.profileKey || rec.taskLabel) && (
        <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-2xs tabular-nums text-muted-foreground">
          {pills.map((p) => <span key={p}>{p}</span>)}
          {rec.profileKey && !modelName && <span className="font-mono">{rec.profileKey}</span>}
          {rec.taskLabel && <span>{rec.taskLabel}</span>}
        </div>
      )}
      {error && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{error}</p>}
    </Card>
  );
}

/** L1 实测记录列表：展示归属质量、排除标签、客观指标与评价来源，已确认记录可一键撤销。 */
export function FieldRecordList({ records, modelNameOf, compact, emptyText = '暂无已确认的实测记录' }: {
  records: FieldRecord[];
  modelNameOf?: (rec: FieldRecord) => string | undefined;
  compact?: boolean;
  emptyText?: string;
}) {
  if (!records.length) {
    return <div className="rounded-xl border border-dashed border-border py-6 text-center text-ui text-muted-foreground">{emptyText}</div>;
  }
  return (
    <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
      {records.map((rec) => <FieldRecordItem key={rec.id} rec={rec} modelName={modelNameOf?.(rec)} compact={compact} />)}
    </div>
  );
}
