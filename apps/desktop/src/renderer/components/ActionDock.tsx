import { useCallback, useMemo, useRef, useState } from 'react';
import { BookCheck, ChevronDown, ChevronUp, ShieldAlert, Sparkles } from 'lucide-react';
import {
  PROFILE_CLAIM_KIND_LABEL, ROLE_CATEGORY_LABEL, parseGatePayload,
  type BoardEvent, type BoardSeq, type ExpectedFieldRecordDraft, type FieldRecordBatchDecision,
  type FieldRecordBatchGatePayload, type FieldRecordGatePayload, type ProfileClaimStatus,
  type ProfileUpdateDiffLine, type ProfileUpdateProposalPayload, type QuotaBlockedPayload,
  type ReviewEscalationPayload, type StaffingProposalPayload, type TaskId,
} from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { ApprovalGroups } from './cards/ApprovalGroups';
import { CardIconBadge, FeedbackLine } from './cards/cardPrimitives';
import { StaffingCard } from './cards/StaffingCard';
import { ReviewEscalationCard } from './cards/ReviewEscalationCard';
import { FieldRecordCard } from './cards/FieldRecordCard';
import { QuotaBlockedCard } from './cards/QuotaBlockedCard';
import { DIFF_OP_LABEL, RECORD_STATUS_LABEL, isRpcConflict, recordStatusOf } from './cards/talentShared';
import { MarkdownContent } from './MarkdownContent';
import { errorMessage, useMountedRef } from './shared';

const EXPANDED_KEY = 'swarmide:actionDockExpanded:v1';
const loadExpanded = (): Record<string, boolean> => {
  try {
    const parsed = JSON.parse(window.localStorage?.getItem(EXPANDED_KEY) || '{}') as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch { return {}; }
};

type DockGate =
  | StaffingProposalPayload | ReviewEscalationPayload | FieldRecordGatePayload
  | FieldRecordBatchGatePayload | ProfileUpdateProposalPayload | QuotaBlockedPayload;
interface PendingGateEntry { event: BoardEvent; gate: DockGate; }

const GATE_RANK: Record<DockGate['type'], number> = {
  quota_blocked: 1, review_escalation: 2, staffing_proposal: 3,
  profile_update_proposal: 7, field_record_batch: 8, field_record: 9,
};
const BOARD_ONLY_GATE_TYPES = new Set(['field_record', 'field_record_batch', 'profile_update_proposal']);
const isConfirmationGate = (type: DockGate['type']): boolean =>
  type === 'field_record' || type === 'field_record_batch' || type === 'profile_update_proposal';
const DOCK_CLAIM_STATUS: Record<ProfileClaimStatus, string> = {
  observation: '观察期', stable: '稳定画像', archived: '已归档', stale: '待复核',
};

function formatDockDiffStatus(line: ProfileUpdateDiffLine): { label: string; highlightStable: boolean } | null {
  const before = line.statusBefore ? DOCK_CLAIM_STATUS[line.statusBefore] : null;
  const after = line.statusAfter ? DOCK_CLAIM_STATUS[line.statusAfter] : null;
  const highlightStable = line.statusAfter === 'stable';
  if (before && after && line.statusBefore !== line.statusAfter) return { label: `${before} → ${after}`, highlightStable };
  if (!before && after) return { label: highlightStable ? `直写${after}` : `目标：${after}`, highlightStable };
  return after ? { label: after, highlightStable } : before ? { label: before, highlightStable: false } : null;
}

const gateTitle = (g: DockGate): string => {
  if (g.type === 'quota_blocked') return `@${g.seatHandle} 的额度已用完`;
  if (g.type === 'review_escalation') return `审查升级：@${g.authorHandle} 的交付仍有 ${g.blockers.length} 条阻断`;
  if (g.type === 'staffing_proposal') return `招聘提议：${g.rows.length} 个职位待批准`;
  if (g.type === 'profile_update_proposal') return `画像变更提议：${g.profileKey}（${g.diff.length} 项）`;
  if (g.type === 'field_record_batch') {
    const count = g.records.filter((r) => recordStatusOf(r) === 'draft').length || g.records.length;
    const handles = [...new Set(g.records.map((r) => `@${r.seatHandle}`))].join('、');
    return handles ? `实测记录待确认：${count} 条（${handles}）` : `实测记录待确认：${count} 条`;
  }
  return `实测记录待确认：@${g.record.seatHandle}`;
};

function useDockDecision<D extends string>() {
  const { refreshActiveSnapshot } = useSwarmActions();
  const [submitting, setSubmitting] = useState<D | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lockRef = useRef(false);
  const mountedRef = useMountedRef();
  const run = async (decision: D, fn: () => Promise<unknown>) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSubmitting(decision);
    setError(null);
    try {
      await fn();
    } catch (err) {
      if (isRpcConflict(err)) await refreshActiveSnapshot().catch(() => {});
      if (!mountedRef.current) return;
      lockRef.current = false;
      setSubmitting(null);
      setError(errorMessage(err));
    }
  };
  return { submitting, error, run };
}

