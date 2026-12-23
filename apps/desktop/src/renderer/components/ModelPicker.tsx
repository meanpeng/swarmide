import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Search } from '@/lib/icons';
import {
  BACKEND_LABEL,
  type BackendKind,
  type BackendModelList,
  type Effort,
  type EngineCapabilities,
  type ModelRef,
} from '@swarmide/shared';
import { Button, Input, Popover, PopoverContent, PopoverTrigger, EmptyState } from '@/components/ui';
import { cn } from '@/lib/utils';
import { BackendIcon, formatEffortLabel, formatModelShortName } from '../lib/avatars';

const BACKEND_ORDER: readonly BackendKind[] = ['claude-code', 'codex', 'antigravity'];
const PRIMARY_IDS = new Set([
  'claude-opus-5-6',
  'claude-sonnet-5-6',
  'gpt-6.2-astra',
  'gpt-6.2-sol',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-neon-high',
  'gemini-4-hydrogen-medium',
]);
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/;
const EFFORT_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };
const segBtnCls = (active: boolean, extra = '') =>
  cn(
    'h-6 rounded-sm px-1 py-0 text-xs',
    extra,
    active
      ? 'bg-background font-medium text-foreground shadow-xs hover:bg-background'
      : 'text-muted-foreground hover:bg-transparent hover:text-foreground',
  );

interface NormalizedModelEntry {
  backend: BackendKind;
  modelId: string;
  label: string;
  efforts: Effort[];
  isDefault: boolean;
  primary: boolean;
}

const isPrimaryModel = (modelId: string, isDefault: boolean) => {
  if (isDefault) return true;
  const l = modelId.toLowerCase();
  return PRIMARY_IDS.has(l) || l.startsWith('claude-opus-5') || l.startsWith('claude-sonnet-5');
};

function normalizeModelGroups(modelLists: BackendModelList[]): NormalizedModelEntry[] {
  const byBackend = new Map(modelLists.map((g) => [g.backend, g]));
  const entries: NormalizedModelEntry[] = [];
  for (const backend of BACKEND_ORDER) {
    const grp = byBackend.get(backend);
    if (!grp) continue;
    const collapsed = new Map<string, NormalizedModelEntry>();
    for (const m of grp.models) {
      const suffix = backend === 'antigravity' ? EFFORT_SUFFIX_RE.exec(m.modelId) : null;
      const baseId = suffix ? m.modelId.slice(0, -suffix[0].length) : m.modelId;
      if (backend === 'antigravity' && baseId.toLowerCase().startsWith('claude-')) continue;
      const rawEfforts: Effort[] = m.efforts.length ? [...m.efforts] : suffix ? [suffix[1] as Effort] : ['low', 'medium', 'high'];
      const existing = collapsed.get(baseId);
      if (existing) {
        for (const e of rawEfforts) if (!existing.efforts.includes(e)) existing.efforts.push(e);
        if (m.isDefault) existing.isDefault = true;
      } else {
        collapsed.set(baseId, {
          backend,
          modelId: suffix ? baseId : m.modelId,
          label: formatModelShortName(backend === 'antigravity' && suffix ? baseId : m.label || m.modelId),
          efforts: rawEfforts,
          isDefault: m.isDefault,
          primary: isPrimaryModel(baseId, m.isDefault),
        });
      }
    }
    for (const item of collapsed.values()) {
      item.efforts.sort((a, b) => (EFFORT_RANK[a] ?? 9) - (EFFORT_RANK[b] ?? 9));
      entries.push(item);
    }
  }
  return entries;
}

export interface BackendFollowUpCapability {
  supportsNativeSteer: boolean;
}

export function resolveBackendFollowUpCapability(backend: BackendKind, capabilities?: EngineCapabilities[]): BackendFollowUpCapability {
  const cap = capabilities?.find((c) => c.backend === backend);
  return { supportsNativeSteer: !cap || cap.steer === 'native' };
}

