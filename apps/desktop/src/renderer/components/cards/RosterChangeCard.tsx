import { useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Check, CheckCircle2, CircleSlash, Loader2, UserCog, X, XCircle } from 'lucide-react';
import type {
  BoardEvent, BoardSeq, RosterChangeGatePayload, RosterChangePlanItem, SeatRevisedItem, SeatRevisedPayload, TaskId,
} from '@swarmide/shared';
import { Badge, Button, type BadgeProps, FeedbackLine } from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../../store/SwarmContext';
import { SeatAvatar } from '../../lib/avatars';
import { MarkdownContent } from '../MarkdownContent';
import { EphemeralTag } from '../EphemeralTag';
import { ActivityDisclosure } from '../timeline/ActivityRow';
import { payloadRecord } from '../timeline/mainline';
import { errorMessage, useMountedRef } from '../shared';
import { DecisionCardHeader, CardShell, ReceiptDot } from './cardPrimitives';
import { isRpcConflict } from './talentShared';

type Decision = 'approve' | 'reject';
type ChangeItem = Pick<RosterChangePlanItem, 'kind' | 'scope'> & { promoted: boolean; mergeIntoHandle?: string };

/** 变更类型标签：转正 / 修订 / 合并 / 解雇。 */
function changeKind(item: ChangeItem): { label: string; variant: NonNullable<BadgeProps['variant']> } {
  if (item.kind === 'dismiss') {
    return item.mergeIntoHandle ? { label: `合并入 @${item.mergeIntoHandle}`, variant: 'warning' } : { label: '解雇', variant: 'destructive' };
  }
  return item.promoted ? { label: '转正', variant: 'success' } : { label: '修订', variant: 'info' };
}

const planChangeItem = (it: RosterChangePlanItem): ChangeItem => ({
  kind: it.kind, scope: it.scope, promoted: it.patch?.ephemeral === false, mergeIntoHandle: it.dismiss?.mergeIntoHandle,
});

function ChangeRow({ handle, ephemeral, item, summary, footnote, extra }: {
  handle: string; ephemeral: boolean; item: ChangeItem; summary: string[]; footnote?: string | null; extra?: ReactNode;
}) {
  const kind = changeKind(item);
  return (
    <div data-testid={`roster-change-item-${handle}`} className="space-y-1 px-3 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <SeatAvatar handle={handle} size={18} />
        <span className="shrink-0 text-ui font-semibold text-foreground">@{handle}</span>
        {ephemeral && <EphemeralTag />}
        <Badge variant={kind.variant} className="shrink-0">{kind.label}</Badge>
        <span className="text-2xs text-muted-foreground">{item.scope === 'workspace' ? '花名册' : '仅本任务'}</span>
      </div>
      {summary.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-6 text-xs text-foreground">
          {summary.map((line, i) => <li key={i}><MarkdownContent content={line} inline /></li>)}
        </ul>
      )}
      {extra}
      {footnote && <div className="pl-6 text-2xs text-muted-foreground">{footnote}</div>}
    </div>
  );
}

function planFootnote(it: RosterChangePlanItem): string | null {
  const parts: string[] = [];
  if (it.affectedTasks.length > 0) parts.push(`涉及 ${it.affectedTasks.length} 个任务`);
  if (it.experienceCount) parts.push(`迁移 ${it.experienceCount} 条经验`);
  return parts.length ? parts.join(' · ') : null;
}

/**
 * 自动放行命令按结构化 patch 展示批准后的完整名单：批准后这些命令会跳过常规审批，
 * 因此必须让审批人看清是清空、新增还是保留。`before` 为当前成员名单（仅待批卡可得）。
 */
function AutoApproveDiff({ before, after }: { before: string[] | null; after: string[] }) {
  const prev = new Set(before ?? []);
  const next = new Set(after);
  const removed = (before ?? []).filter((c) => !next.has(c));
  if (after.length === 0) {
    return (
      <div data-testid="roster-auto-approve-diff" className="space-y-1 pl-6 text-2xs">
        <Badge variant="info">清空自动放行命令</Badge>
        {removed.length > 0 && <CommandList commands={removed} label="撤销" variant="muted" strike />}
      </div>
    );
  }
  return (
    <div data-testid="roster-auto-approve-diff" className="space-y-1 pl-6 text-2xs">
      <div className="text-muted-foreground">批准后自动放行（跳过逐条审批）共 {after.length} 条：</div>
      <ul className="space-y-0.5">
        {after.map((c) => (
          <li key={`a-${c}`} className="flex min-w-0 items-center gap-1.5">
            {before !== null && <Badge variant={prev.has(c) ? 'muted' : 'warning'} className="shrink-0">{prev.has(c) ? '保留' : '新增'}</Badge>}
            <code className="min-w-0 break-all font-mono text-foreground">{c}</code>
          </li>
        ))}
      </ul>
      {removed.length > 0 && <CommandList commands={removed} label="撤销" variant="muted" strike />}
    </div>
  );
}

