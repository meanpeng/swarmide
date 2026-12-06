import { useCallback, useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import {
  BACKEND_LABEL, SUBSCRIPTION_TIERS, subscriptionTierKey,
  type BackendKind, type SubscriptionTier, type SubscriptionTierSettings as TierSettings,
} from '@swarmide/shared';
import { useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { BackendIcon } from '../lib/avatars';

const BACKENDS: BackendKind[] = ['codex', 'antigravity', 'claude-code'];

interface Row { key: string; backend: BackendKind; label: string; plan: string | null }

/** 「订阅档位」：每个后端一项（Codex 多账号按账号各一项），仅作参考信息提供给主控，不影响调度。 */
export function SubscriptionTierSettings() {
  const { pushNotice } = useSwarmActions();
  const client = useSwarmSelector((s) => s.client);
  const quotas = useSwarmSelector((s) => s.quotas);
  const [settings, setSettings] = useState<TierSettings | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    void client.call('subscriptionTiers/get', {}).then((s) => { if (alive) setSettings(s); }).catch(() => alive && setSettings({ tiers: {} }));
    return () => { alive = false; };
  }, [client]);

  const rows: Row[] = [];
  for (const backend of BACKENDS) {
    const pools = quotas.filter((q) => q.backend === backend);
    if (backend === 'codex' && pools.length > 1) {
      for (const q of pools) rows.push({ key: subscriptionTierKey(backend, q.group), backend, label: q.group ?? BACKEND_LABEL[backend], plan: q.plan });
    } else {
      rows.push({ key: backend, backend, label: BACKEND_LABEL[backend], plan: pools.find((q) => q.plan)?.plan ?? null });
    }
  }

  const save = useCallback(async (key: string, value: string) => {
    if (!client || !settings) return;
    const tiers = { ...settings.tiers };
    if (value) tiers[key] = value as SubscriptionTier; else delete tiers[key];
    setBusy(true);
    try {
      setSettings(await client.call('subscriptionTiers/set', { tiers }));
    } catch (err) {
      pushNotice('error', `保存订阅档位失败：${err instanceof Error ? err.message : String(err)}`, null);
    } finally { setBusy(false); }
  }, [client, settings, pushNotice]);

  return (
    <section className="space-y-3" data-testid="settings-subscription-tiers">
      <div>
        <h2 className="text-ui font-semibold text-foreground">订阅档位</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">仅作参考信息，会随 check_resources 提供给主控，不做倍数换算，也不影响调度。保存在本机。</p>
      </div>
      <div className="rounded-xl border border-border bg-card">
        {rows.map((r) => (
          <div key={r.key} className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
            <div className="flex min-w-0 items-center gap-2">
              <BackendIcon backend={r.backend} size={16} />
              <span className="truncate text-sm text-foreground">{r.label}</span>
              {r.plan && <span className="text-xs text-muted-foreground">接口读到：{r.plan}</span>}
            </div>
            <span className="relative shrink-0">
              <select
                value={settings?.tiers[r.key] ?? ''}
                disabled={busy || !settings}
                data-testid={`tier-select-${r.key}`}
                aria-label={`${r.label} 订阅档位`}
                onChange={(e) => void save(r.key, e.target.value)}
                className="h-8 appearance-none rounded-md border border-border bg-background pl-2.5 pr-8 text-xs text-foreground outline-none focus-visible:border-ring/70 focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-60"
              >
                <option value="">未设置</option>
                {SUBSCRIPTION_TIERS.map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
              <ChevronDown aria-hidden className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}
