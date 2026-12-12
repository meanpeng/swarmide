import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, RotateCcw } from 'lucide-react';
import {
  BACKEND_LABEL,
  SUBSCRIPTION_TIERS,
  subscriptionTierKey,
  type BackendKind,
  type BackendModelList,
  type HiringModelSettings,
  type SubscriptionTier,
  type SubscriptionTierSettings as TierSettings,
} from '@swarmide/shared';
import { Badge, Button, Switch, PageSection, SegmentedControl } from '@/components/ui';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { BackendIcon } from '../lib/avatars';
import { COMMAND_DEFS, comboFromEvent, conflictsFor, findConflicts, formatCombo, type CommandId } from '../lib/keybindings';
import { resetBinding, setBinding, setBindingOverrides, useBindings } from '../lib/useKeybindings';
import { THEME_OPTIONS, setThemePreference, useThemePreference } from '../lib/theme';
import { errorMessage, isMacPlatform } from './shared';

const TIER_BACKENDS: BackendKind[] = ['codex', 'antigravity', 'claude-code'];
const HIRING_BACKENDS: BackendKind[] = ['claude-code', 'codex', 'antigravity'];
const titleOf = (id: CommandId) => COMMAND_DEFS.find((d) => d.id === id)?.title ?? id;

/** 「订阅档位」：每个后端一项（Codex 多账号按账号各一项），仅作参考信息提供给主控，不影响调度。 */
export function SubscriptionTierSettings() {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const quotas = useSwarmSelector((s) => s.quotas);
  const [settings, setSettings] = useState<TierSettings | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    void ctl.settings
      .getSubscriptionTiers()
      .then((s) => {
        if (alive) setSettings(s);
      })
      .catch(() => alive && setSettings({ tiers: {} }));
    return () => {
      alive = false;
    };
  }, [client, ctl]);

  const rows = TIER_BACKENDS.flatMap<{ key: string; backend: BackendKind; label: string; plan: string | null }>((backend) => {
    const pools = quotas.filter((q) => q.backend === backend);
    return backend === 'codex' && pools.length > 1
      ? pools.map((q) => ({ key: subscriptionTierKey(backend, q.group), backend, label: q.group ?? BACKEND_LABEL[backend], plan: q.plan }))
      : [{ key: backend, backend, label: BACKEND_LABEL[backend], plan: pools.find((q) => q.plan)?.plan ?? null }];
  });

  const save = useCallback(
    async (key: string, value: string) => {
      if (!client || !settings) return;
      const tiers = { ...settings.tiers };
      if (value) tiers[key] = value as SubscriptionTier;
      else delete tiers[key];
      setBusy(true);
      try {
        setSettings(await ctl.settings.setSubscriptionTiers({ tiers }));
      } catch (err) {
        pushNotice('error', `保存订阅档位失败：${errorMessage(err)}`, null);
      } finally {
        setBusy(false);
      }
    },
    [client, ctl, settings, pushNotice],
  );

  return (
    <PageSection
      title="订阅档位"
      desc="仅作参考信息，会随 check_resources 提供给主控，不做倍数换算，也不影响调度。保存在本机。"
      testId="settings-subscription-tiers"
    >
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
                {SUBSCRIPTION_TIERS.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
              <ChevronDown
                aria-hidden
                className="pointer-events-none absolute right-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
            </span>
          </div>
        ))}
      </div>
    </PageSection>
  );
}

