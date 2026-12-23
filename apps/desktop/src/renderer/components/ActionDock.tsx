import { attentionApprovals, attentionGates } from '../store/taskState';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import {
  type ApprovalRequest,
  type AssignmentView,
  type BoardSeq,
  type QuotaBlockedPayload,
  type ReviewEscalationPayload,
  type StaffingProposalPayload,
  type TaskId,
} from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { ApprovalGroups, partitionApprovals } from './cards/ApprovalGroups';
import { StaffingCard } from './cards/StaffingCard';
import { ReviewEscalationCard } from './cards/ReviewEscalationCard';
import { QuotaBlockedCard } from './cards/QuotaBlockedCard';
import { MarkdownContent } from './MarkdownContent';

const COLLAPSED_KEY = 'swarmide:actionDockCollapsed:v1';
/** After a decision the next item takes the same spot: ignore input briefly so a double click cannot decide it too. */
const SETTLE_MS = 400;
const loadCollapsed = (): Record<string, boolean> => {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem(COLLAPSED_KEY) || '{}') as unknown;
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

/** One screenful of the dock: approvals that may be decided together, or a single gate. */
type DockPage =
  | { key: string; kind: 'approvals'; title: string; approvals: ApprovalRequest[] }
  | { key: string; kind: 'gate'; title: string; entry: PendingGateEntry };

function buildPages(approvals: readonly ApprovalRequest[], gates: readonly PendingGateEntry[]): DockPage[] {
  const { strict, groups } = partitionApprovals(approvals);
  const approvalPage = (key: string, list: ApprovalRequest[]): DockPage => ({
    key: `approval:${key}`,
    kind: 'approvals',
    title: `需要审批：${list[0]!.title}`,
    approvals: list,
  });
  return [
    ...strict.map((a) => approvalPage(a.id, [a])),
    ...groups.map(([key, list]) => approvalPage(key, list)),
    ...gates.map((entry): DockPage => ({ key: `gate:${entry.id}`, kind: 'gate', title: gateTitle(entry.gate), entry })),
  ];
}

/**
 * 待你处理, joined to the top of the composer. It shows one item at a time in full, so nothing can be approved
 * without its command or reasons on screen; collapsed, it only names the item and offers no decision.
 */
