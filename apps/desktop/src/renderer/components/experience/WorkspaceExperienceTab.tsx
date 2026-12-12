import { useCallback, useMemo, useState } from 'react';
import { AlertTriangle, BookMarked, Download, FolderOpen, Loader2, Plus, Search, Sparkles, X } from 'lucide-react';
import { EXPERIENCE_CATEGORY_LABEL, type ExperienceCategory, type ExperienceEntry, type ExperienceStatus } from '@swarmide/shared';
import { Alert, AlertDescription, AlertTitle, Badge, Button, Input, EmptyState } from '@/components/ui';
import { cn } from '@/lib/utils';
import { shortenPath } from '../../lib/avatars';
import { useExperienceSlice, useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { ExperienceCleanupDialog } from './ExperienceCleanupDialog';
import { ExperienceExportDialog } from './ExperienceExportDialog';
import { ExperienceFormDialog, type ExperienceFormSubmitValues } from './ExperienceFormDialog';
import { ExperienceEntryCard, ExperienceLoadMore } from './ExperienceEntryCard';
import { EXPERIENCE_CATEGORIES, buildExperienceUpdatePatch, useExperienceCardActions, useExperienceQuery } from './experienceHelpers';

type ScopeFilter = 'all' | 'shared' | `seat:${string}`;
type StatusFilter = 'all' | ExperienceStatus;
type CategoryFilter = 'all' | ExperienceCategory;
const KERNEL_LIST_CAP = 500;

export function WorkspaceExperienceTab() {
  const {
    activeProjectDir,
    experienceEntries,
    experienceMirrorDir,
    experienceSeatHandles,
    experienceOverThreshold,
    experienceLoading,
    experienceError,
  } = useExperienceSlice();
  const { snapshot, activeTaskId } = useShallowSwarm((s) => ({ snapshot: s.snapshot, activeTaskId: s.activeTaskId }));
  const { getTaskTitle, listExperiences, createExperience, updateExperience, pushNotice } = useSwarmActions();

  const [scopeFilter, setScopeFilter] = useState<ScopeFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('all');
  const [query, setQuery] = useState('');
  const [formOpen, setFormOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<ExperienceEntry | null>(null);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [mirrorNotice, setMirrorNotice] = useState<string | null>(null);

  const activeSeatHandleSet = useMemo(
    () => new Set((snapshot?.seats ?? []).filter((s) => s.lifecycle !== 'dismissed').map((s) => s.handle)),
    [snapshot],
  );
  const allSeatHandles = useMemo(() => {
    const set = new Set<string>(experienceSeatHandles);
    for (const e of experienceEntries) if (e.scope === 'seat' && e.seatHandle) set.add(e.seatHandle);
    for (const h of activeSeatHandleSet) set.add(h);
    return [...set];
  }, [experienceSeatHandles, experienceEntries, activeSeatHandleSet]);

  const effectiveScopeFilter: ScopeFilter =
    scopeFilter.startsWith('seat:') && !allSeatHandles.includes(scopeFilter.slice(5)) ? 'all' : scopeFilter;
  const hasServerFilter = effectiveScopeFilter !== 'all' || statusFilter !== 'all' || categoryFilter !== 'all' || query.trim().length > 0;
  const filterKey = activeProjectDir
    ? `${activeProjectDir}|${effectiveScopeFilter}|${statusFilter}|${categoryFilter}|${query.trim()}`
    : null;

  const fetchPage = useCallback(
    (offset: number) =>
      listExperiences({
        status: statusFilter,
        offset,
        ...(effectiveScopeFilter === 'shared'
          ? { scope: 'shared' as const }
          : effectiveScopeFilter.startsWith('seat:')
            ? { scope: 'seat' as const, seatHandle: effectiveScopeFilter.slice(5) }
            : {}),
        ...(categoryFilter !== 'all' ? { category: categoryFilter } : {}),
        ...(query.trim() ? { query: query.trim() } : {}),
      }),
    [listExperiences, statusFilter, effectiveScopeFilter, categoryFilter, query],
  );
  const q = useExperienceQuery(filterKey, fetchPage, experienceEntries);
  const cardActions = useExperienceCardActions(q.reload);

  const countsComplete = experienceEntries.length < KERNEL_LIST_CAP;
  const counts = useMemo(() => {
    let shared = 0,
      active = 0,
      expired = 0,
      pending = 0;
    const bySeat = new Map<string, number>();
    for (const e of experienceEntries) {
      if (e.status === 'active') active++;
      else if (e.status === 'expired') expired++;
      else pending++;
      if (e.scope === 'shared') shared++;
      else if (e.seatHandle) bySeat.set(e.seatHandle, (bySeat.get(e.seatHandle) ?? 0) + 1);
    }
    return { total: experienceEntries.length, shared, active, expired, pending, bySeat };
  }, [experienceEntries]);

  const handleOpenMirrorDir = async () => {
    setMirrorNotice(null);
    const notify = (level: 'info' | 'error', msg: string) => {
      setMirrorNotice(msg);
      pushNotice(level, msg);
    };
    if (!experienceMirrorDir) return notify('info', '当前工作区尚未生成本地镜像目录，新增一条经验后会自动创建。');
    if (!window.swarmDesktop?.openInFinder) return notify('info', `当前运行环境不支持直接打开本地目录，镜像路径：${experienceMirrorDir}`);
    const res = await window.swarmDesktop.openInFinder(experienceMirrorDir);
    if (!res.ok) notify('error', res.error ?? '打开本地镜像目录失败');
  };

  const handleFormSubmit = async (values: ExperienceFormSubmitValues) => {
    if (editingEntry) {
      const patch = buildExperienceUpdatePatch(editingEntry, values);
      if (!Object.keys(patch).length) return;
      await updateExperience(editingEntry.id, patch);
    } else {
      await createExperience({ ...values, seatHandle: values.scope === 'seat' ? values.seatHandle : null, sourceTaskId: activeTaskId });
    }
    await q.reload();
  };

  if (!activeProjectDir) {
    return (
      <div
        data-testid="workspace-exp-no-workspace"
        className="space-y-1.5 rounded-xl border border-dashed border-border bg-surface px-6 py-12 text-center"
      >
        <div className="text-sm font-medium text-foreground">当前未绑定项目工作区</div>
        <p className="mx-auto max-w-[440px] text-xs leading-relaxed text-muted-foreground">
          纯对话模式下不启用工作区项目经验库。请在左侧选择或新建绑定项目目录的任务后，再统一查看和管理工作区公共经验与各成员经验。
        </p>
      </div>
    );
  }

  const dirInfo = shortenPath(activeProjectDir);
  const effectiveError = q.error ?? (!hasServerFilter ? experienceError : null);
  const showLoadingState = (q.loading || (!hasServerFilter && experienceLoading)) && !q.rawLoaded && !effectiveError;
  const pillCls = (active: boolean) =>
    cn(
      'cursor-pointer rounded-full border px-2.5 py-0.5 text-xs transition-colors',
      active
        ? 'border-primary bg-primary font-medium text-primary-foreground'
        : 'border-border bg-background text-muted-foreground hover:text-foreground',
    );

  return (
    <div className="space-y-4" data-testid="workspace-experience-tab">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-2">
            <BookMarked className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate text-sm font-semibold text-foreground">{dirInfo.folderName} · 工作区经验库</span>
            <Badge variant="muted" className="tabular-nums">
              {countsComplete
                ? `${counts.active} 生效${counts.pending > 0 ? ` · ${counts.pending} 待确认` : ''}${counts.expired > 0 ? ` · ${counts.expired} 已过期` : ''}`
                : q.totalCount !== null && !hasServerFilter
                  ? `共 ${q.totalCount} 条`
                  : `${KERNEL_LIST_CAP}+ 条`}
            </Badge>
          </div>
          <div className="truncate text-2xs text-muted-foreground" title={activeProjectDir}>
            私有存储，不污染业务代码仓库 · {dirInfo.displayPath}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="workspace-exp-open-mirror-btn"
            onClick={() => void handleOpenMirrorDir()}
          >
            <FolderOpen className="size-3.5" />
            打开镜像目录
          </Button>
          <Button type="button" variant="outline" size="sm" data-testid="workspace-exp-cleanup-btn" onClick={() => setCleanupOpen(true)}>
            <Sparkles className="size-3.5" />
            一键整理
          </Button>
          <Button type="button" variant="outline" size="sm" data-testid="workspace-exp-export-btn" onClick={() => setExportOpen(true)}>
            <Download className="size-3.5" />
            导出到项目
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="workspace-exp-add-btn"
            onClick={() => {
              setEditingEntry(null);
              setFormOpen(true);
            }}
          >
            <Plus className="size-3.5" />
            新增经验
          </Button>
        </div>
      </div>

      {mirrorNotice && (
        <Alert variant="info" data-testid="workspace-exp-mirror-notice">
          <AlertDescription className="flex flex-1 items-center justify-between gap-2">
            <span className="break-all">{mirrorNotice}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="关闭提示"
              onClick={() => setMirrorNotice(null)}
              className="size-5 shrink-0"
            >
              <X className="size-3" />
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {experienceOverThreshold.length > 0 && (
        <Alert variant="warning" data-testid="workspace-exp-over-threshold">
          <AlertTriangle className="size-4" />
          <div className="flex flex-1 flex-wrap items-center justify-between gap-2">
            <div>
              <AlertTitle>部分经验条目已超出建议上限</AlertTitle>
              <AlertDescription className="mt-0.5 text-foreground-secondary">
                {experienceOverThreshold
                  .map((a) =>
                    a.scope === 'shared'
                      ? `工作区公共（${a.activeCount}/${a.threshold}）`
                      : `@${a.seatHandle}（${a.activeCount}/${a.threshold}）`,
                  )
                  .join('、')}
                。建议手动执行一键整理，合并重复项并清理已过期条目。
              </AlertDescription>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="workspace-exp-alert-cleanup-btn"
              onClick={() => setCleanupOpen(true)}
            >
              <Sparkles className="size-3.5" />
              立即整理
            </Button>
          </div>
        </Alert>
      )}

      {effectiveError && (
        <Alert variant="destructive" data-testid="workspace-exp-error">
          <AlertDescription>{effectiveError}</AlertDescription>
        </Alert>
      )}

      <div className="space-y-2.5 rounded-xl border border-border bg-surface p-3">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="按作用域筛选">
          <span className="mr-1 text-2xs font-medium text-muted-foreground">作用域</span>
          {(
            [
              ['all', '全部', counts.total],
              ['shared', '工作区公共', counts.shared],
            ] as const
          ).map(([val, label, count]) => (
            <button
              key={val}
              type="button"
              aria-pressed={effectiveScopeFilter === val}
              data-testid={`exp-filter-scope-${val}`}
              onClick={() => setScopeFilter(val)}
              className={pillCls(effectiveScopeFilter === val)}
            >
              {label}
              {countsComplete ? ` (${count})` : ''}
            </button>
          ))}
          {allSeatHandles.map((handle) => {
            const key: ScopeFilter = `seat:${handle}`;
            return (
              <button
                key={handle}
                type="button"
                aria-pressed={effectiveScopeFilter === key}
                data-testid={`exp-filter-scope-seat-${handle}`}
                onClick={() => setScopeFilter(key)}
                className={pillCls(effectiveScopeFilter === key)}
              >
                @{handle}
                {!activeSeatHandleSet.has(handle) ? ' (历史)' : ''}
                {countsComplete ? ` (${counts.bySeat.get(handle) ?? 0})` : ''}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-0.5 rounded-lg border border-border bg-surface p-0.5">
            {(
              [
                ['all', '全部状态'],
                ['pending', '待确认'],
                ['active', '生效中'],
                ['expired', '已过期'],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                aria-pressed={statusFilter === val}
                data-testid={`exp-filter-status-${val}`}
                onClick={() => setStatusFilter(val)}
                className={cn(
                  'cursor-pointer rounded-md px-2 py-1 text-2xs transition-colors',
                  statusFilter === val
                    ? 'bg-background font-medium text-foreground shadow-xs'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="inline-flex flex-wrap items-center gap-1">
            {(['all', ...EXPERIENCE_CATEGORIES] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                aria-pressed={categoryFilter === cat}
                data-testid={`exp-filter-cat-${cat}`}
                onClick={() => setCategoryFilter(cat)}
                className={cn(
                  'cursor-pointer rounded-md border px-2 py-1 text-2xs transition-colors',
                  categoryFilter === cat
                    ? 'border-faint-foreground bg-sidebar-selected font-medium text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground',
                )}
              >
                {cat === 'all' ? '全部分类' : EXPERIENCE_CATEGORY_LABEL[cat]}
              </button>
            ))}
          </div>
          <div className="relative ml-auto min-w-[180px] flex-1 sm:max-w-[260px]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="搜索经验"
              data-testid="workspace-exp-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题、内容或路径…"
              className="h-8 pl-8 pr-7 text-xs"
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 cursor-pointer text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      {showLoadingState ? (
        <div
          data-testid="workspace-exp-loading"
          className="flex items-center justify-center gap-2 rounded-xl border border-border bg-surface py-12 text-xs text-muted-foreground"
        >
          <Loader2 className="size-4 animate-spin" />
          <span>正在加载工作区经验…</span>
        </div>
      ) : effectiveError && !q.entries.length ? null : !q.entries.length ? (
        <EmptyState variant="framed" data-testid="workspace-exp-empty" className="py-10">
          {!experienceEntries.length && !hasServerFilter
            ? '当前工作区暂无项目经验，点击右上角「新增经验」或等待成员在协作中自动沉淀。'
            : '没有符合当前筛选条件的经验条目。'}
        </EmptyState>
      ) : (
        <div className="space-y-2.5" data-testid="workspace-exp-list">
          {q.entries.map((entry) => (
            <ExperienceEntryCard
              key={entry.id}
              entry={entry}
              showScopeBadge
              showPromote
              isHistoricalSeat={entry.scope === 'seat' && Boolean(entry.seatHandle) && !activeSeatHandleSet.has(entry.seatHandle!)}
              sourceTaskTitle={entry.sourceTaskId ? getTaskTitle(entry.sourceTaskId) : null}
              onEdit={(e) => {
                setEditingEntry(e);
                setFormOpen(true);
              }}
              {...cardActions}
            />
          ))}
          <ExperienceLoadMore
            hasMore={q.hasMore}
            loadingMore={q.loadingMore}
            loadedCount={q.entries.length}
            totalCount={q.totalCount}
            testId="workspace-exp-load-more"
            onLoadMore={() => void q.loadMore()}
          />
        </div>
      )}

      <ExperienceFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        editingEntry={editingEntry}
        defaultScope={effectiveScopeFilter === 'shared' ? 'shared' : 'seat'}
        defaultSeatHandle={effectiveScopeFilter.startsWith('seat:') ? effectiveScopeFilter.slice(5) : (allSeatHandles[0] ?? null)}
        allowScopeChoice
        seatHandleOptions={allSeatHandles}
        onSubmit={handleFormSubmit}
      />
      <ExperienceCleanupDialog
        open={cleanupOpen}
        onOpenChange={(next) => {
          setCleanupOpen(next);
          if (!next) void q.reload();
        }}
      />
      <ExperienceExportDialog open={exportOpen} onOpenChange={setExportOpen} />
    </div>
  );
}