function FieldRecordBatchDockItem({ taskId, gateSeq, payload }: { taskId: TaskId; gateSeq: BoardSeq; payload: FieldRecordBatchGatePayload }) {
  const { decideFieldRecordBatch } = useSwarmActions();
  const { submitting, error, run } = useDockDecision<FieldRecordBatchDecision>();
  const draftRecords = payload.records.filter((r) => recordStatusOf(r) === 'draft');
  const decide = (decision: FieldRecordBatchDecision) => {
    const expectedDrafts: ExpectedFieldRecordDraft[] = draftRecords.map((r) => ({ recordId: r.id, summary: r.summary }));
    void run(decision, () => decideFieldRecordBatch({ taskId, gateSeq, decision, expectedDrafts }));
  };

  return (
    <div data-testid={`field-record-batch-dock-${gateSeq}`} className="space-y-2">
      <div className="flex items-center gap-2">
        <CardIconBadge tone="success"><BookCheck className="size-3.5" /></CardIconBadge>
        <span className="text-ui font-semibold text-foreground">实测记录批量确认</span>
        <Badge variant="muted" className="shrink-0">{draftRecords.length || payload.records.length} 条</Badge>
      </div>
      <div className="divide-y divide-border rounded-lg border border-border bg-muted/30 text-xs">
        {payload.records.map((rec) => {
          const st = recordStatusOf(rec);
          return (
            <div key={rec.id} className="space-y-0.5 px-3 py-2">
              <div className="flex flex-wrap items-center gap-1.5 text-2xs text-muted-foreground">
                <span className="font-semibold text-foreground">@{rec.seatHandle}</span>
                {rec.roleCategory && <Badge variant="muted">{ROLE_CATEGORY_LABEL[rec.roleCategory]}</Badge>}
                {st !== 'draft' && <Badge variant="outline">{RECORD_STATUS_LABEL[st]}</Badge>}
                {rec.profileKey && <span className="font-mono">{rec.profileKey}</span>}
                {rec.effort && <span>· {rec.effort}</span>}
              </div>
              <div className="text-foreground"><MarkdownContent content={rec.summary} compact preserveLineBreaks /></div>
            </div>
          );
        })}
      </div>
      <FeedbackLine text={error} />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => decide('ignore_all')}>{submitting === 'ignore_all' ? '处理中…' : '全部忽略'}</Button>
        <Button type="button" size="sm" disabled={submitting !== null} onClick={() => decide('confirm_all')}>{submitting === 'confirm_all' ? '写入中…' : '全部确认写入'}</Button>
      </div>
    </div>
  );
}