export function ActionDock() {
  const { clearActionDockFocus, pushNotice } = useSwarmActions();
  const assignments = useSwarmSelector((s) => s.snapshot?.assignments);
  const attention = useSwarmSelector((s) => s.snapshot?.attention);
  const actionDockFocus = useSwarmSelector((s) => s.actionDockFocus);
  const taskId = useSwarmSelector((s) => s.snapshot?.task.id ?? null);
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>(loadCollapsed);
  const [focusGateSeq, setFocusGateSeq] = useState<BoardSeq | null>(null);
  const [position, setPosition] = useState<{ key: string | null; index: number }>({ key: null, index: 0 });
  const [settling, setSettling] = useState(false);

  const expanded = !(taskId && collapsedMap[taskId]);
  const setExpanded = useCallback(
    (next: boolean) => {
      if (!taskId) return;
      setCollapsedMap((prev) => {
        const merged = { ...prev, [taskId]: !next };
        try {
          window.localStorage?.setItem(COLLAPSED_KEY, JSON.stringify(merged));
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
  const pages = buildPages(pendingApprovals, pendingGates);

  // The page follows its item, not its index: a new arrival never swaps the card under the pointer. Once the item
  // is decided, the one that moved into its place is shown.
  const held = pages.findIndex((p) => p.key === position.key);
  const index = held >= 0 ? held : Math.min(position.index, Math.max(0, pages.length - 1));
  const page = pages[index] ?? null;
  const pageKey = page?.key ?? null;

  useEffect(() => setPosition({ key: null, index: 0 }), [taskId]);
  useEffect(() => {
    if (position.key === pageKey && position.index === index) return;
    if (position.key !== null && position.key !== pageKey && pageKey !== null) setSettling(true);
    setPosition({ key: pageKey, index });
  }, [position, pageKey, index]);
  useEffect(() => {
    if (!settling) return;
    const timer = setTimeout(() => setSettling(false), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settling, pageKey]);

  // A jump from elsewhere (e.g. a delivery's 处理决定) lands on that exact card: expanded, scrolled and focused,
  // never on whichever todo happens to sort first. A target that is no longer pending gets feedback instead.
  useEffect(() => {
    if (!actionDockFocus || actionDockFocus.taskId !== taskId) return;
    clearActionDockFocus();
    if (!pendingGates.some((entry) => entry.id === actionDockFocus.gateSeq)) {
      pushNotice('info', '这项决定已处理或已失效，无需再操作', taskId);
      return;
    }
    const key = `gate:${actionDockFocus.gateSeq}`;
    setPosition({
      key,
      index: buildPages(pendingApprovals, pendingGates).findIndex((p) => p.key === key),
    });
    setExpanded(true);
    setFocusGateSeq(actionDockFocus.gateSeq);
  }, [actionDockFocus, taskId, pendingApprovals, pendingGates, setExpanded, clearActionDockFocus, pushNotice]);

  useEffect(() => {
    if (!expanded || focusGateSeq === null) return;
    const el = document.getElementById(`action-dock-gate-${focusGateSeq}`);
    if (!el) return;
    el.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    el.focus({ preventScroll: true });
    setFocusGateSeq(null);
  }, [expanded, focusGateSeq, pageKey]);

  const counted = pendingApprovals.length + pendingGates.filter((item) => item.countsAsTodo).length;
  if (!taskId || !page) return null;

  const goTo = (next: number) => {
    const target = pages[next];
    if (target) setPosition({ key: target.key, index: next });
  };

  return (
    <section data-testid="composer-action-dock" data-dock aria-label="待你处理" className="px-2.5 pt-1.5 pb-2.5">
      <div className="flex h-7 items-center gap-2">
        <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <span>{counted > 0 ? '待你处理' : '待确认'}</span>
          <Badge variant="default" className="h-4 min-w-4 px-1 py-0 text-2xs font-semibold tabular-nums">
            {counted > 0 ? counted : pendingApprovals.length + pendingGates.length}
          </Badge>
        </div>
        <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {!expanded && (
            <span data-testid="action-dock-top-title" title={page.title}>
              <MarkdownContent content={page.title} inline />
            </span>
          )}
        </div>
        {expanded && pages.length > 1 && (
          <div className="flex shrink-0 items-center text-xs text-muted-foreground tabular-nums">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="上一项"
              disabled={index === 0}
              onClick={() => goTo(index - 1)}
              className="size-6"
            >
              <ChevronLeft className="size-3.5" />
            </Button>
            <span data-testid="action-dock-position">
              {index + 1} / {pages.length}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="下一项"
              disabled={index === pages.length - 1}
              onClick={() => goTo(index + 1)}
              className="size-6"
            >
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
          className="h-6 shrink-0 gap-0.5 rounded-sm px-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          <span>{expanded ? '收起' : '展开'}</span>
          {expanded ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
        </Button>
      </div>

      {/* Every page stays mounted: cards hold unsaved edits (e.g. a staffing proposal's rows) that paging or collapsing must not drop. */}
      {pages.map((p) => {
        const shown = expanded && p.key === page.key;
        return (
          <div
            key={p.key}
            data-testid={shown ? 'action-dock-body' : undefined}
            hidden={!shown}
            inert={settling}
            className="max-h-[30vh] overflow-y-auto pt-1"
          >
            {p.kind === 'approvals' ? (
              <ApprovalGroups approvals={p.approvals} inDock />
            ) : (
              <div
                id={`action-dock-gate-${p.entry.id}`}
                data-testid={`action-dock-gate-${p.entry.id}`}
                role="group"
                tabIndex={-1}
                aria-label={gateLabel(p.entry.gate, assignments)}
                className="rounded-lg p-1 outline-none focus:ring-2 focus:ring-inset focus:ring-ring/60"
              >
                <GateCard entry={p.entry} />
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}

function GateCard({ entry: { gate, taskId, id } }: { entry: PendingGateEntry }) {
  switch (gate.type) {
    case 'staffing_proposal':
      return <StaffingCard taskId={taskId} proposalSeq={id} payload={gate} inDock />;
    case 'review_escalation':
      return <ReviewEscalationCard taskId={taskId} gateSeq={id} payload={gate} inDock />;
    case 'quota_blocked':
      return <QuotaBlockedCard taskId={taskId} gateSeq={id} payload={gate} inDock />;
  }
}