function CommandList({ commands, label, variant, strike }: { commands: string[]; label: string; variant: NonNullable<BadgeProps['variant']>; strike?: boolean }) {
  return (
    <ul className="space-y-0.5">
      {commands.map((c) => (
        <li key={`${label}-${c}`} className="flex min-w-0 items-center gap-1.5">
          <Badge variant={variant} className="shrink-0">{label}</Badge>
          <code className={`min-w-0 break-all font-mono text-muted-foreground ${strike ? 'line-through' : ''}`}>{c}</code>
        </li>
      ))}
    </ul>
  );
}

function PlanItemExtra({ it, currentCommands }: { it: RosterChangePlanItem; currentCommands: string[] | null }) {
  const nextCommands = it.patch?.charter?.autoApproveCommands;
  const discards = it.kind === 'dismiss' && it.dismiss?.discardUnmergedWork === true;
  if (!discards && nextCommands === undefined) return null;
  return (
    <>
      {discards && (
        <div data-testid="roster-discard-warning" className="ml-6 flex items-center gap-1.5 rounded-md bg-destructive-subtle px-2 py-1 text-2xs font-medium text-destructive-subtle-foreground">
          <AlertTriangle className="size-3 shrink-0" />将丢弃该成员在本任务未合入的工作树改动（不可恢复）
        </div>
      )}
      {nextCommands !== undefined && <AutoApproveDiff before={currentCommands} after={nextCommands} />}
    </>
  );
}

function PlanItems({ items, live = false }: { items: RosterChangePlanItem[]; live?: boolean }) {
  const seats = useSwarmSelector((s) => s.snapshot?.seats);
  return (
    <div className="divide-y divide-border rounded-lg border border-border bg-surface">
      {items.map((it, i) => {
        const current = live ? seats?.find((seat) => seat.id === it.seatId)?.charter.autoApproveCommands ?? null : null;
        return (
          <ChangeRow
            key={`${it.seatId}-${i}`} handle={it.handle} ephemeral={it.ephemeral} item={planChangeItem(it)} summary={it.changesSummary}
            footnote={planFootnote(it)} extra={<PlanItemExtra it={it} currentCommands={current} />}
          />
        );
      })}
    </div>
  );
}

const RECEIPT_LABEL: Record<Exclude<RosterChangeGatePayload['status'], 'pending'>, string> = {
  applying: '成员变更应用中', approved: '已批准成员变更', rejected: '已拒绝成员变更', superseded: '成员变更提议已失效',
};

