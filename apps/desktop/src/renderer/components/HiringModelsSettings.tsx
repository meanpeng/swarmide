import { useCallback, useEffect, useState } from 'react';
import { BACKEND_LABEL, type BackendKind, type BackendModelList, type HiringModelSettings } from '@swarmide/shared';
import { Button, Switch } from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { BackendIcon } from '../lib/avatars';

const BACKENDS: BackendKind[] = ['claude-code', 'codex', 'antigravity'];

/** 「招聘可用模型」：按订阅分组勾选模型；未勾选的 modelId 写入黑名单，新出现的模型默认可用。 */
export function HiringModelsSettings() {
  const { pushNotice } = useSwarmActions();
  const client = useSwarmSelector((s) => s.client);
  const [settings, setSettings] = useState<HiringModelSettings | null>(null);
  const [lists, setLists] = useState<BackendModelList[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    void client.call('hiringModels/get', {}).then((s) => { if (alive) setSettings(s); }).catch(() => alive && setSettings({ disabled: {} }));
    void client.call('models/list', {}).then((l) => { if (alive) setLists(l); }).catch(() => alive && setLists([]));
    return () => { alive = false; };
  }, [client]);

  const save = useCallback(async (backend: BackendKind, disabledIds: string[]) => {
    if (!client || !settings) return;
    const disabled = { ...settings.disabled };
    if (disabledIds.length) disabled[backend] = disabledIds; else delete disabled[backend];
    setBusy(true);
    try {
      setSettings(await client.call('hiringModels/set', { disabled }));
    } catch (err) {
      pushNotice('error', `保存招聘可用模型失败：${err instanceof Error ? err.message : String(err)}`, null);
    } finally { setBusy(false); }
  }, [client, settings, pushNotice]);

  return (
    <section className="space-y-3" data-testid="settings-hiring-models">
      <div>
        <h2 className="text-ui font-semibold text-foreground">招聘可用模型</h2>
        <p className="mt-0.5 text-xs text-muted-foreground">主控招聘和换模型时只能使用勾选的模型。你手动新建对话或编辑岗位时仍可选择任意模型；新出现的模型默认勾选。</p>
      </div>
      {BACKENDS.map((backend) => {
        const models = lists?.find((l) => l.backend === backend)?.models ?? [];
        const disabled = new Set(settings?.disabled[backend] ?? []);
        const allIds = models.map((m) => m.modelId);
        // 保留黑名单中已不在列表里的 id，避免临时拉取失败时丢失用户设置
        const stale = [...disabled].filter((id) => !allIds.includes(id));
        const enabledCount = models.filter((m) => !disabled.has(m.modelId)).length;
        return (
          <div key={backend} className="rounded-xl border border-border bg-card" data-testid={`hiring-group-${backend}`}>
            <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
              <div className="flex items-center gap-2">
                <BackendIcon backend={backend} size={16} />
                <span className="text-sm font-semibold text-foreground">{BACKEND_LABEL[backend]}</span>
                <span className="text-xs text-muted-foreground">{enabledCount}/{models.length} 已勾选</span>
              </div>
              <div className="flex gap-1.5">
                <Button type="button" variant="outline" size="sm" disabled={busy || !settings || !models.length} data-testid={`hiring-all-${backend}`} onClick={() => void save(backend, stale)}>全选</Button>
                <Button type="button" variant="outline" size="sm" disabled={busy || !settings || !models.length} data-testid={`hiring-none-${backend}`} onClick={() => void save(backend, [...allIds, ...stale])}>全不选</Button>
              </div>
            </div>
            {models.length === 0 ? (
              <div className="px-4 py-3 text-xs text-muted-foreground">{lists ? '暂无可用模型' : '加载中…'}</div>
            ) : models.map((m) => (
              <div key={m.modelId} className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
                <div className="min-w-0">
                  <div className="truncate text-sm text-foreground">{m.label}</div>
                  <div className="truncate font-mono text-2xs text-muted-foreground">{m.modelId}</div>
                </div>
                <Switch checked={!disabled.has(m.modelId)} disabled={busy || !settings} data-testid={`hiring-model-${backend}-${m.modelId}`} aria-label={`${BACKEND_LABEL[backend]} ${m.label} 招聘可用`}
                  onCheckedChange={(on) => void save(backend, on ? [...disabled].filter((id) => id !== m.modelId) : [...disabled, m.modelId])} />
              </div>
            ))}
          </div>
        );
      })}
    </section>
  );
}