export interface ModelPickerProps {
  value: ModelRef;
  modelLists: BackendModelList[];
  onChange: (next: ModelRef) => void | Promise<void>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ModelPicker({ value, modelLists, onChange, open, onOpenChange }: ModelPickerProps) {
  const [backendFilter, setBackendFilter] = useState<'all' | BackendKind>('all');
  const [query, setQuery] = useState('');
  const [showMore, setShowMore] = useState(false);

  const normalized = useMemo(() => normalizeModelGroups(modelLists), [modelLists]);
  const activeBaseId = value.backend === 'antigravity' ? value.modelId.replace(EFFORT_SUFFIX_RE, '') : value.modelId;
  const currentEntry = useMemo(
    () =>
      normalized.find((e) => e.backend === value.backend && e.modelId === activeBaseId) ??
      normalized.find((e) => e.backend === value.backend) ??
      null,
    [normalized, value.backend, activeBaseId],
  );
  const availableEfforts: Effort[] = currentEntry?.efforts.length ? currentEntry.efforts : ['low', 'medium', 'high'];

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return normalized.filter(
      (item) =>
        (backendFilter === 'all' || item.backend === backendFilter) &&
        (!q ||
          item.label.toLowerCase().includes(q) ||
          item.modelId.toLowerCase().includes(q) ||
          BACKEND_LABEL[item.backend].toLowerCase().includes(q)),
    );
  }, [normalized, backendFilter, query]);

  const primaryItems = useMemo(
    () => filtered.filter((item) => item.primary || (item.backend === value.backend && item.modelId === activeBaseId)),
    [filtered, value.backend, activeBaseId],
  );
  const extraItems = useMemo(() => filtered.filter((item) => !primaryItems.includes(item)), [filtered, primaryItems]);

  const selectModel = (item: NormalizedModelEntry) => {
    const nextEffort: Effort =
      value.effort && item.efforts.includes(value.effort)
        ? value.effort
        : item.efforts.includes('medium')
          ? 'medium'
          : item.efforts.includes('high')
            ? 'high'
            : (item.efforts[0] ?? 'medium');
    void onChange({ backend: item.backend, modelId: item.modelId, effort: nextEffort });
    onOpenChange(false);
  };

  const renderRow = (item: NormalizedModelEntry) => {
    const isActive = item.backend === value.backend && item.modelId === activeBaseId;
    return (
      <Button
        key={`${item.backend}:${item.modelId}`}
        type="button"
        variant="ghost"
        aria-pressed={isActive}
        data-model-row=""
        title={item.modelId}
        onClick={() => selectModel(item)}
        className={cn(
          'h-auto w-full justify-between gap-2.5 rounded-md px-2.5 py-2 text-left font-normal',
          isActive ? 'bg-accent' : 'hover:bg-accent',
        )}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <BackendIcon backend={item.backend} size={15} />
          <div className="min-w-0">
            <div className="truncate text-ui font-medium text-foreground">{item.label}</div>
            <div className="truncate text-xs text-muted-foreground">{BACKEND_LABEL[item.backend]}</div>
          </div>
        </div>
        {isActive && <Check className="size-3.5 shrink-0 text-foreground" />}
      </Button>
    );
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="model-picker-trigger"
          title={`${BACKEND_LABEL[value.backend]} · ${value.modelId}`}
          className="h-7 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground"
        >
          <BackendIcon backend={value.backend} size={13} />
          <span className="font-medium text-foreground">{formatModelShortName(activeBaseId)}</span>
          {value.effort && <span className="text-muted-foreground">{formatEffortLabel(value.effort)}</span>}
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        data-testid="model-picker-popover"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
          const rows = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[data-model-row]'));
          if (!rows.length) return;
          const i = rows.findIndex((row) => row === e.target);
          if (e.key === 'Enter' && (i >= 0 || e.target instanceof HTMLInputElement)) {
            e.preventDefault();
            rows[Math.max(i, 0)]?.click();
          }
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            const index = e.key === 'ArrowDown' ? i + 1 : (i < 0 ? 0 : i) - 1;
            rows[(index + rows.length) % rows.length]?.focus();
          }
        }}
        side="top"
        align="start"
        sideOffset={8}
        className="w-[372px] max-w-[92vw] overflow-hidden rounded-xl p-0"
      >
        <div className="space-y-2 border-b border-border p-2.5 pb-2">
          <div className="grid grid-cols-4 gap-1 rounded-md bg-muted p-0.5 text-xs">
            {(
              [
                ['all', '全部'],
                ['claude-code', 'Claude'],
                ['codex', 'Codex'],
                ['antigravity', 'AGY'],
              ] as const
            ).map(([id, label]) => (
              <Button
                key={id}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={backendFilter === id}
                onClick={() => setBackendFilter(id)}
                className={segBtnCls(backendFilter === id)}
              >
                {label}
              </Button>
            ))}
          </div>
          {normalized.length > 8 && (
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="筛选模型…"
                className="h-7 border-transparent bg-muted pl-8 pr-2.5 text-xs focus-visible:bg-background"
              />
            </div>
          )}
        </div>

        <div className="max-h-[268px] space-y-0.5 overflow-y-auto p-1.5">
          {!primaryItems.length && !extraItems.length ? (
            <EmptyState variant="list" className="py-6">
              没有匹配的模型
            </EmptyState>
          ) : (
            <>
              {primaryItems.map(renderRow)}
              {extraItems.length > 0 && (
                <div className="mt-1 border-t border-border pt-1">
                  {query.trim() ? (
                    extraItems.map(renderRow)
                  ) : (
                    <>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        aria-expanded={showMore}
                        onClick={() => setShowMore((v) => !v)}
                        className="h-7 w-full justify-between rounded-md px-2.5 text-xs text-muted-foreground hover:text-foreground"
                      >
                        <span className="flex items-center gap-1">
                          {showMore ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                          <span>更多模型 ({extraItems.length})</span>
                        </span>
                      </Button>
                      {showMore && <div className="mt-0.5 space-y-0.5">{extraItems.map(renderRow)}</div>}
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="space-y-2 border-t border-border bg-surface px-3 py-2.5">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>推理档位</span>
            <span className="min-w-0 truncate font-medium text-foreground">{formatModelShortName(activeBaseId)}</span>
          </div>
          <div className="flex items-center gap-1 rounded-md bg-muted p-0.5">
            {availableEfforts.map((eff) => (
              <Button
                key={eff}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={value.effort === eff}
                data-testid={`effort-option-${eff}`}
                onClick={() => {
                  void onChange({ backend: value.backend, modelId: activeBaseId, effort: eff });
                  onOpenChange(false);
                }}
                className={segBtnCls(value.effort === eff, 'flex-1')}
              >
                {formatEffortLabel(eff) || eff}
              </Button>
            ))}
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
