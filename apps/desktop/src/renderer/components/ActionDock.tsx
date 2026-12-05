import { useCallback, useMemo, useState } from 'react';
import { ChevronDown, ChevronUp, ShieldAlert } from 'lucide-react';
import {
  parseGatePayload, type BoardEvent, type FieldRecordGatePayload, type QuotaBlockedPayload,
  type ReviewEscalationPayload, type StaffingProposalPayload,
} from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { ApprovalGroups } from './cards/ApprovalGroups';
import { StaffingCard } from './cards/StaffingCard';
import { ReviewEscalationCard } from './cards/ReviewEscalationCard';
import { FieldRecordCard } from './cards/FieldRecordCard';
import { QuotaBlockedCard } from './cards/QuotaBlockedCard';
import { MarkdownContent } from './MarkdownContent';

const EXPANDED_KEY = 'swarmide:actionDockExpanded:v1';
const loadExpanded = (): Record<string, boolean> => {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem(EXPANDED_KEY) || '{}') as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch { return {}; }
};

type DockGate = StaffingProposalPayload | ReviewEscalationPayload | FieldRecordGatePayload | QuotaBlockedPayload;
interface PendingGateEntry { event: BoardEvent; gate: DockGate; }
const GATE_RANK: Record<DockGate['type'], number> = { quota_blocked: 1, review_escalation: 2, staffing_proposal: 3, field_record: 9 };

const gateTitle = (g: DockGate): string =>
  g.type === 'quota_blocked' ? `@${g.seatHandle} 的额度已用完`
    : g.type === 'review_escalation' ? `审查升级：@${g.authorHandle} 的交付仍有 ${g.blockers.length} 条阻断`
      : g.type === 'staffing_proposal' ? `招聘提议：${g.rows.length} 个职位待批准`
        : `实测记录待确认：@${g.record.seatHandle}`;

export function ActionDock() {
  const { respondApproval, decideReviewEscalation } = useSwarmActions();
  const { snapshot, boardEvents } = useShallowSwarm((s) => ({ snapshot: s.snapshot, boardEvents: s.boardEvents }));
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>(loadExpanded);
  const [quickBusy, setQuickBusy] = useState(false);

  const taskId = snapshot?.task.id ?? null;
  const expanded = taskId ? expandedMap[taskId] === true : false;
  const setExpanded = useCallback((next: boolean) => {
    if (!taskId) return;
    setExpandedMap((prev) => {
      const merged = { ...prev, [taskId]: next };
      try { window.localStorage?.setItem(EXPANDED_KEY, JSON.stringify(merged)); } catch { /* noop */ }
      return merged;
    });
  }, [taskId]);

  const pendingApprovals = snapshot?.pendingApprovals ?? [];
  const pendingGates = useMemo<PendingGateEntry[]>(() => {
    if (!snapshot) return [];
    const list: PendingGateEntry[] = [];
    const events = snapshot.pendingDecisionGates
      ? [...snapshot.pendingDecisionGates.map((g) => g.event), ...boardEvents.filter((e) => e.kind === 'gate' && (e.payload as { type?: string } | null)?.type === 'field_record')]
      : boardEvents;
    for (const ev of events) {
      if (ev.taskId !== snapshot.task.id) continue;
      const gate = parseGatePayload(ev.payload);
      if (!gate || ('decisionOwner' in gate && gate.decisionOwner === 'lead')) continue;
      if (
        (gate.type === 'staffing_proposal' && gate.status === 'pending') ||
        (gate.type === 'review_escalation' && gate.status === 'pending' && !gate.resolution) ||
        (gate.type === 'quota_blocked' && gate.status === 'pending') ||
        (gate.type === 'field_record' && !gate.record.confirmedByUser)
      ) list.push({ event: ev, gate });
    }
    return list.sort((a, b) => GATE_RANK[a.gate.type] - GATE_RANK[b.gate.type] || a.event.seq - b.event.seq);
  }, [snapshot, boardEvents]);

  const counted = pendingApprovals.length + pendingGates.filter((g) => g.gate.type !== 'field_record').length;
  const total = pendingApprovals.length + pendingGates.length;
  if (!snapshot || total === 0) return null;

  const topApproval = pendingApprovals[0] ?? null;
  const topGate = pendingGates[0] ?? null;
  const topTitle = topApproval ? `需要审批：${topApproval.title}` : topGate ? gateTitle(topGate.gate) : '';

  const quick = async (fn: () => Promise<void>) => {
    if (quickBusy) return;
    setQuickBusy(true);
    try { await fn(); } catch { setExpanded(true); } finally { setQuickBusy(false); }
  };

  let primary = { label: '去处理', onClick: () => setExpanded(true) };
  if (topApproval) {
    primary = topApproval.hardGate
      ? { label: '查看', onClick: () => setExpanded(true) }
      : { label: '仅这一次', onClick: () => void quick(() => respondApproval(topApproval.id, 'allow_once')) };
  } else if (topGate?.gate.type === 'review_escalation') {
    const { taskId: tid, seq } = topGate.event;
    primary = { label: '退回继续修复', onClick: () => void quick(() => decideReviewEscalation(tid, seq, 'reopen')) };
  }

  return (
    <div data-testid="composer-action-dock" className="shrink-0 bg-background px-6 pt-2 pb-0.5">
      <div className="mx-auto max-w-[780px] rounded-2xl border border-border bg-card shadow-sm overflow-hidden">
        <div className="flex items-center gap-2 px-3.5 py-1.5 bg-secondary/50">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground shrink-0">
            <ShieldAlert className="size-3.5 text-warning-subtle-foreground" />
            <span>{counted > 0 ? '待你处理' : '待确认'}</span>
            <Badge variant="default" className="h-4 min-w-4 px-1 py-0 text-2xs font-semibold tabular-nums">{counted > 0 ? counted : total}</Badge>
          </div>
          <div data-testid="action-dock-top-title" className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={topTitle}>
            <MarkdownContent content={topTitle} inline />
          </div>
          {!expanded && (
            <Button type="button" size="sm" disabled={quickBusy} onClick={primary.onClick} className="h-6 shrink-0 rounded-sm px-2.5 text-xs whitespace-nowrap">
              {quickBusy ? '处理中…' : primary.label}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={() => setExpanded(!expanded)} className="h-6 shrink-0 gap-0.5 rounded-sm px-1.5 text-2xs text-muted-foreground hover:text-foreground">
            <span>{expanded ? '收起' : '展开'}</span>
            {expanded ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          </Button>
        </div>

        {expanded && (
          <div data-testid="action-dock-body" className="max-h-[30vh] overflow-y-auto p-3 space-y-3 border-t border-border">
            {pendingApprovals.length > 0 && <ApprovalGroups approvals={pendingApprovals} compact />}
            {pendingGates.map(({ event, gate }, index) => (
              <div key={`gate-${event.seq}`} className={cn((index > 0 || pendingApprovals.length > 0) && 'pt-3 border-t border-border')}>
                {gate.type === 'staffing_proposal' && <StaffingCard taskId={event.taskId} proposalSeq={event.seq} payload={gate} inDock />}
                {gate.type === 'review_escalation' && <ReviewEscalationCard taskId={event.taskId} gateSeq={event.seq} payload={gate} inDock />}
                {gate.type === 'quota_blocked' && <QuotaBlockedCard taskId={event.taskId} gateSeq={event.seq} payload={gate} inDock />}
                {gate.type === 'field_record' && <FieldRecordCard record={gate.record} inDock />}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
