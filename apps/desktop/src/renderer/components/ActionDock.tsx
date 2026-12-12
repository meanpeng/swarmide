import { attentionApprovals, attentionGates } from '../store/taskState';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, ShieldAlert } from 'lucide-react';
import {
  type AssignmentView,
  type BoardSeq,
  type QuotaBlockedPayload,
  type ReviewEscalationPayload,
  type StaffingProposalPayload,
  type TaskId,
} from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { ApprovalGroups } from './cards/ApprovalGroups';
import { StaffingCard } from './cards/StaffingCard';
import { ReviewEscalationCard } from './cards/ReviewEscalationCard';
import { QuotaBlockedCard } from './cards/QuotaBlockedCard';
import { MarkdownContent } from './MarkdownContent';

const EXPANDED_KEY = 'swarmide:actionDockExpanded:v1';
const loadExpanded = (): Record<string, boolean> => {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem(EXPANDED_KEY) || '{}') as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
};

type DockGate = StaffingProposalPayload | ReviewEscalationPayload | QuotaBlockedPayload;
interface PendingGateEntry {
  id: BoardSeq;
  taskId: TaskId;
  gate: DockGate;
  countsAsTodo: boolean;
}

const gateTitle = (gate: DockGate): string => {
  switch (gate.type) {
    case 'staffing_proposal':
      return `招聘提议（${gate.rows.length} 位）`;
    case 'review_escalation':
      return `等你决定 · @${gate.authorHandle}`;
    case 'quota_blocked':
      return `额度受阻 · @${gate.seatHandle}`;
  }
};

/** Accessible name of a dock card: the gate title plus the assignment it decides, when the projection knows it. */
const gateLabel = (gate: DockGate, assignments: readonly AssignmentView[] | undefined): string => {
  if (gate.type !== 'review_escalation') return gateTitle(gate);
  const title = assignments?.find((a) => a.id === gate.assignmentId)?.title;
  return `${gateTitle(gate)}${title ? ` · ${title}` : ''} · 第 ${gate.round} 轮`;
};