export function RosterChangeCard({ taskId, gateSeq, payload, inDock = false }: {
  taskId: TaskId; gateSeq: BoardSeq; payload: RosterChangeGatePayload; inDock?: boolean;
}) {
  const { decideRosterChange, refreshActiveSnapshot } = useSwarmActions();
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [submitting, setSubmitting] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lockRef = useRef(false);
  const mountedRef = useMountedRef();

  if (payload.status !== 'pending') {
    const Icon = payload.status === 'approved' ? CheckCircle2 : payload.status === 'applying' ? Loader2 : payload.status === 'rejected' ? XCircle : CircleSlash;
    return (
      <ActivityDisclosure
        data-testid={`roster-change-receipt-${gateSeq}`} open={receiptOpen} onOpenChange={setReceiptOpen}
        icon={<Icon className="text-muted-foreground" />}
        label={<><span className="text-foreground-secondary">{RECEIPT_LABEL[payload.status]}</span><ReceiptDot />{payload.items.map((it) => `@${it.handle}`).join('、')}</>}
        meta={payload.resolution ? <span className="text-2xs text-muted-foreground">{payload.resolution}</span> : undefined}
      >
        <div className="text-muted-foreground"><MarkdownContent content={payload.rationale} compact preserveLineBreaks /></div>
        <PlanItems items={payload.items} />
      </ActivityDisclosure>
    );
  }

  const decide = async (decision: Decision) => {
    if (lockRef.current) return;
    lockRef.current = true;
    setSubmitting(decision);
    setError(null);
    try {
      const res = await decideRosterChange(taskId, gateSeq, decision);
      // 批准时内核做 CAS 校验；成员状态已漂移会返回 superseded，卡片随快照刷新变为「已失效」回执。
      if (res.status === 'superseded' && mountedRef.current) setError(`提议已失效：${res.reason ?? '成员状态已变化'}`);
    } catch (err) {
      if (isRpcConflict(err)) await refreshActiveSnapshot().catch(() => {});
      if (!mountedRef.current) return;
      lockRef.current = false;
      setSubmitting(null);
      setError(errorMessage(err));
    }
  };

  return (
    <CardShell inDock={inDock} data-testid={`roster-change-card-${gateSeq}`}>
      <DecisionCardHeader
        icon={<UserCog className="size-3.5" />} tone="warning" pending={!inDock}
        title="成员变更审批" detail={`${payload.items.length} 项变更`}
        description={<MarkdownContent content={payload.rationale} compact preserveLineBreaks />}
      />
      <PlanItems items={payload.items} live />
      <FeedbackLine text={error} />
      <div className="flex items-center justify-end gap-2">
        <Button type="button" variant="outline" size="sm" disabled={submitting !== null} onClick={() => void decide('reject')}>
          <X className="size-3.5" />{submitting === 'reject' ? '处理中…' : '拒绝'}
        </Button>
        <Button type="button" size="sm" disabled={submitting !== null} onClick={() => void decide('approve')}>
          <Check className="size-3.5" />{submitting === 'approve' ? '应用中…' : '批准'}
        </Button>
      </div>
    </CardShell>
  );
}

const isRevisedItem = (v: unknown): v is SeatRevisedItem => {
  if (!v || typeof v !== 'object') return false;
  const it = v as Record<string, unknown>;
  return typeof it.handle === 'string' && (it.kind === 'patch' || it.kind === 'dismiss') &&
    (it.scope === 'task' || it.scope === 'workspace') && Array.isArray(it.summary) && it.summary.every((s) => typeof s === 'string');
};

export function parseSeatRevisedEvent(ev: BoardEvent): SeatRevisedPayload | null {
  const p = ev.kind === 'system' ? payloadRecord(ev.payload) : null;
  if (!p || p.type !== 'seat_revised' || typeof p.rationale !== 'string' || !Array.isArray(p.items) || !p.items.every(isRevisedItem)) return null;
  return p as unknown as SeatRevisedPayload;
}

/** 成员治理审计记录：完全放行即时生效或审批通过后由内核写入。 */
export function SeatRevisedRow({ payload }: { payload: SeatRevisedPayload }) {
  const [open, setOpen] = useState(false);
  const migrated = payload.totalMigratedExperiences;
  return (
    <ActivityDisclosure
      data-testid="seat-revised-row" open={open} onOpenChange={setOpen}
      icon={<UserCog className="text-muted-foreground" />}
      label={<><span className="text-foreground-secondary">成员变更已生效</span><ReceiptDot />{payload.items.map((it) => `@${it.handle}`).join('、')}</>}
      meta={migrated > 0 ? <span className="text-2xs tabular-nums text-muted-foreground">迁移 {migrated} 条经验</span> : undefined}
    >
      <div className="text-muted-foreground"><MarkdownContent content={payload.rationale} compact preserveLineBreaks /></div>
      <div className="divide-y divide-border rounded-lg border border-border bg-surface">
        {payload.items.map((it, i) => (
          <ChangeRow
            key={`${it.seatId}-${i}`} handle={it.handle} ephemeral={it.before?.ephemeral === true && !it.promoted}
            item={{ kind: it.kind, scope: it.scope, promoted: it.promoted === true, mergeIntoHandle: it.mergeIntoHandle }}
            summary={it.summary}
            footnote={it.migratedExperiences ? `迁移 ${it.migratedExperiences} 条经验${it.deduplicatedExperiences ? `（去重 ${it.deduplicatedExperiences} 条）` : ''}` : null}
          />
        ))}
      </div>
    </ActivityDisclosure>
  );
}
