import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Clock, Gauge } from 'lucide-react';
import {
  BACKEND_LABEL, formatLocalClock, formatLocalDateTime, type BackendKind, type BackendModelList,
  type BoardSeq, type ModelRef, type QuotaBlockedPayload, type QuotaSnapshot, type TaskId,
} from '@swarmide/shared';
import { Button } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityLine } from '../timeline/ActivityRow';

export function backendHasQuota(backend: BackendKind, quotas: QuotaSnapshot[]): boolean {
  const own = quotas.filter((q) => q.backend === backend);
  if (own.length === 0) return false;
  const hasRemaining = (q: QuotaSnapshot) => q.windows.every((w) => w.status !== 'exhausted');
  return backend === 'codex' && own.length > 1 ? own.some(hasRemaining) : own.every(hasRemaining);
}

export interface QuotaSwitchOption { key: string; label: string; model: ModelRef; }

export function quotaSwitchOptions(blocked: BackendKind, lists: BackendModelList[], quotas: QuotaSnapshot[]): QuotaSwitchOption[] {
  const out: QuotaSwitchOption[] = [];
  for (const list of lists) {
    if (list.backend === blocked || !backendHasQuota(list.backend, quotas) || list.models.length === 0) continue;
    const m = list.models.find((x) => x.isDefault) ?? list.models[0]!;
    out.push({ key: `${list.backend}:${m.modelId}`, label: `${BACKEND_LABEL[list.backend]} · ${m.label}`, model: { backend: list.backend, modelId: m.modelId, effort: null } });
  }
  return out;
}

export function QuotaBlockedCard({ taskId, gateSeq, payload, inDock = false }: { taskId: TaskId; gateSeq: BoardSeq; payload: QuotaBlockedPayload; inDock?: boolean }) {
  const { setSeatModel, waitForQuotaReset } = useSwarmActions();
  const { client, quotas } = useShallowSwarm((s) => ({ client: s.client, quotas: s.quotas }));
  const [lists, setLists] = useState<BackendModelList[]>([]);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const lockRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const resolved = payload.status === 'resolved';

  useEffect(() => {
    if (resolved || !client) return;
    let alive = true;
    void client.call('models/list', {}).then((l) => alive && setLists(l)).catch(() => undefined);
    return () => { alive = false; };
  }, [client, resolved]);

  const options = useMemo(() => quotaSwitchOptions(payload.backend, lists, quotas), [payload.backend, lists, quotas]);

  const run = async (key: string, action: () => Promise<void>) => {
    if (lockRef.current) return;
    lockRef.current = true; setSubmitting(key); setError(null);
    try { await action(); }
    catch (err) { lockRef.current = false; setSubmitting(null); setError(err instanceof Error ? err.message : String(err)); }
  };

  if (resolved) {
    return (
      <ActivityLine
        data-testid="quota-receipt"
        icon={<CheckCircle2 className="text-muted-foreground" />}
        label={<><span className="text-foreground/85">额度受阻已处理</span>{payload.resolution && <><span className="mx-1.5 text-muted-foreground/60">·</span><MarkdownContent content={payload.resolution} inline /></>}</>}
      />
    );
  }

  const waitLabel = payload.resetsAt !== null ? `等待重置（本地时间 ${formatLocalClock(payload.resetsAt)}）` : '等待额度恢复';
  const resetText = payload.resetsAt !== null ? `预计 ${formatLocalDateTime(payload.resetsAt)} 恢复` : '恢复时间未知';

  return (
    <div className={inDock ? 'space-y-2.5' : 'space-y-2.5 rounded-xl border border-border bg-card p-3.5 shadow-xs'}>
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-warning/15 text-warning-subtle-foreground"><Gauge className="size-3.5" /></span>
        <div className="min-w-0">
          <div className="truncate text-ui font-semibold text-foreground">@{payload.seatHandle} 的 {BACKEND_LABEL[payload.backend] ?? payload.backend} 额度已用完</div>
          <div className="truncate text-xs text-muted-foreground">{resetText}。选一个办法继续：</div>
        </div>
      </div>
      {payload.reason?.trim() && <div className="text-xs text-muted-foreground"><MarkdownContent content={payload.reason} compact preserveLineBreaks /></div>}
      {error && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {options.map((opt) => (
          <Button key={opt.key} type="button" size="sm" disabled={submitting !== null} onClick={() => void run(opt.key, () => setSeatModel(payload.seatId, opt.model))}>
            {submitting === opt.key ? '处理中…' : `换成 ${opt.label}`}
          </Button>
        ))}
        {options.length === 0 && <span className="text-xs text-muted-foreground">暂时没有读到其他有额度的后端，可等待恢复，或在职位设置里手动换模型。</span>}
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => void run('wait', () => waitForQuotaReset(taskId, gateSeq))}>
          <Clock className="size-3" />{submitting === 'wait' ? '处理中…' : waitLabel}
        </Button>
      </div>
    </div>
  );
}
