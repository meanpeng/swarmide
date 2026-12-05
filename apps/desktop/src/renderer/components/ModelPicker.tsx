import { useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronRight, Search } from 'lucide-react';
import { BACKEND_LABEL, type BackendKind, type BackendModelList, type Effort, type EngineCapabilities, type ModelRef } from '@swarmide/shared';
import { Badge, Button, Input, Popover, PopoverContent, PopoverTrigger } from '@/components/ui';
import { cn } from '@/lib/utils';
import { BackendIcon, formatEffortLabel, formatModelShortName } from '../lib/avatars';

const BACKEND_ORDER: readonly BackendKind[] = ['claude-code', 'codex', 'antigravity'];
const PRIMARY_IDS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'opus', 'sonnet', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-neon-high', 'gemini-4-hydrogen-medium']);
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/;
const EFFORT_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, xhigh: 4, max: 5 };

interface NormalizedModelEntry {
  backend: BackendKind; modelId: string; label: string; efforts: Effort[]; isDefault: boolean; primary: boolean;
}

const isPrimaryModel = (modelId: string, isDefault: boolean) => {
  if (isDefault) return true;
  const l = modelId.toLowerCase();
  return PRIMARY_IDS.has(l) || l.startsWith('claude-opus-5') || l.startsWith('claude-sonnet-5');
};

