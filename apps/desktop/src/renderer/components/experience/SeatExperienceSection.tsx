import { useCallback, useMemo, useState } from 'react';
import { AlertTriangle, BookMarked, Loader2, Plus, Sparkles } from 'lucide-react';
import type { ExperienceEntry, Seat } from '@swarmide/shared';
import { Alert, AlertDescription, Button } from '@/components/ui';
import { useExperienceSlice, useSwarmActions, useSwarmSelector } from '../../store/SwarmContext';
import { ExperienceCleanupDialog, ExperienceFormDialog, type ExperienceFormSubmitValues } from './ExperienceDialogs';
import { ExperienceEntryCard } from './ExperienceEntryCard';
import { buildExperienceUpdatePatch, useExperienceQuery } from './experienceHelpers';

export function SeatExperienceSection({ seat }: { seat: Seat }) {
  const {
    activeProjectDir, experienceEntries, experienceOverThreshold, experienceLoading, experienceError,
  } = useExperienceSlice();
  const activeTaskId = useSwarmSelector((s) => s.activeTaskId);
  const {
    getTaskTitle, listExperiences, createExperience, updateExperience,
    setExperiencePinned, setExperienceStatus, deleteExperience,
  } = useSwarmActions();

  const [formOpen, setFormOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<ExperienceEntry | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);

  const queryKey = activeProjectDir ? `${activeProjectDir}|${seat.handle}` : null;
  const fetchPage = useCallback(
    (offset: number) => listExperiences({ scope: 'seat', seatHandle: seat.handle, status: 'all', offset }),
    [listExperiences, seat.handle],
  );
  const q = useExperienceQuery(queryKey, fetchPage, experienceEntries);

  const activeCount = useMemo(() => q.entries.filter((e) => e.status === 'active').length, [q.entries]);
  const expiredCount = q.entries.length - activeCount;
  const seatAlert = useMemo(
    () => experienceOverThreshold.find((a) => a.scope === 'seat' && a.seatHandle === seat.handle) ?? null,
    [experienceOverThreshold, seat.handle],
  );

  const handleFormSubmit = async (values: ExperienceFormSubmitValues) => {
    if (editingEntry) {
      const patch = buildExperienceUpdatePatch(editingEntry, values);
      if (Object.keys(patch).length === 0) return;
      await updateExperience(editingEntry.id, patch);
    } else {
      await createExperience({
        scope: 'seat', seatHandle: seat.handle, category: values.category, title: values.title,
        detail: values.detail, paths: values.paths, pinned: values.pinned,
        sourceTaskId: activeTaskId, sourceSeatHandle: seat.handle,
      });
    }
    await q.reload();
  };

  const effectiveError = q.error ?? experienceError;
  const isInitialLoading = (q.loading || experienceLoading) && q.entries.length === 0 && !effectiveError;

  return (
    <section className="space-y-2.5" data-testid="seat-drawer-experience">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <BookMarked className="size-3.5" />
          <span>项目经验</span>
          {activeProjectDir && (
            <span className="tabular-nums text-2xs font-normal">
              {q.hasMore && q.totalCount !== null
                ? `(已加载 ${q.entries.length} / 共 ${q.totalCount})`
                : `(${activeCount} 生效${expiredCount > 0 ? ` · ${expiredCount} 已过期` : ''})`}
            </span>
          )}
        </div>
        {activeProjectDir && (
          <Button type="button" variant="outline" size="sm" data-testid="seat-exp-add-btn" onClick={() => { setEditingEntry(null); setFormOpen(true); }} className="h-6 px-2 text-2xs">
            <Plus className="size-3" />新增经验
          </Button>
        )}
      </div>

      {!activeProjectDir ? (
        <div data-testid="seat-exp-no-workspace" className="rounded-xl border border-dashed border-border bg-muted/20 px-3.5 py-4 text-xs leading-relaxed text-muted-foreground">
          当前为纯对话模式，未绑定项目目录，暂不启用工作区项目经验。绑定项目目录后，@{seat.handle} 的经验会自动沉淀并跨会话继承。
        </div>
      ) : (
        <div className="space-y-2.5">
          {seatAlert && (
            <Alert variant="warning" data-testid="seat-exp-over-threshold">
              <AlertTriangle className="size-4" />
              <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
                <AlertDescription className="text-foreground">
                  本岗位有效经验已有 <span className="font-semibold tabular-nums">{seatAlert.activeCount}</span> 条
                  （建议不超过 {seatAlert.threshold} 条），建议整理合并重复与清理过期项。
                </AlertDescription>
                <Button type="button" variant="outline" size="sm" data-testid="seat-exp-cleanup-btn" onClick={() => setCleanupOpen(true)} className="h-6 shrink-0 px-2 text-2xs">
                  <Sparkles className="size-3" />一键整理
                </Button>
              </div>
            </Alert>
          )}
          {effectiveError && <Alert variant="destructive" data-testid="seat-exp-error"><AlertDescription>{effectiveError}</AlertDescription></Alert>}
          {isInitialLoading ? (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/20 py-6 text-xs text-muted-foreground">
              <Loader2 className="size-3.5 animate-spin" /><span>正在加载项目经验…</span>
            </div>
          ) : effectiveError && q.entries.length === 0 ? null : q.entries.length === 0 ? (
            <div data-testid="seat-exp-empty" className="rounded-xl border border-dashed border-border py-6 text-center text-xs text-muted-foreground">
              @{seat.handle} 在当前工作区暂无专属经验
            </div>
          ) : (
            <div className="space-y-2">
              {q.entries.map((entry) => (
                <ExperienceEntryCard
                  key={entry.id}
                  entry={entry}
                  compact
                  sourceTaskTitle={entry.sourceTaskId ? getTaskTitle(entry.sourceTaskId) : null}
                  onEdit={(e) => { setEditingEntry(e); setFormOpen(true); }}
                  onTogglePin={async (e) => { await setExperiencePinned(e.id, !e.pinned); await q.reload(); }}
                  onToggleStatus={async (e) => { await setExperienceStatus(e.id, e.status === 'active' ? 'expired' : 'active'); await q.reload(); }}
                  onDelete={async (e) => { await deleteExperience(e.id); await q.reload(); }}
                />
              ))}
              {q.hasMore && (
                <div className="flex justify-center pt-1">
                  <Button type="button" variant="outline" size="sm" disabled={q.loadingMore} data-testid="seat-exp-load-more" onClick={() => void q.loadMore()} className="h-7 text-xs">
                    {q.loadingMore && <Loader2 className="size-3 animate-spin" />}
                    {q.loadingMore ? '加载中…' : q.totalCount !== null ? `加载更多（已显示 ${q.entries.length} / ${q.totalCount}）` : '加载更多'}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <ExperienceFormDialog open={formOpen} onOpenChange={setFormOpen} editingEntry={editingEntry} defaultScope="seat" defaultSeatHandle={seat.handle} allowScopeChoice={false} onSubmit={handleFormSubmit} />
      <ExperienceCleanupDialog open={cleanupOpen} onOpenChange={(next) => { setCleanupOpen(next); if (!next) void q.reload(); }} scope="seat" seatHandle={seat.handle} />
    </section>
  );
}
