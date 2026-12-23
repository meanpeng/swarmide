import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, Download, Ellipsis, FolderOpen, Layers, Loader2, Plus, Search, X } from 'lucide-react';
import { EXPERIENCE_CATEGORY_LABEL, type ExperienceCategory, type ExperienceEntry, type ExperienceStatus } from '@swarmide/shared';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  Input,
  SectionLabel,
} from '@/components/ui';
import { cn } from '@/lib/utils';
import { SeatAvatar } from '../../lib/avatars';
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

  const effectiveError = q.error ?? (!hasServerFilter ? experienceError : null);
  const showLoadingState = (q.loading || (!hasServerFilter && experienceLoading)) && !q.rawLoaded && !effectiveError;
  const filterItem = (active: boolean, testId: string, onClick: () => void, label: ReactNode, count?: number) => (
    <button
      key={testId}
      type="button"
      aria-pressed={active}
      data-testid={testId}
      onClick={onClick}
      className={cn(
        'flex h-7.5 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-ui outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring/60',
        active ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
      )}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2 truncate">{label}</span>
      {countsComplete && count !== undefined && count > 0 && (
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
      )}
    </button>
  );

  return (
    <div className="grid grid-cols-[176px_minmax(0,1fr)] gap-8" data-testid="workspace-experience-tab">
      <nav aria-label="筛选经验" className="space-y-5">
        <div role="group" aria-label="按状态筛选" className="space-y-px">
          {filterItem(statusFilter === 'all', 'exp-filter-status-all', () => setStatusFilter('all'), '全部状态', counts.total)}
          {filterItem(
            statusFilter === 'pending',
            'exp-filter-status-pending',
            () => setStatusFilter('pending'),
            <span className={counts.pending > 0 ? 'text-warning-subtle-foreground' : undefined}>待确认</span>,
            counts.pending,
          )}
          {filterItem(statusFilter === 'active', 'exp-filter-status-active', () => setStatusFilter('active'), '生效中', counts.active)}
          {filterItem(statusFilter === 'expired', 'exp-filter-status-expired', () => setStatusFilter('expired'), '已过期', counts.expired)}
        </div>
        <div role="group" aria-label="按作用域筛选" className="space-y-px">
          <SectionLabel className="px-2.5 pb-1">谁会用到</SectionLabel>
          {filterItem(effectiveScopeFilter === 'all', 'exp-filter-scope-all', () => setScopeFilter('all'), '全部')}
          {filterItem(
            effectiveScopeFilter === 'shared',
            'exp-filter-scope-shared',
            () => setScopeFilter('shared'),
            '工作区公共',
            counts.shared,
          )}
          {allSeatHandles.map((handle) => {
            const key: ScopeFilter = `seat:${handle}`;
            return filterItem(
              effectiveScopeFilter === key,
              `exp-filter-scope-seat-${handle}`,
              () => setScopeFilter(key),
              <>
                <SeatAvatar handle={handle} size={16} />
                <span className="truncate">
                  {handle}
                  {!activeSeatHandleSet.has(handle) ? ' (历史)' : ''}
                </span>
              </>,
              counts.bySeat.get(handle) ?? 0,
            );
          })}
        </div>
        <div role="group" aria-label="按分类筛选" className="space-y-px">
          <SectionLabel className="px-2.5 pb-1">分类</SectionLabel>
          {(['all', ...EXPERIENCE_CATEGORIES] as const).map((cat) =>
            filterItem(
              categoryFilter === cat,
              `exp-filter-cat-${cat}`,
              () => setCategoryFilter(cat),
              cat === 'all' ? '全部分类' : EXPERIENCE_CATEGORY_LABEL[cat],
            ),
          )}
        </div>
      </nav>

      <div className="min-w-0 space-y-3">
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              aria-label="搜索经验"
              data-testid="workspace-exp-search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题、内容或路径"
              className="h-8 pl-8 pr-7 text-ui"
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
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                data-testid="workspace-exp-more-btn"
                aria-label="更多操作"
                title="整理、导出、打开本地目录"
                className="text-muted-foreground hover:text-foreground"
              >
                <Ellipsis className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              <DropdownMenuItem data-testid="workspace-exp-cleanup-btn" onSelect={() => setCleanupOpen(true)}>
                <Layers className="text-muted-foreground" />
                <span>合并重复、清理过期</span>
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="workspace-exp-export-btn" onSelect={() => setExportOpen(true)}>
                <Download className="text-muted-foreground" />
                <span>导出到项目</span>
              </DropdownMenuItem>
              <DropdownMenuItem data-testid="workspace-exp-open-mirror-btn" onSelect={() => void handleOpenMirrorDir()}>
                <FolderOpen className="text-muted-foreground" />
                <span>打开本地镜像目录</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button
            type="button"
            size="sm"
            data-testid="workspace-exp-add-btn"
            onClick={() => {
              setEditingEntry(null);
              setFormOpen(true);
            }}
            className="h-8"
          >
            <Plus className="size-3.5" />
            新增经验
          </Button>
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

        {showLoadingState ? (
          <div
            data-testid="workspace-exp-loading"
            className="flex items-center justify-center gap-2 rounded-xl bg-muted py-12 text-xs text-muted-foreground"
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
          <div className="space-y-2" data-testid="workspace-exp-list">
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
      </div>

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
