import { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Gauge } from '@/lib/icons';
import {
  BACKEND_LABEL,
  formatLocalClock,
  formatLocalDateTime,
  type BackendKind,
  type BackendModelList,
  type BoardSeq,
  type ModelRef,
  type QuotaBlockedPayload,
  type QuotaSnapshot,
  type TaskId,
} from '@swarmide/shared';
import { Button, FeedbackLine } from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { MarkdownContent } from '../MarkdownContent';
import { errorMessage } from '../shared';
import { ActivityLine } from '../timeline/ActivityRow';
import { DecisionCardHeader, CardShell, ReceiptDot } from './cardPrimitives';

export function backendHasQuota(backend: BackendKind, quotas: QuotaSnapshot[]): boolean {
  const own = quotas.filter((q) => q.backend === backend);
  if (!own.length) return false;
  const hasRemaining = (q: QuotaSnapshot) => q.windows.every((w) => w.status !== 'exhausted');
  return backend === 'codex' && own.length > 1 ? own.some(hasRemaining) : own.every(hasRemaining);
}

export interface QuotaSwitchOption {
  key: string;
  label: string;
  model: ModelRef;
}

function quotaSwitchOptions(blocked: BackendKind, lists: BackendModelList[], quotas: QuotaSnapshot[]): QuotaSwitchOption[] {
  return lists.flatMap((list) => {
    if (list.backend === blocked || !backendHasQuota(list.backend, quotas) || !list.models.length) return [];
    const m = list.models.find((x) => x.isDefault) ?? list.models[0]!;
    return [
      {
        key: `${list.backend}:${m.modelId}`,
        label: `${BACKEND_LABEL[list.backend]} · ${m.label}`,
        model: { backend: list.backend, modelId: m.modelId, effort: null },
      },
    ];
  });
}

export function QuotaBlockedCard({
  taskId,
  gateSeq,
  payload,
  inDock = false,
}: {
  taskId: TaskId;
  gateSeq: BoardSeq;
  payload: QuotaBlockedPayload;
  inDock?: boolean;
}) {
  const { setSeatModel, waitForQuotaReset, retrySeat } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client, quotas } = useShallowSwarm((s) => ({ client: s.client, quotas: s.quotas }));
  const [lists, setLists] = useState<BackendModelList[]>([]);
  const [submitting, setSubmitting] = useState<string | null>(null);
  const lockRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const resolved = payload.status === 'resolved';

  useEffect(() => {
    if (resolved || !client) return;
    let alive = true;
    void ctl.settings
      .listModels()
      .then((l) => alive && setLists(l))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [client, ctl, resolved]);

  const options = useMemo(() => quotaSwitchOptions(payload.backend, lists, quotas), [payload.backend, lists, quotas]);

  const run = async (key: string, action: () => Promise<void>) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSubmitting(key);
    setError(null);
    try {
      await action();
    } catch (err) {
      lockRef.current = false;
      setSubmitting(null);
      setError(errorMessage(err));
    }
  };

  if (resolved) {
    return (
      <ActivityLine
        data-testid="quota-receipt"
        icon={<CheckCircle2 className="text-muted-foreground" />}
        label={
          <>
            <span className="text-foreground-secondary">额度受阻已处理</span>
            {payload.resolution && (
              <>
                <ReceiptDot />
                <MarkdownContent content={payload.resolution} inline />
              </>
            )}
          </>
        }
      />
    );
  }

  return (
    <CardShell inDock={inDock}>
      <DecisionCardHeader
        icon={<Gauge className="size-3.5" />}
        tone="warning"
        pending={!inDock}
        title={`@${payload.seatHandle} 的 ${BACKEND_LABEL[payload.backend] ?? payload.backend} 额度已用完`}
        description={`${payload.resetsAt !== null ? `预计 ${formatLocalDateTime(payload.resetsAt)} 恢复` : '恢复时间未知'}。选一个办法继续：`}
      />
      {payload.reason?.trim() && (
        <div className="text-xs text-muted-foreground">
          <MarkdownContent content={payload.reason} compact preserveLineBreaks />
        </div>
      )}
      <FeedbackLine text={error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={submitting !== null}
          onClick={() => void run('retry', () => retrySeat(taskId, payload.seatId))}
        >
          {submitting === 'retry' ? '重试中…' : '一键重试'}
        </Button>
        {options.map((opt, i) => (
          <Button
            key={opt.key}
            type="button"
            variant={i === 0 ? 'default' : 'outline'}
            size="sm"
            disabled={submitting !== null}
            onClick={() => void run(opt.key, () => setSeatModel(payload.seatId, opt.model))}
          >
            {submitting === opt.key ? '处理中…' : `换成 ${opt.label}`}
          </Button>
        ))}
        {!options.length && (
          <span className="text-xs text-muted-foreground">暂时没有读到其他有额度的后端，可等待恢复，或在成员设置里手动换模型。</span>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={submitting !== null}
          onClick={() => void run('wait', () => waitForQuotaReset(taskId, gateSeq))}
        >
          {submitting === 'wait'
            ? '处理中…'
            : payload.resetsAt !== null
              ? `等待重置（本地时间 ${formatLocalClock(payload.resetsAt)}）`
              : '等待额度恢复'}
        </Button>
      </div>
    </CardShell>
  );
}