const GATE_RANK: Record<DockGate['type'], number> = {
  quota_blocked: 1,
  review_escalation: 2,
  staffing_proposal: 3,
};
export function ActionDock() {
  const { respondApproval, decideReviewEscalation, clearActionDockFocus, pushNotice } = useSwarmActions();
  const assignments = useSwarmSelector((s) => s.snapshot?.assignments);
  const attention = useSwarmSelector((s) => s.snapshot?.attention);
  const actionDockFocus = useSwarmSelector((s) => s.actionDockFocus);
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>(loadExpanded);
  const [focusGateSeq, setFocusGateSeq] = useState<BoardSeq | null>(null);
  const [quickBusy, setQuickBusy] = useState(false);

  const taskId = useSwarmSelector((s) => s.snapshot?.task.id ?? null);
  const expanded = taskId ? expandedMap[taskId] === true : false;
  const setExpanded = useCallback(
    (next: boolean) => {
      if (!taskId) return;
      setExpandedMap((prev) => {
        const merged = { ...prev, [taskId]: next };
        try {
          window.localStorage?.setItem(EXPANDED_KEY, JSON.stringify(merged));
        } catch {
          /* noop */
        }
        return merged;
      });
    },
    [taskId],
  );

  const pendingApprovals = attentionApprovals(attention);
  const pendingGates = useMemo<PendingGateEntry[]>(
    () =>
      attentionGates(attention)
        .flatMap((item) => {
          const gate = item.detail;
          if (item.lane === 'lead' || gate.type === 'ask_user') return [];
          return [{ id: item.id, taskId: item.taskId, gate, countsAsTodo: item.countsAsTodo }];
        })
        .sort((a, b) => GATE_RANK[a.gate.type] - GATE_RANK[b.gate.type] || a.id - b.id),
    [attention],
  );

  // A jump from elsewhere (e.g. a delivery's 处理决定) lands on that exact card: expanded, scrolled and focused,
  // never on whichever todo happens to sort first. A target that is no longer pending gets feedback instead.
  useEffect(() => {
    if (!actionDockFocus || actionDockFocus.taskId !== taskId) return;
    clearActionDockFocus();
    if (!pendingGates.some((entry) => entry.id === actionDockFocus.gateSeq)) {
      pushNotice('info', '这项决定已处理或已失效，无需再操作', taskId);
      return;
    }
    setExpanded(true);
    setFocusGateSeq(actionDockFocus.gateSeq);
  }, [actionDockFocus, taskId, pendingGates, setExpanded, clearActionDockFocus, pushNotice]);

  useEffect(() => {
    if (!expanded || focusGateSeq === null) return;
    const el = document.getElementById(`action-dock-gate-${focusGateSeq}`);
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    el?.focus({ preventScroll: true });
    setFocusGateSeq(null);
  }, [expanded, focusGateSeq]);

  const counted = pendingApprovals.length + pendingGates.filter((item) => item.countsAsTodo).length;
  const total = pendingApprovals.length + pendingGates.length;
  if (!taskId || total === 0) return null;

  const topApproval = pendingApprovals[0] ?? null;
  const topGate = pendingGates[0] ?? null;
  const topTitle = topApproval ? `需要审批：${topApproval.title}` : topGate ? gateTitle(topGate.gate) : '';

  const quick = async (fn: () => Promise<void>) => {
    if (quickBusy) return;
    setQuickBusy(true);
    try {
      await fn();
    } catch {
      setExpanded(true);
    } finally {
      setQuickBusy(false);
    }
  };

  let primary = { label: '去处理', onClick: () => setExpanded(true) };
  if (topApproval) {
    primary = topApproval.hardGate
      ? { label: '查看', onClick: () => setExpanded(true) }
      : { label: '仅这一次', onClick: () => void quick(() => respondApproval(topApproval.id, 'allow_once')) };
  } else if (topGate?.gate.type === 'review_escalation') {
    const { taskId: tid, id } = topGate;
    primary = { label: '退回继续修复', onClick: () => void quick(() => decideReviewEscalation(tid, id, 'reopen')) };
  }

  return (
    <div data-testid="composer-action-dock" className="shrink-0 bg-background px-6 pt-2 pb-0.5">
      <div className="mx-auto max-w-[780px] overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 bg-surface px-3.5 py-1.5">
          <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <ShieldAlert className="size-3.5 text-warning-subtle-foreground" />
            <span>{counted > 0 ? '待你处理' : '待确认'}</span>
            <Badge variant="default" className="h-4 min-w-4 px-1 py-0 text-2xs font-semibold tabular-nums">
              {counted > 0 ? counted : total}
            </Badge>
          </div>
          <div data-testid="action-dock-top-title" className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={topTitle}>
            <MarkdownContent content={topTitle} inline />
          </div>
          {!expanded && (
            <Button
              type="button"
              size="sm"
              disabled={quickBusy}
              onClick={primary.onClick}
              className="h-6 shrink-0 whitespace-nowrap rounded-sm px-2.5 text-xs"
            >
              {quickBusy ? '处理中…' : primary.label}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => setExpanded(!expanded)}
            className="h-6 shrink-0 gap-0.5 rounded-sm px-1.5 text-2xs text-muted-foreground hover:text-foreground"
          >
            <span>{expanded ? '收起' : '展开'}</span>
            {expanded ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          </Button>
        </div>

        {expanded && (
          <div data-testid="action-dock-body" className="max-h-[30vh] space-y-3 overflow-y-auto border-t border-border p-3">
            {pendingApprovals.length > 0 && <ApprovalGroups approvals={pendingApprovals} compact />}
            {pendingGates.map(({ id, taskId, gate }, index) => (
              <div
                key={`gate-${id}`}
                id={`action-dock-gate-${id}`}
                data-testid={`action-dock-gate-${id}`}
                role="group"
                tabIndex={-1}
                aria-label={gateLabel(gate, assignments)}
                className={cn(
                  'rounded-lg outline-none focus:ring-2 focus:ring-ring/60',
                  (index > 0 || pendingApprovals.length > 0) && 'border-t border-border pt-3',
                )}
              >
                {gate.type === 'staffing_proposal' && <StaffingCard taskId={taskId} proposalSeq={id} payload={gate} inDock />}
                {gate.type === 'review_escalation' && <ReviewEscalationCard taskId={taskId} gateSeq={id} payload={gate} inDock />}
                {gate.type === 'quota_blocked' && <QuotaBlockedCard taskId={taskId} gateSeq={id} payload={gate} inDock />}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