/** 「招聘可用模型」：按订阅分组勾选模型；未勾选的 modelId 写入黑名单，新出现的模型默认可用。 */
export function HiringModelsSettings() {
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [settings, setSettings] = useState<HiringModelSettings | null>(null);
  const [lists, setLists] = useState<BackendModelList[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    void ctl.settings
      .getHiringModels()
      .then((s) => {
        if (alive) setSettings(s);
      })
      .catch(() => alive && setSettings({ disabled: {} }));
    void ctl.settings
      .listModels()
      .then((l) => {
        if (alive) setLists(l);
      })
      .catch(() => alive && setLists([]));
    return () => {
      alive = false;
    };
  }, [client, ctl]);

  const save = useCallback(
    async (backend: BackendKind, disabledIds: string[]) => {
      if (!client || !settings) return;
      const disabled = { ...settings.disabled };
      if (disabledIds.length) disabled[backend] = disabledIds;
      else delete disabled[backend];
      setBusy(true);
      try {
        setSettings(await ctl.settings.setHiringModels({ disabled }));
      } catch (err) {
        pushNotice('error', `保存招聘可用模型失败：${errorMessage(err)}`, null);
      } finally {
        setBusy(false);
      }
    },
    [client, ctl, settings, pushNotice],
  );

  return (
    <PageSection
      title="招聘可用模型"
      desc="主控招聘和换模型时只能使用勾选的模型。你手动新建对话或编辑成员时仍可选择任意模型；新出现的模型默认勾选。"
      testId="settings-hiring-models"
    >
      {HIRING_BACKENDS.map((backend) => {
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
                <span className="text-xs text-muted-foreground">
                  {enabledCount}/{models.length} 已勾选
                </span>
              </div>
              <div className="flex gap-1.5">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || !settings || !models.length}
                  data-testid={`hiring-all-${backend}`}
                  onClick={() => void save(backend, stale)}
                >
                  全选
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || !settings || !models.length}
                  data-testid={`hiring-none-${backend}`}
                  onClick={() => void save(backend, [...allIds, ...stale])}
                >
                  全不选
                </Button>
              </div>
            </div>
            {models.length === 0 ? (
              <div className="px-4 py-3 text-xs text-muted-foreground">{lists ? '暂无可用模型' : '加载中…'}</div>
            ) : (
              models.map((m) => (
                <div key={m.modelId} className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5 last:border-b-0">
                  <div className="min-w-0">
                    <div className="truncate text-sm text-foreground">{m.label}</div>
                    <div className="truncate font-mono text-2xs text-muted-foreground">{m.modelId}</div>
                  </div>
                  <Switch
                    checked={!disabled.has(m.modelId)}
                    disabled={busy || !settings}
                    data-testid={`hiring-model-${backend}-${m.modelId}`}
                    aria-label={`${BACKEND_LABEL[backend]} ${m.label} 招聘可用`}
                    onCheckedChange={(on) =>
                      void save(backend, on ? [...disabled].filter((id) => id !== m.modelId) : [...disabled, m.modelId])
                    }
                  />
                </div>
              ))
            )}
          </div>
        );
      })}
    </PageSection>
  );
}

export function KeybindingsSettings() {
  const bindings = useBindings();
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const isMac = isMacPlatform();
  const conflicts = findConflicts(bindings);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setRecording(null);
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        setBinding(recording, null);
        setWarning(null);
        setRecording(null);
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo) return;
      const clash = conflictsFor(bindings, recording, combo);
      setWarning(
        clash.length > 0
          ? `${formatCombo(combo, isMac)} 与「${clash.map(titleOf).join('」「')}」冲突，冲突时仅先定义的命令生效，请调整其一。`
          : null,
      );
      setBinding(recording, combo);
      setRecording(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording, bindings, isMac]);

  return (
    <PageSection
      title="快捷键"
      desc="点击快捷键后按下新组合；Esc 取消，退格/Delete 清空。设置保存在本机。"
      testId="settings-keybindings"
      action={
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            setBindingOverrides({});
            setWarning(null);
          }}
        >
          <RotateCcw className="size-3.5" />
          全部恢复默认
        </Button>
      }
    >
      {warning && (
        <div
          role="alert"
          data-testid="keybinding-warning"
          className="rounded-md border border-warning-line bg-warning-subtle px-3 py-1.5 text-xs text-warning-subtle-foreground"
        >
          {warning}
        </div>
      )}
      <div className="divide-y divide-border rounded-xl border border-border">
        {COMMAND_DEFS.map((d) => {
          const combo = bindings[d.id];
          return (
            <div key={d.id} className="flex items-center justify-between gap-3 px-3.5 py-2">
              <span className="text-ui text-foreground">{d.title}</span>
              <div className="flex items-center gap-2">
                {combo && conflicts.has(combo) && <Badge variant="warning">冲突</Badge>}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-keybinding-recorder
                  data-testid={`keybinding-${d.id}`}
                  onClick={() => {
                    setWarning(null);
                    setRecording(recording === d.id ? null : d.id);
                  }}
                  className="h-7 min-w-[96px] font-mono text-xs"
                >
                  {recording === d.id ? '按下新组合…' : formatCombo(combo, isMac)}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`恢复「${d.title}」默认快捷键`}
                  disabled={combo === d.defaultCombo}
                  onClick={() => {
                    resetBinding(d.id);
                    setWarning(null);
                  }}
                >
                  <RotateCcw className="size-3.5" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </PageSection>
  );
}

export function AppearanceSettings() {
  const theme = useThemePreference();
  return (
    <PageSection title="外观" desc="选择浅色或深色界面；跟随系统时随 macOS 外观自动切换。" testId="settings-appearance">
      <SegmentedControl label="界面主题" size="md" value={theme} options={THEME_OPTIONS} onChange={setThemePreference} />
    </PageSection>
  );
}