function ProfileProposalDockItem({ taskId, gateSeq, payload }: { taskId: TaskId; gateSeq: BoardSeq; payload: ProfileUpdateProposalPayload }) {
  const { decideProfileProposal } = useSwarmActions();
  const { submitting, error, run } = useDockDecision<'approve' | 'reject'>();
  const decide = (decision: 'approve' | 'reject') => void run(decision, () => decideProfileProposal({ taskId, gateSeq, decision }));
  const writesStable = payload.diff.some((d) => d.statusAfter === 'stable');

  return (
    <div data-testid={`profile-proposal-dock-${gateSeq}`} className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <CardIconBadge tone="info"><Sparkles className="size-3.5" /></CardIconBadge>
          <span className="text-ui font-semibold text-foreground">模型画像变更提议</span>
          <span className="truncate font-mono text-2xs text-muted-foreground">{payload.profileKey}</span>
          {writesStable && <Badge variant="warning" className="shrink-0">写入稳定画像</Badge>}
        </div>
        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{payload.diff.length} 项变更 · 引用 {payload.evidenceRecordIds.length} 条实测</span>
      </div>
      <div className="text-xs text-muted-foreground"><MarkdownContent content={payload.rationale} compact preserveLineBreaks /></div>
      <div className="divide-y divide-border rounded-lg border border-border bg-muted/30 text-xs">
        {payload.diff.map((line, idx) => {
          const status = formatDockDiffStatus(line);
          return (
            <div key={`${line.op}-${line.kind}-${idx}`} className="flex flex-wrap items-start gap-2 px-3 py-1.5">
              <Badge variant="muted" className="mt-0.5 shrink-0">{DIFF_OP_LABEL[line.op]}</Badge>
              <Badge variant="secondary" className="mt-0.5 shrink-0">{PROFILE_CLAIM_KIND_LABEL[line.kind]}</Badge>
              {status && <Badge variant={status.highlightStable ? 'warning' : 'outline'} className="mt-0.5 shrink-0">{status.label}</Badge>}
              <div className="min-w-0 flex-1 text-foreground">
                {line.before && line.after && line.before !== line.after
                  ? <span><span className="text-muted-foreground line-through">{line.before}</span> → <span>{line.after}</span></span>
                  : <span>{line.after ?? line.before ?? ''}</span>}
              </div>
            </div>
          );
        })}
      </div>
      <FeedbackLine text={error} />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => decide('reject')}>{submitting === 'reject' ? '处理中…' : '拒绝'}</Button>
        <Button type="button" size="sm" disabled={submitting !== null} onClick={() => decide('approve')}>{submitting === 'approve' ? '应用中…' : writesStable ? '批准并写入稳定画像' : '批准变更'}</Button>
      </div>
    </div>
  );
}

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
    const events: BoardEvent[] = [
      ...(snapshot.pendingDecisionGates?.map((g) => g.event) ?? []),
      ...(snapshot.pendingTalentGates ?? []),
      ...(snapshot.pendingDecisionGates && snapshot.pendingTalentGates
        ? boardEvents.filter((e) => e.kind === 'gate' && (e.payload as { type?: unknown } | null)?.type === 'field_record')
        : snapshot.pendingDecisionGates
          ? boardEvents.filter((e) => e.kind === 'gate' && BOARD_ONLY_GATE_TYPES.has(String((e.payload as { type?: unknown } | null)?.type ?? '')))
          : boardEvents),
    ];
    const list: PendingGateEntry[] = [];
    const seenSeqs = new Set<number>();
    for (const ev of events) {
      if (ev.taskId !== snapshot.task.id || seenSeqs.has(ev.seq)) continue;
      seenSeqs.add(ev.seq);
      const gate = parseGatePayload(ev.payload);
      if (!gate || ('decisionOwner' in gate && gate.decisionOwner === 'lead')) continue;
      if (
        (gate.type === 'staffing_proposal' && gate.status === 'pending') ||
        (gate.type === 'review_escalation' && gate.status === 'pending' && !gate.resolution) ||
        (gate.type === 'quota_blocked' && gate.status === 'pending') ||
        (gate.type === 'field_record' && !gate.record.confirmedByUser) ||
        (gate.type === 'field_record_batch' && gate.status === 'pending') ||
        (gate.type === 'profile_update_proposal' && gate.status === 'pending')
      ) list.push({ event: ev, gate });
    }
    return list.sort((a, b) => GATE_RANK[a.gate.type] - GATE_RANK[b.gate.type] || a.event.seq - b.event.seq);
  }, [snapshot, boardEvents]);

  const counted = pendingApprovals.length + pendingGates.filter((g) => !isConfirmationGate(g.gate.type)).length;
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
      <div className="mx-auto max-w-[780px] overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
        <div className="flex items-center gap-2 bg-secondary/50 px-3.5 py-1.5">
          <div className="flex shrink-0 items-center gap-1.5 text-xs font-medium text-foreground">
            <ShieldAlert className="size-3.5 text-warning-subtle-foreground" />
            <span>{counted > 0 ? '待你处理' : '待确认'}</span>
            <Badge variant="default" className="h-4 min-w-4 px-1 py-0 text-2xs font-semibold tabular-nums">{counted > 0 ? counted : total}</Badge>
          </div>
          <div data-testid="action-dock-top-title" className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={topTitle}>
            <MarkdownContent content={topTitle} inline />
          </div>
          {!expanded && (
            <Button type="button" size="sm" disabled={quickBusy} onClick={primary.onClick} className="h-6 shrink-0 whitespace-nowrap rounded-sm px-2.5 text-xs">
              {quickBusy ? '处理中…' : primary.label}
            </Button>
          )}
          <Button type="button" variant="ghost" size="sm" onClick={() => setExpanded(!expanded)} className="h-6 shrink-0 gap-0.5 rounded-sm px-1.5 text-2xs text-muted-foreground hover:text-foreground">
            <span>{expanded ? '收起' : '展开'}</span>
            {expanded ? <ChevronDown className="size-3" /> : <ChevronUp className="size-3" />}
          </Button>
        </div>

        {expanded && (
          <div data-testid="action-dock-body" className="max-h-[30vh] space-y-3 overflow-y-auto border-t border-border p-3">
            {pendingApprovals.length > 0 && <ApprovalGroups approvals={pendingApprovals} compact />}
            {pendingGates.map(({ event, gate }, index) => (
              <div key={`gate-${event.seq}`} className={cn((index > 0 || pendingApprovals.length > 0) && 'border-t border-border pt-3')}>
                {gate.type === 'staffing_proposal' && <StaffingCard taskId={event.taskId} proposalSeq={event.seq} payload={gate} inDock />}
                {gate.type === 'review_escalation' && <ReviewEscalationCard taskId={event.taskId} gateSeq={event.seq} payload={gate} inDock />}
                {gate.type === 'quota_blocked' && <QuotaBlockedCard taskId={event.taskId} gateSeq={event.seq} payload={gate} inDock />}
                {gate.type === 'field_record' && <FieldRecordCard record={gate.record} inDock />}
                {gate.type === 'field_record_batch' && <FieldRecordBatchDockItem taskId={event.taskId} gateSeq={event.seq} payload={gate} />}
                {gate.type === 'profile_update_proposal' && <ProfileProposalDockItem taskId={event.taskId} gateSeq={event.seq} payload={gate} />}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
