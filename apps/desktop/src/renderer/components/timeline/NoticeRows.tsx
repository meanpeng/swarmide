import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { BookCheck, BookMarked, ChevronRight, Clock3, ExternalLink, Loader2, Sparkles, Undo2 } from 'lucide-react';
import {
  EXPERIENCE_CATEGORY_LABEL,
  ROLE_CATEGORY_LABEL,
  type BoardEvent,
  type ExperienceEntry,
  type ExperienceId,
  type ExperienceRecalledEventPayload,
  type ExperienceRecalledItem,
  type ExperienceSystemEventPayload,
  type FieldRecordAutoConfirmedPayload,
  type SeatId,
} from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../../store/SwarmContext';
import { formatEffortLabel } from '../../lib/avatars';
import { errorMessage } from '../shared';
import { useShallowSwarm } from '../useShallowSelector';
import { EXPERIENCE_ACTION_LABEL, EXPERIENCE_CATEGORY_BADGE_VARIANT } from '../experience/experienceHelpers';
import { ActivityDetails } from './ActivityRow';

const RECALL_MATCHED_BY_LABEL: Record<ExperienceRecalledItem['matchedBy'], string> = {
  path: '路径匹配',
  fts: '关键词匹配',
};

function PathChips({ paths }: { paths: readonly string[] }) {
  if (!paths.length) return null;
  return (
    <div className="flex flex-wrap gap-1">
      {paths.map((p) => <span key={p} className="rounded border border-border bg-surface px-1.5 py-0.5 font-mono text-2xs text-muted-foreground">{p}</span>)}
    </div>
  );
}

function FoldableNoticeRow({
  seq, testId, dataAttr, isHighlighted, icon, label, toggleTestId, detailsId, detailsTestId, open, onToggle,
  action, error, errorTestId, detailsClassName = 'space-y-2 py-1.5 text-xs', children,
}: {
  seq: number; testId: string; dataAttr?: Record<string, string>; isHighlighted: boolean;
  icon: ReactNode; label: ReactNode; toggleTestId: string; detailsId?: string; detailsTestId: string;
  open: boolean; onToggle: () => void; action?: ReactNode; error?: string | null; errorTestId?: string;
  detailsClassName?: string; children: ReactNode;
}) {
  return (
    <div id={`board-seq-${seq}`} data-testid={testId} data-seq={seq} {...dataAttr} className={cn('min-w-0', isHighlighted && 'seq-highlight rounded-xl')}>
      <div className="group/activity flex min-h-7 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 transition-colors hover:bg-accent">
        <button
          type="button" data-testid={toggleTestId} aria-expanded={open} aria-controls={detailsId} onClick={onToggle}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm py-1 text-left text-ui outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center text-muted-foreground">{icon}</span>
          {label}
          <ChevronRight aria-hidden="true" className={cn('size-3 shrink-0 text-muted-foreground transition-[transform,opacity] duration-150', open ? 'rotate-90 opacity-100' : 'opacity-60 group-hover/activity:opacity-100')} />
        </button>
        {action && <div className="ml-auto flex shrink-0 items-center gap-1.5 pl-1">{action}</div>}
      </div>
      {error && (
        <div role="alert" data-testid={errorTestId} className="ml-[30px] mt-1 rounded-lg border border-destructive-line bg-destructive-subtle px-2.5 py-1.5 text-2xs text-destructive-subtle-foreground">
          {error}
        </div>
      )}
      {open && <ActivityDetails id={detailsId} data-testid={detailsTestId} className={detailsClassName}>{children}</ActivityDetails>}
    </div>
  );
}

