import { useState, type ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import { formatCommitRef, type ReviewBlocker } from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { SeatAvatar } from '../../lib/avatars';
import { DELIVERY_STATUS_BADGE_VARIANT, DELIVERY_STATUS_LABEL, openBlockerCount, type DeliveryEntry } from '../../lib/deliveryView';
import { formatRelativeTime } from '../../lib/metricsFormat';
import { MarkdownContent } from '../MarkdownContent';
import { formatDiffStats } from '../../lib/deliveryView';

/**
 * Head of one delivery on the Diff page: title and state, who delivered to whom, round, commit, then the
 * reviewer's blockers. Open blockers are listed; blockers waived at acceptance fold behind a link.
 * Remount per delivery (`key`) so the folded state resets.
 */
export function DeliveryHeader({
  delivery,
  missingBlocker,
  onJumpToBlocker,
  onOpenDecision,
  actions,
}: {
  delivery: DeliveryEntry;
  /** The last blocker clicked whose file is not part of this delivery. */
  missingBlocker: ReviewBlocker | null;
  onJumpToBlocker: (blocker: ReviewBlocker) => void;
  /** Present only while attention still holds this delivery's pending user-lane escalation gate. */
  onOpenDecision?: () => void;
  actions?: ReactNode;
}) {
  const [settledOpen, setSettledOpen] = useState(false);
  const open = openBlockerCount(delivery);
  const round = delivery.latestVerdict?.round ?? delivery.reviewRound;
  const verdict = delivery.latestVerdict;
  return (
    <div data-testid="delivery-header" className="shrink-0 space-y-2 border-b border-border px-5 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-foreground">
            <MarkdownContent content={delivery.title} inline interactiveLinks={false} />
          </span>
          <Badge variant={DELIVERY_STATUS_BADGE_VARIANT[delivery.status]}>{DELIVERY_STATUS_LABEL[delivery.status]}</Badge>
          {onOpenDecision && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="delivery-open-decision-btn"
              onClick={onOpenDecision}
              className="h-6 px-2 text-xs"
            >
              处理决定
            </Button>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1">
          <SeatAvatar handle={delivery.authorHandle} size={16} />
          {delivery.authorHandle}
          {delivery.checkerHandles.length > 0 && (
            <>
              <ArrowRight className="size-3" />
              {delivery.checkerHandles.map((h) => (
                <span key={h} className="inline-flex items-center gap-1">
                  <SeatAvatar handle={h} size={16} />
                  {h}
                </span>
              ))}
            </>
          )}
        </span>
        {delivery.reviewRound > 0 && <span>第 {delivery.reviewRound} 轮</span>}
        {delivery.deliverySha && (
          <span className={delivery.deliverySha === 'no-git-commit' ? '' : 'font-mono'}>{formatCommitRef(delivery.deliverySha)}</span>
        )}
        {delivery.diffStats && delivery.diffStats.files > 0 && (
          <span className="font-mono tabular-nums">{formatDiffStats(delivery.diffStats)}</span>
        )}
        <span>{formatRelativeTime(delivery.updatedAt)}更新</span>
        {delivery.blockers.length > 0 && open === 0 && !settledOpen && (
          <button
            type="button"
            data-testid="delivery-settled-blockers-toggle"
            onClick={() => setSettledOpen(true)}
            className="ml-auto cursor-pointer text-info-subtle-foreground hover:underline"
          >
            第 {round} 轮的 {delivery.blockers.length} 条阻断已在验收时放行 ›
          </button>
        )}
        {!delivery.blockers.length && verdict?.verdict === 'approve' && (
          <span className="text-success-subtle-foreground">
            {verdict.checkerHandle} 第 {verdict.round} 轮审查通过
            {verdict.suggestions.length > 0 ? `，另有 ${verdict.suggestions.length} 条建议` : ''}
          </span>
        )}
      </div>

      {delivery.blockers.length > 0 && (open > 0 || settledOpen) && (
        <div
          data-testid="delivery-blockers"
          className={
            open > 0
              ? 'rounded-md border border-warning-line bg-warning-subtle px-3 py-2'
              : 'rounded-md border border-border bg-surface px-3 py-2'
          }
        >
          <div className={`text-xs font-medium ${open > 0 ? 'text-warning-subtle-foreground' : 'text-muted-foreground'}`}>
            最近一次审查（第 {round} 轮 · {verdict?.checkerHandle ?? '审查人'}）退回，阻断项 {delivery.blockers.length} 条
            {open === 0 && '（验收时已放行）'}
          </div>
          <ul className="mt-1.5 max-h-40 space-y-1 overflow-y-auto">
            {delivery.blockers.map((b, i) => (
              <li key={`${b.file}:${b.line}:${i}`}>
                <button
                  type="button"
                  data-testid={`blocker-${i}`}
                  onClick={() => onJumpToBlocker(b)}
                  className="w-full cursor-pointer rounded-sm px-1.5 py-1 text-left text-xs leading-snug text-foreground transition-colors hover:bg-warning-subtle"
                >
                  <code className="font-mono text-xs text-warning-subtle-foreground">
                    {b.file}
                    {b.line !== null ? `:${b.line}` : ''}
                  </code>
                  <span className="ml-1.5">
                    <MarkdownContent content={b.why} inline interactiveLinks={false} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {missingBlocker && (
            <div role="status" className="mt-1.5 text-xs text-warning-subtle-foreground">
              <code className="font-mono">{missingBlocker.file}</code>{' '}
              不在这次交付的改动里（可能是审查人指出的相关文件），请对照上面的说明处理。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