export function normalizeModelGroups(modelLists: BackendModelList[]): NormalizedModelEntry[] {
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
      const rawEfforts: Effort[] = m.efforts.length > 0 ? [...m.efforts] : suffix ? [suffix[1] as Effort] : ['low', 'medium', 'high'];
      const existing = collapsed.get(baseId);
      if (existing) {
        for (const e of rawEfforts) if (!existing.efforts.includes(e)) existing.efforts.push(e);
        if (m.isDefault) existing.isDefault = true;
      } else {
        collapsed.set(baseId, {
          backend, modelId: suffix ? baseId : m.modelId,
          label: formatModelShortName(backend === 'antigravity' && suffix ? baseId : m.label || m.modelId),
          efforts: rawEfforts, isDefault: m.isDefault, primary: isPrimaryModel(baseId, m.isDefault),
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

export interface BackendFollowUpCapability { supportsNativeSteer: boolean; shortLabel: string; detailLabel: string; }

export function resolveBackendFollowUpCapability(backend: BackendKind, capabilities?: EngineCapabilities[]): BackendFollowUpCapability {
  const cap = capabilities?.find((c) => c.backend === backend);
  const supportsNativeSteer = cap ? cap.steer === 'native' : backend !== 'antigravity';
  const label = supportsNativeSteer ? '支持运行中插话' : '运行中发消息排队';
  return { supportsNativeSteer, shortLabel: label, detailLabel: label };
}

export interface ModelPickerProps {
  value: ModelRef; modelLists: BackendModelList[]; capabilities?: EngineCapabilities[];
  onChange: (next: ModelRef) => void | Promise<void>; open: boolean; onOpenChange: (open: boolean) => void;
}

export function ModelPicker({ value, modelLists, capabilities, onChange, open, onOpenChange }: ModelPickerProps) {
  const [backendFilter, setBackendFilter] = useState<'all' | BackendKind>('all');
  const [query, setQuery] = useState('');
  const [showMore, setShowMore] = useState(false);

  const normalized = useMemo(() => normalizeModelGroups(modelLists), [modelLists]);
  const activeBaseId = value.backend === 'antigravity' ? value.modelId.replace(EFFORT_SUFFIX_RE, '') : value.modelId;
  const currentEntry = useMemo(() => normalized.find((e) => e.backend === value.backend && e.modelId === activeBaseId) ?? normalized.find((e) => e.backend === value.backend) ?? null, [normalized, value.backend, activeBaseId]);
  const availableEfforts: Effort[] = currentEntry?.efforts.length ? currentEntry.efforts : ['low', 'medium', 'high'];
  const activeFollowUpCap = useMemo(() => resolveBackendFollowUpCapability(value.backend, capabilities), [value.backend, capabilities]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return normalized.filter((item) => (backendFilter === 'all' || item.backend === backendFilter) && (!q || item.label.toLowerCase().includes(q) || item.modelId.toLowerCase().includes(q) || BACKEND_LABEL[item.backend].toLowerCase().includes(q)));
  }, [normalized, backendFilter, query]);

  const primaryItems = useMemo(() => filtered.filter((item) => item.primary || (item.backend === value.backend && item.modelId === activeBaseId)), [filtered, value.backend, activeBaseId]);
  const extraItems = useMemo(() => filtered.filter((item) => !primaryItems.includes(item)), [filtered, primaryItems]);

  const selectModel = (item: NormalizedModelEntry) => {
    const nextEffort: Effort = value.effort && item.efforts.includes(value.effort) ? value.effort : item.efforts.includes('medium') ? 'medium' : item.efforts.includes('high') ? 'high' : item.efforts[0] ?? 'medium';
    void onChange({ backend: item.backend, modelId: item.modelId, effort: nextEffort });
  };

  const renderRow = (item: NormalizedModelEntry) => {
    const isActive = item.backend === value.backend && item.modelId === activeBaseId;
    const followUp = resolveBackendFollowUpCapability(item.backend, capabilities);
    return (
      <Button key={`${item.backend}:${item.modelId}`} type="button" variant="ghost" aria-pressed={isActive} onClick={() => selectModel(item)} className={cn('h-auto w-full justify-between gap-2.5 rounded-md px-2.5 py-2 text-left font-normal', isActive ? 'bg-accent' : 'hover:bg-accent/60')}>
        <div className="flex items-center gap-2.5 min-w-0">
          <BackendIcon backend={item.backend} size={15} />
          <div className="min-w-0">
            <div className="text-ui font-medium text-foreground truncate">{item.label}</div>
            <div className="text-2xs text-muted-foreground truncate">
              {BACKEND_LABEL[item.backend]}{item.label.toLowerCase() !== item.modelId.toLowerCase() ? ` · ${item.modelId}` : ''}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Badge data-testid={`model-followup-badge-${item.backend}-${item.modelId}`} variant={followUp.supportsNativeSteer ? 'info' : 'muted'} title={followUp.detailLabel} className="px-1.5 py-0 text-2xs leading-snug">{followUp.shortLabel}</Badge>
          {isActive && <Check className="size-3.5 text-foreground shrink-0 stroke-[2.2]" />}
        </div>
      </Button>
    );
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button type="button" variant="ghost" size="sm" data-testid="model-picker-trigger" title={`${BACKEND_LABEL[value.backend]} · ${activeFollowUpCap.detailLabel}`} className="h-7 gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:text-foreground">
          <BackendIcon backend={value.backend} size={13} />
          <span className="font-medium text-foreground">{formatModelShortName(activeBaseId)}</span>
          {value.effort && <span className="text-muted-foreground">{formatEffortLabel(value.effort)}</span>}
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent data-testid="model-picker-popover" side="top" align="start" sideOffset={8} className="w-[372px] max-w-[92vw] rounded-xl p-0 overflow-hidden">
        <div className="p-2.5 pb-2 border-b border-border space-y-2">
          <div className="grid grid-cols-4 gap-1 rounded-md bg-muted p-0.5 text-xs">
            {([['all', '全部'], ['claude-code', 'Claude'], ['codex', 'Codex'], ['antigravity', 'AGY']] as const).map(([id, label]) => (
              <Button
                key={id}
                type="button"
                variant="ghost"
                size="sm"
                aria-pressed={backendFilter === id}
                onClick={() => setBackendFilter(id)}
                className={cn(
                  'h-6 rounded-sm px-1 py-0 text-xs',
                  backendFilter === id
                    ? 'bg-background text-foreground font-medium shadow-xs hover:bg-background'
                    : 'text-muted-foreground hover:text-foreground hover:bg-transparent',
                )}
              >
                {label}
              </Button>
            ))}
          </div>
          {normalized.length > 8 && (
            <div className="relative">
              <Search className="size-3.5 text-muted-foreground absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="筛选模型…" className="h-7 pl-8 pr-2.5 text-xs bg-secondary/60 border-transparent focus-visible:bg-background" />
            </div>
          )}
        </div>

        <div className="max-h-[268px] overflow-y-auto p-1.5 space-y-0.5">
          {primaryItems.length === 0 && extraItems.length === 0 ? (
            <div className="py-6 text-center text-xs text-muted-foreground">没有匹配的模型</div>
          ) : (
            <>
              {primaryItems.map(renderRow)}
              {extraItems.length > 0 && (
                <div className="pt-1 mt-1 border-t border-border">
                  {query.trim() ? extraItems.map(renderRow) : (
                    <>
                      <Button type="button" variant="ghost" size="sm" aria-expanded={showMore} onClick={() => setShowMore((v) => !v)} className="h-7 w-full justify-between rounded-md px-2.5 text-xs text-muted-foreground hover:text-foreground">
                        <span className="flex items-center gap-1">{showMore ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}<span>更多模型 ({extraItems.length})</span></span>
                      </Button>
                      {showMore && <div className="mt-0.5 space-y-0.5">{extraItems.map(renderRow)}</div>}
                    </>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="border-t border-border bg-secondary/40 px-3 py-2.5 space-y-2">
          <div className="flex items-center justify-between gap-2 text-2xs text-muted-foreground">
            <span>推理档位</span>
            <span className="flex items-center gap-1.5 min-w-0">
              <span className="font-medium text-foreground truncate">{formatModelShortName(activeBaseId)}</span>
              <Badge data-testid="model-picker-capability-note" variant={activeFollowUpCap.supportsNativeSteer ? 'info' : 'outline'} className="shrink-0 px-1.5 py-0 text-2xs leading-snug">{activeFollowUpCap.detailLabel}</Badge>
            </span>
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
                className={cn(
                  'h-6 flex-1 rounded-sm px-1 py-0 text-xs',
                  value.effort === eff
                    ? 'bg-background text-foreground font-medium shadow-xs hover:bg-background'
                    : 'text-muted-foreground hover:text-foreground hover:bg-transparent',
                )}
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