function useUndoAction(initiallyDone: boolean, runUndo: () => Promise<boolean>, fallbackError: string) {
  const [undoing, setUndoing] = useState(false);
  const [localDone, setLocalDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isDone = initiallyDone || localDone;
  const trigger = async () => {
    if (undoing || isDone) return;
    setUndoing(true);
    setError(null);
    try {
      if (await runUndo()) setLocalDone(true);
    } catch (err) {
      setError(errorMessage(err, fallbackError));
    } finally {
      setUndoing(false);
    }
  };
  return { isDone, undoing, error, trigger };
}

function UndoButton({ testId, disabled, isDone, undoing, onClick }: {
  testId: string; disabled: boolean; isDone: boolean; undoing: boolean; onClick: () => void;
}) {
  return (
    <Button type="button" variant="ghost" size="sm" disabled={disabled} data-testid={testId} onClick={onClick} className="h-6 px-2 text-2xs text-muted-foreground hover:text-foreground">
      {isDone ? '已撤销' : <>{undoing ? <Loader2 className="size-3 animate-spin" /> : <Undo2 className="size-3" />}<span>{undoing ? '撤销中…' : '撤销'}</span></>}
    </Button>
  );
}

export function ExperienceRecordedRow({ ev, payload, isHighlighted, onOpenDrawer }: {
  ev: BoardEvent; payload: ExperienceSystemEventPayload; isHighlighted: boolean; onOpenDrawer?: (seatId: SeatId) => void;
}) {
  const { undoExperience } = useSwarmActions();
  const { snapshot, experienceEntries } = useShallowSwarm((s) => ({ snapshot: s.snapshot, experienceEntries: s.experienceEntries }));
  const [open, setOpen] = useState(false);
  const undo = useUndoAction(
    Boolean(payload.undone),
    async () => { const res = await undoExperience(ev.taskId, ev.seq); return Boolean(res.undone || res.action === 'already_undone'); },
    '撤销失败，该条目可能已被后续修改。',
  );
  const actionLabel = EXPERIENCE_ACTION_LABEL[payload.action];
  const categoryLabel = EXPERIENCE_CATEGORY_LABEL[payload.category];
  const scopeLabel = payload.scope === 'shared' ? '工作区公共' : payload.seatHandle ? `成员 @${payload.seatHandle}` : '成员';
  const matchedEntry = experienceEntries.find((e) => e.id === payload.entryId) ?? null;
  const targetSeat = snapshot?.seats.find((s) => s.id === payload.actorSeatId) ?? (payload.seatHandle ? snapshot?.seats.find((s) => s.handle === payload.seatHandle) : undefined) ?? null;

  return (
    <FoldableNoticeRow
      seq={ev.seq} testId="experience-recorded-row" dataAttr={{ 'data-undone': undo.isDone ? 'true' : 'false' }}
      isHighlighted={isHighlighted} icon={<BookMarked className="size-3.5" />}
      toggleTestId={`exp-notice-toggle-${ev.seq}`} detailsTestId={`exp-notice-details-${ev.seq}`}
      open={open} onToggle={() => setOpen((v) => !v)} error={undo.error} errorTestId={`exp-notice-error-${ev.seq}`}
      label={
        <span className={cn('min-w-0 truncate text-muted-foreground group-hover/activity:text-foreground', undo.isDone && 'line-through decoration-muted-foreground/60 opacity-75')}>
          @{payload.actorHandle} {actionLabel}了{scopeLabel}{categoryLabel}「{payload.title}」
        </span>
      }
      action={<UndoButton testId={`exp-notice-undo-${ev.seq}`} disabled={undo.isDone || undo.undoing} isDone={undo.isDone} undoing={undo.undoing} onClick={() => void undo.trigger()} />}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={EXPERIENCE_CATEGORY_BADGE_VARIANT[payload.category]}>{categoryLabel}</Badge>
        <Badge variant={payload.scope === 'shared' ? 'success' : 'muted'}>{scopeLabel}</Badge>
        <Badge variant="outline">{actionLabel}</Badge>
        {undo.isDone && <Badge variant="muted">已撤销</Badge>}
      </div>
      <div className="font-medium text-foreground">{payload.title}</div>
      {matchedEntry ? (
        <>
          <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">{matchedEntry.detail}</p>
          <PathChips paths={matchedEntry.paths} />
        </>
      ) : ev.body ? (
        <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">{ev.body}</p>
      ) : null}
      {targetSeat && onOpenDrawer && (
        <div className="pt-0.5">
          <Button type="button" variant="outline" size="sm" data-testid={`exp-notice-open-drawer-${ev.seq}`} onClick={() => onOpenDrawer(targetSeat.id)} className="h-6 px-2 text-2xs">
            <ExternalLink className="size-3" />查看 @{targetSeat.handle} 成员经验
          </Button>
        </div>
      )}
    </FoldableNoticeRow>
  );
}

export function FieldRecordRecordedRow({ ev, payload, isHighlighted }: {
  ev: BoardEvent; payload: FieldRecordAutoConfirmedPayload; isHighlighted: boolean;
}) {
  const { revokeFieldRecords } = useSwarmActions();
  const [open, setOpen] = useState(false);
  const undo = useUndoAction(
    Boolean(payload.revokedAt),
    async () => { await revokeFieldRecords({ recordIds: payload.recordIds, reason: '用户在时间线一键撤销自动记录' }); return true; },
    '',
  );
  const handles = [...new Set(payload.records.map((r) => `@${r.seatHandle}`))];
  const count = payload.recordIds.length;

  return (
    <FoldableNoticeRow
      seq={ev.seq} testId="field-record-recorded-row" dataAttr={{ 'data-revoked': undo.isDone ? 'true' : 'false' }}
      isHighlighted={isHighlighted} icon={<BookCheck className="size-3.5" />}
      toggleTestId={`field-record-notice-toggle-${ev.seq}`} detailsTestId={`field-record-notice-details-${ev.seq}`}
      open={open} onToggle={() => setOpen((v) => !v)} error={undo.error} errorTestId={`field-record-notice-error-${ev.seq}`}
      label={
        <span className={cn('min-w-0 truncate text-muted-foreground group-hover/activity:text-foreground', undo.isDone && 'line-through decoration-muted-foreground/60 opacity-75')}>
          已自动记录 {count} 条模型实测{handles.length ? `：${handles.join('、')}` : ''}
        </span>
      }
      action={<UndoButton testId={`field-record-notice-undo-${ev.seq}`} disabled={undo.isDone || undo.undoing || count === 0} isDone={undo.isDone} undoing={undo.undoing} onClick={() => void undo.trigger()} />}
    >
      <p className="text-muted-foreground">完全放行模式下主控提交的实测记录已直接写入人才库；如不认可，可整批撤销，撤销后不再计入模型简历指标。</p>
      {payload.records.map((r) => (
        <div key={r.id} className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
            <span className="font-semibold text-foreground">@{r.seatHandle}</span>
            {r.roleCategory && <Badge variant="muted">{ROLE_CATEGORY_LABEL[r.roleCategory]}</Badge>}
            {r.profileKey && <span className="font-mono">{r.profileKey}</span>}
            {r.effort && formatEffortLabel(r.effort) && <span>· {formatEffortLabel(r.effort)}</span>}
          </div>
          <p className={cn('whitespace-pre-wrap leading-relaxed text-foreground', undo.isDone && 'text-muted-foreground line-through decoration-muted-foreground/50')}>{r.summary}</p>
        </div>
      ))}
    </FoldableNoticeRow>
  );
}

type DetailState = { kind: 'loaded'; entry: ExperienceEntry } | { kind: 'missing'; message: string };

export function ExperienceRecalledRow({ ev, payload, isHighlighted }: {
  ev: BoardEvent; payload: ExperienceRecalledEventPayload; isHighlighted: boolean;
}) {
  const { getExperience, setExperienceStatus } = useSwarmActions();
  const { experienceEntries, experienceChangeSeq } = useShallowSwarm((s) => ({
    experienceEntries: s.experienceEntries, experienceChangeSeq: s.experienceChangeSeq,
  }));
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<Record<string, DetailState>>({});
  const [expiring, setExpiring] = useState<Record<string, boolean>>({});
  const [expireErrors, setExpireErrors] = useState<Record<string, string>>({});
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
        (err) => settle({ kind: 'missing', message: errorMessage(err, '该经验已不存在') }),
      );
    }
  }, [getExperience]);

  const idsKey = payload.entries.map((it) => it.id).join(',');
  useEffect(() => {
    if (open && idsKey) refresh(idsKey.split(',') as ExperienceId[]);
  }, [open, idsKey, experienceChangeSeq, refresh]);

  const storeById = new Map(experienceEntries.map((e) => [e.id, e] as const));
  const resolve = (id: ExperienceId) => {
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
      setExpireErrors((prev) => ({ ...prev, [id]: errorMessage(err, '标记过期失败，请稍后重试。') }));
      refresh([id]);
    } finally {
      if (mounted.current) setExpiring((prev) => ({ ...prev, [id]: false }));
    }
  };

  const count = payload.entries.length;
  const first = payload.entries[0]!;

  return (
    <FoldableNoticeRow
      seq={ev.seq} testId="experience-recalled-row" isHighlighted={isHighlighted} icon={<Sparkles className="size-3.5" />}
      toggleTestId={`exp-recall-toggle-${ev.seq}`} detailsId={`exp-recall-details-${ev.seq}`} detailsTestId={`exp-recall-details-${ev.seq}`}
      detailsClassName="space-y-2.5 py-1.5 text-xs" open={open} onToggle={() => setOpen((v) => !v)}
      label={
        <>
          <span className="shrink-0 text-muted-foreground group-hover/activity:text-foreground">@{payload.seatHandle} 命中 {count} 条经验</span>
          <span className="min-w-0 truncate text-muted-foreground">「{first.title}」{count > 1 ? ' 等' : ''}</span>
        </>
      }
    >
      <ul className="space-y-2.5">
        {payload.entries.map((item) => {
          const { entry, unavailable } = resolve(item.id);
          const expired = entry?.status === 'expired';
          const busy = Boolean(expiring[item.id]);
          const scopeLabel = item.scope === 'shared' ? '公共' : item.seatHandle ? `成员 @${item.seatHandle}` : '成员';
          return (
            <li key={item.id} data-testid={`exp-recall-item-${item.id}`} data-status={entry?.status ?? 'unknown'} className="space-y-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <Badge variant={EXPERIENCE_CATEGORY_BADGE_VARIANT[item.category]}>{EXPERIENCE_CATEGORY_LABEL[item.category]}</Badge>
                <Badge variant={item.scope === 'shared' ? 'success' : 'muted'}>{scopeLabel}</Badge>
                <Badge variant="outline" data-testid={`exp-recall-matched-${item.id}`}>{RECALL_MATCHED_BY_LABEL[item.matchedBy]}</Badge>
                {expired && <Badge variant="muted" data-testid={`exp-recall-expired-${item.id}`}>已过期</Badge>}
                <span className={cn('min-w-0 flex-1 truncate font-medium text-foreground', expired && 'text-muted-foreground line-through decoration-muted-foreground/60')}>{entry?.title ?? item.title}</span>
                {!unavailable && (
                  <Button type="button" variant="ghost" size="sm" disabled={!entry || expired || busy} data-testid={`exp-recall-expire-${item.id}`} onClick={() => void handleExpire(item.id)} className="h-6 shrink-0 px-2 text-2xs text-muted-foreground hover:text-foreground">
                    {expired ? '已过期' : <>{busy ? <Loader2 className="size-3 animate-spin" /> : <Clock3 className="size-3" />}<span>{busy ? '处理中…' : '标记过期'}</span></>}
                  </Button>
                )}
              </div>
              {entry ? (
                <>
                  {entry.detail && <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground">{entry.detail}</p>}
                  <PathChips paths={entry.paths} />
                </>
              ) : unavailable ? (
                <p data-testid={`exp-recall-unavailable-${item.id}`} className="text-muted-foreground">暂时无法加载详情：{unavailable}</p>
              ) : (
                <p className="flex items-center gap-1 text-muted-foreground"><Loader2 className="size-3 animate-spin" />正在加载详情…</p>
              )}
              {expireErrors[item.id] && (
                <div role="alert" data-testid={`exp-recall-error-${item.id}`} className="rounded-lg border border-destructive-line bg-destructive-subtle px-2.5 py-1.5 text-2xs text-destructive-subtle-foreground">
                  {expireErrors[item.id]}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </FoldableNoticeRow>
  );
}
