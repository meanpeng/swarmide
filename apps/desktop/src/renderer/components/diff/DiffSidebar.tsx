import type { ReactNode } from 'react';
import { ArrowRight, FolderGit2, GitBranch, GitMerge, RefreshCw } from '@/lib/icons';
import { Badge, SectionLabel } from '@/components/ui';
import { SeatAvatar } from '../../lib/avatars';
import {
  DELIVERY_COLUMNS,
  DELIVERY_STATUS_BADGE_VARIANT,
  DELIVERY_STATUS_LABEL,
  isSubstateDeliveryStatus,
  openBlockerCount,
  type DeliveryColumn,
  type DeliveryEntry,
} from '../../lib/deliveryView';
import { MarkdownContent } from '../MarkdownContent';
import { PaneItem, type DiffSelection } from './diffModel';
import { DeliveryListAlert } from './DeliveryListAlert';
import type { DeliveriesState } from '../../lib/deliveryView';

/** Left pane of the Diff page: the workspace and every delivery grouped by state, the selected one with its files; merge stays at the bottom. */
export function DiffSidebar({
  branch,
  headSha,
  workspaceLabel = '主工作区',
  summary,
  refreshing,
  canRefresh,
  onRefresh,
  workspaceFileCount,
  showMerge,
  mergeHint,
  grouped,
  deliveriesLoaded,
  hasDeliveries,
  listError,
  onRetryList,
  selection,
  onSelect,
  fileList,
}: {
  branch: string;
  headSha: string | null;
  workspaceLabel?: string;
  summary: string;
  refreshing: boolean;
  canRefresh: boolean;
  onRefresh: () => void;
  workspaceFileCount: number;
  showMerge: boolean;
  mergeHint: string;
  grouped: Record<DeliveryColumn, DeliveryEntry[]>;
  deliveriesLoaded: boolean;
  hasDeliveries: boolean;
  listError: DeliveriesState['listError'];
  onRetryList: () => Promise<void>;
  selection: DiffSelection | null;
  onSelect: (next: DiffSelection) => void;
  /** Changed files of the selected entry. */
  fileList: ReactNode;
}) {
  const isSelected = (next: DiffSelection) =>
    selection?.kind === next.kind &&
    (next.kind !== 'delivery' || (selection.kind === 'delivery' && selection.assignmentId === next.assignmentId));
  return (
    <aside
      data-testid="delivery-list"
      aria-label="交付与工作区"
      className="flex w-[288px] shrink-0 flex-col border-r border-border bg-background @max-4xl:w-[232px]"
    >
      <div
        className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3 text-xs"
        title={headSha ? `HEAD ${headSha.slice(0, 7)}` : undefined}
      >
        <GitBranch className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate font-mono text-foreground-secondary">{branch}</span>
        <span data-testid="diff-summary" className="ml-auto shrink-0 text-xs text-muted-foreground">
          {summary}
        </span>
        <button
          type="button"
          aria-label="刷新变更"
          title="刷新变更"
          disabled={!canRefresh || refreshing}
          onClick={onRefresh}
          className="shrink-0 cursor-pointer rounded-sm p-0.5 text-muted-foreground transition-colors hover:text-foreground disabled:cursor-default disabled:opacity-50"
        >
          <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <div className="flex-1 space-y-3 overflow-y-auto p-2">
        <div className="space-y-0.5">
          <PaneItem
            testId="delivery-item-workspace"
            selected={isSelected({ kind: 'workspace' })}
            onClick={() => onSelect({ kind: 'workspace' })}
          >
            <div className="flex items-center gap-1.5 text-ui font-medium">
              <FolderGit2 className="size-3.5 text-muted-foreground" />
              {workspaceLabel}
              <span
                data-testid="workspace-file-count"
                data-count={workspaceFileCount}
                className="ml-auto text-xs font-normal tabular-nums text-muted-foreground"
              >
                {workspaceFileCount ? `${workspaceFileCount} 个改动` : '干净'}
              </span>
            </div>
          </PaneItem>
          {isSelected({ kind: 'workspace' }) && fileList}
        </div>

        {listError && <DeliveryListAlert error={listError} onRetry={onRetryList} />}
        {deliveriesLoaded && !hasDeliveries && !listError && (
          <p className="px-2 text-xs leading-relaxed text-muted-foreground">
            还没有成员交付。主控派活、成员提审后，这里会按状态列出每一项交付。
          </p>
        )}
        {DELIVERY_COLUMNS.map((col) =>
          !grouped[col.id].length ? null : (
            <div key={col.id} data-testid={`delivery-group-${col.id}`} className="space-y-0.5">
              <SectionLabel className="px-2 py-1 text-xs">
                {col.label} ({grouped[col.id].length})
              </SectionLabel>
              {grouped[col.id].map((d) => (
                <div key={d.assignmentId}>
                  <PaneItem
                    testId={`delivery-item-${d.assignmentId}`}
                    selected={isSelected({ kind: 'delivery', assignmentId: d.assignmentId })}
                    onClick={() => onSelect({ kind: 'delivery', assignmentId: d.assignmentId })}
                    className={isSelected({ kind: 'delivery', assignmentId: d.assignmentId }) ? 'bg-muted' : undefined}
                  >
                    <div className="line-clamp-2 text-ui font-medium leading-snug">
                      <MarkdownContent content={d.title} inline interactiveLinks={false} />
                    </div>
                    {isSubstateDeliveryStatus(d.status) && (
                      <div className="mt-1">
                        <Badge variant={DELIVERY_STATUS_BADGE_VARIANT[d.status]} className="px-1.5 py-0">
                          {DELIVERY_STATUS_LABEL[d.status]}
                        </Badge>
                      </div>
                    )}
                    <div className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
                      <SeatAvatar handle={d.authorHandle} size={14} />
                      <span className="max-w-[70px] truncate">{d.authorHandle}</span>
                      {d.checkerHandles[0] && (
                        <>
                          <ArrowRight className="size-3 shrink-0" />
                          <span className="max-w-[70px] truncate">{d.checkerHandles[0]}</span>
                        </>
                      )}
                      {d.reviewRound > 0 && <span className="ml-auto shrink-0 tabular-nums">R{d.reviewRound}</span>}
                      {openBlockerCount(d) > 0 && (
                        <Badge variant="warning" className="shrink-0 px-1.5 py-0">
                          阻断 {openBlockerCount(d)}
                        </Badge>
                      )}
                    </div>
                  </PaneItem>
                  {isSelected({ kind: 'delivery', assignmentId: d.assignmentId }) && fileList}
                </div>
              ))}
            </div>
          ),
        )}
      </div>
      {showMerge && (
        <div className="shrink-0 border-t border-border p-2">
          <PaneItem testId="delivery-item-merge" selected={isSelected({ kind: 'merge' })} onClick={() => onSelect({ kind: 'merge' })}>
            <div className="flex items-center gap-1.5 text-ui font-medium">
              <GitMerge className="size-3.5 text-muted-foreground" />
              合入预览
              <span className="ml-auto text-xs font-normal text-muted-foreground">{mergeHint}</span>
            </div>
          </PaneItem>
        </div>
      )}
    </aside>
  );
}
