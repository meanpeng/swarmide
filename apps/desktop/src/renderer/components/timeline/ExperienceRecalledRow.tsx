import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronRight, Clock3, Loader2, Sparkles } from 'lucide-react';
import {
  EXPERIENCE_CATEGORY_LABEL,
  type BoardEvent,
  type ExperienceEntry,
  type ExperienceId,
  type ExperienceRecalledEventPayload,
  type ExperienceRecalledItem,
} from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { ActivityDetails } from './ActivityRow';
import { EXPERIENCE_CATEGORY_BADGE_VARIANT } from '../experience/experienceHelpers';

export const RECALL_MATCHED_BY_LABEL: Record<ExperienceRecalledItem['matchedBy'], string> = {
  path: '路径匹配',
  fts: '关键词匹配',
};

export interface ExperienceRecalledRowProps {
  ev: BoardEvent;
  payload: ExperienceRecalledEventPayload;
  isHighlighted: boolean;
}

type DetailState =
  | { kind: 'loaded'; entry: ExperienceEntry }
  | { kind: 'missing'; message: string };

const errorText = (err: unknown, fallback: string): string =>
  (err instanceof Error ? err.message : String(err ?? '')) || fallback;

/** 回合主动召回命中经验的折叠条：默认一行，展开看每条详情，可一键标记过期。 */
export function ExperienceRecalledRow({ ev, payload, isHighlighted }: ExperienceRecalledRowProps) {
  const { getExperience, setExperienceStatus } = useSwarmActions();
  const { experienceEntries, experienceChangeSeq } = useShallowSwarm((s) => ({
    experienceEntries: s.experienceEntries, experienceChangeSeq: s.experienceChangeSeq,
  }));
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<Record<string, DetailState>>({});
  const [expiring, setExpiring] = useState<Record<string, boolean>>({});
  const [expireErrors, setExpireErrors] = useState<Record<string, string>>({});

  // 每条经验的请求代次：新请求或本地变更会让在途的旧响应作废。
  const generations = useRef(new Map<string, number>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const refresh = useCallback((ids: readonly ExperienceId[]) => {
    for (const id of ids) {
      const gen = (generations.current.get(id) ?? 0) + 1;
      generations.current.set(id, gen);
      const settle = (state: DetailState) => {
        if (mounted.current && generations.current.get(id) === gen) setDetails((prev) => ({ ...prev, [id]: state }));
      };
      getExperience(id).then(
        (entry) => settle({ kind: 'loaded', entry }),
        (err) => settle({ kind: 'missing', message: errorText(err, '该经验已不存在') }),
      );
    }
  }, [getExperience]);

  // 展开时以内核为准逐条拉取详情；展开期间任何经验变更（含其他入口的删除、恢复、过期）都会重新拉取。
  // 失败不会被记住，下次展开或下次变更时自动重试。
  const idsKey = payload.entries.map((it) => it.id).join(',');
  useEffect(() => {
    if (!open || !idsKey) return;
    refresh(idsKey.split(',') as ExperienceId[]);
  }, [open, idsKey, experienceChangeSeq, refresh]);

  const storeById = new Map(experienceEntries.map((e) => [e.id, e] as const));
  /** 内核返回的详情优先；尚未返回时用本地 store 先行展示；内核明确拿不到时视为详情不可用。 */
  const resolve = (id: ExperienceId): { entry: ExperienceEntry | null; unavailable: string | null } => {
    const d = details[id];
    if (d?.kind === 'loaded') return { entry: d.entry, unavailable: null };
    if (d?.kind === 'missing') return { entry: null, unavailable: d.message };
    return { entry: storeById.get(id) ?? null, unavailable: null };
  };

  const handleExpire = async (id: ExperienceId) => {
    if (expiring[id]) return;
    setExpiring((prev) => ({ ...prev, [id]: true }));
    setExpireErrors((prev) => { const next = { ...prev }; delete next[id]; return next; });
    try {
      const entry = await setExperienceStatus(id, 'expired');
      generations.current.set(id, (generations.current.get(id) ?? 0) + 1);
      if (mounted.current) setDetails((prev) => ({ ...prev, [id]: { kind: 'loaded', entry } }));
    } catch (err) {
      if (!mounted.current) return;
      setExpireErrors((prev) => ({ ...prev, [id]: errorText(err, '标记过期失败，请稍后重试。') }));
      refresh([id]);
    } finally {
      if (mounted.current) setExpiring((prev) => ({ ...prev, [id]: false }));
    }
  };

  const count = payload.entries.length;
  const first = payload.entries[0]!;

  return (
    <div id={`board-seq-${ev.seq}`} data-testid="experience-recalled-row" data-seq={ev.seq} className={cn('min-w-0', isHighlighted && 'seq-highlight rounded-xl')}>
      <div className="group/activity flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-accent/50">
        <button
          type="button"
          data-testid={`exp-recall-toggle-${ev.seq}`}
          aria-expanded={open}
          aria-controls={`exp-recall-details-${ev.seq}`}
          onClick={() => setOpen((v) => !v)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-1 text-left text-ui outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center text-muted-foreground"><Sparkles className="size-3.5" /></span>
          <span className="shrink-0 text-muted-foreground group-hover/activity:text-foreground">@{payload.seatHandle} 命中 {count} 条经验</span>
          <span className="min-w-0 truncate text-muted-foreground/70">「{first.title}」{count > 1 ? ' 等' : ''}</span>
          <ChevronRight aria-hidden="true" className={cn('size-3 shrink-0 text-muted-foreground transition-[transform,opacity] duration-150', open ? 'rotate-90 opacity-100' : 'opacity-60 group-hover/activity:opacity-100')} />
        </button>
      </div>

      {open && (
        <ActivityDetails id={`exp-recall-details-${ev.seq}`} data-testid={`exp-recall-details-${ev.seq}`} className="space-y-2.5 py-1.5 text-xs">
          <ul className="space-y-2.5">
            {payload.entries.map((item) => {
              const { entry, unavailable } = resolve(item.id);
              const expired = entry?.status === 'expired';
              const busy = Boolean(expiring[item.id]);
              const scopeLabel = item.scope === 'shared' ? '公共' : item.seatHandle ? `岗位 @${item.seatHandle}` : '岗位';
              return (
                <li key={item.id} data-testid={`exp-recall-item-${item.id}`} data-status={entry?.status ?? 'unknown'} className="space-y-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <Badge variant={EXPERIENCE_CATEGORY_BADGE_VARIANT[item.category]}>{EXPERIENCE_CATEGORY_LABEL[item.category]}</Badge>
                    <Badge variant={item.scope === 'shared' ? 'success' : 'muted'}>{scopeLabel}</Badge>
                    <Badge variant="outline" data-testid={`exp-recall-matched-${item.id}`}>{RECALL_MATCHED_BY_LABEL[item.matchedBy]}</Badge>
                    {expired && <Badge variant="muted" data-testid={`exp-recall-expired-${item.id}`}>已过期</Badge>}
                    <span className={cn('min-w-0 flex-1 truncate font-medium text-foreground', expired && 'text-muted-foreground line-through decoration-muted-foreground/60')}>{entry?.title ?? item.title}</span>
                    {!unavailable && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={!entry || expired || busy}
                        data-testid={`exp-recall-expire-${item.id}`}
                        onClick={() => void handleExpire(item.id)}
                        className="h-6 shrink-0 px-2 text-2xs text-muted-foreground hover:text-foreground"
                      >
                        {expired ? '已过期' : <>{busy ? <Loader2 className="size-3 animate-spin" /> : <Clock3 className="size-3" />}<span>{busy ? '处理中…' : '标记过期'}</span></>}
                      </Button>
                    )}
                  </div>
                  {entry ? (
                    <>
                      {entry.detail && <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">{entry.detail}</p>}
                      {entry.paths.length > 0 && (
                        <div className="flex flex-wrap gap-1">
                          {entry.paths.map((p) => <span key={p} className="rounded border border-border/80 bg-muted/40 px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{p}</span>)}
                        </div>
                      )}
                    </>
                  ) : unavailable ? (
                    <p data-testid={`exp-recall-unavailable-${item.id}`} className="text-muted-foreground">暂时无法加载详情：{unavailable}</p>
                  ) : (
                    <p className="flex items-center gap-1 text-muted-foreground"><Loader2 className="size-3 animate-spin" />正在加载详情…</p>
                  )}
                  {expireErrors[item.id] && (
                    <div role="alert" data-testid={`exp-recall-error-${item.id}`} className="rounded-lg border border-destructive/25 bg-destructive/8 px-2.5 py-1.5 text-2xs text-destructive-subtle-foreground">
                      {expireErrors[item.id]}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </ActivityDetails>
      )}
    </div>
  );
}
