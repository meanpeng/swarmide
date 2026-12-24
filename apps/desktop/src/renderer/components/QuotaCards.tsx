import { BACKEND_LABEL, type BackendKind, type QuotaSnapshot } from '@swarmide/shared';
import { Badge, Card, CardContent, CardHeader, Progress } from '@/components/ui';
import { BackendIcon } from '../lib/avatars';
import { formatQuotaRemaining, formatQuotaStaleness, formatQuotaWindowLabel, formatResetTime } from '../lib/metricsFormat';

const QUOTA_BACKENDS: readonly BackendKind[] = ['codex', 'antigravity', 'claude-code'];

const EMPTY_HINT: Record<BackendKind, string> = {
  'claude-code': 'Claude Code 不提供主动查询，额度会在首轮对话后由 CLI 推送',
  codex: '暂未取到额度，可稍后刷新',
  antigravity: '暂未取到额度，可稍后刷新',
};

function groupQuotasByBackend(quotas: QuotaSnapshot[]) {
  return QUOTA_BACKENDS.map((backend) => ({ backend, pools: quotas.filter((q) => q.backend === backend) }));
}

const STATUS_STYLE = {
  exhausted: { bar: 'bg-destructive', text: 'text-destructive-subtle-foreground' },
  warning: { bar: 'bg-warning', text: 'text-warning-subtle-foreground' },
  ok: { bar: 'bg-muted-foreground', text: 'text-foreground' },
} as const;

function Pool({ q, showGroup }: { q: QuotaSnapshot; showGroup: boolean }) {
  const stale = formatQuotaStaleness(q.fetchedAt);
  return (
    <div className="space-y-2">
      {showGroup && q.group && (
        <div className="flex items-center gap-1.5">
          <span className="truncate text-xs font-medium text-muted-foreground" title={q.group}>
            {q.group}
          </span>
          {q.current && <Badge variant="info">当前</Badge>}
        </div>
      )}
      {stale && <div className="text-xs text-warning-subtle-foreground">{stale}</div>}
      {q.windows.length === 0 ? (
        <div className="text-xs text-muted-foreground">额度未知</div>
      ) : (
        q.windows.map((w) => {
          const usedPct =
            q.provenance !== 'unknown' && w.usedFraction !== null ? Math.max(0, Math.min(100, Math.round(w.usedFraction * 100))) : null;
          const st = STATUS_STYLE[w.status as keyof typeof STATUS_STYLE] ?? STATUS_STYLE.ok;
          return (
            <div key={w.name} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="text-muted-foreground">{formatQuotaWindowLabel(w)}</span>
                <span className={`font-medium tabular-nums ${st.text}`}>{formatQuotaRemaining(w, q.provenance)}</span>
              </div>
              <Progress value={usedPct !== null ? 100 - usedPct : 0} className="h-1 bg-border" indicatorClassName={st.bar} />
              <div className="text-xs text-muted-foreground">{formatResetTime(w.resetsAt)}</div>
            </div>
          );
        })
      )}
    </div>
  );
}

export function QuotaCards({ quotas }: { quotas: QuotaSnapshot[] }) {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
      {groupQuotasByBackend(quotas).map(({ backend, pools }) => (
        <Card key={backend} data-testid={`quota-card-${backend}`} className="gap-3 rounded-xl border-0 bg-muted shadow-none">
          <CardHeader className="flex-row items-center justify-between gap-2 pb-0">
            <div className="flex min-w-0 items-center gap-2">
              <BackendIcon backend={backend} size={15} />
              <span className="text-ui font-semibold text-foreground">{BACKEND_LABEL[backend]}</span>
            </div>
            <span className="truncate text-xs text-muted-foreground">
              {pools.length > 1 && backend !== 'antigravity'
                ? `${pools.length} 个订阅账号`
                : (pools.find((p) => p.plan)?.plan ?? '订阅账户')}
            </span>
          </CardHeader>
          <CardContent className="pt-0">
            {pools.length === 0 ? (
              <div className="text-xs leading-relaxed text-muted-foreground">{EMPTY_HINT[backend]}</div>
            ) : (
              <div className="space-y-3.5">
                {pools.map((q, i) => (
                  <div key={q.group ?? 'default'} className={i > 0 ? 'border-t border-border pt-3' : ''}>
                    <Pool q={q} showGroup={pools.length > 1 || backend === 'antigravity'} />
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
