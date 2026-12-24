import React, { useState, type ReactNode } from 'react';
import { ChevronRight, CornerDownRight, Scale } from '@/lib/icons';
import {
  parseGatePayload,
  type AttentionItem,
  type BoardEvent,
  type DraftAttachment,
  type PresentationKey,
  type Seat,
  type SeatId,
  type StaffingProposalPayload,
  type UserMessagePayload,
} from '@swarmide/shared';
import { Badge } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSeatLiveStream } from '../../store/SwarmContext';
import type { ToolStep, ToolTiming } from '../../store/timelineTypes';
import { MarkdownContent } from '../MarkdownContent';
import { SeatLinkBase } from '../SeatLinkBase';
import { PlainMessageText } from '../PlainMessageText';
import { AttachmentStrip } from '../AttachmentStrip';
import { StaffingCard } from '../cards/StaffingCard';
import { ReviewEscalationCard } from '../cards/ReviewEscalationCard';
import { QuotaBlockedCard } from '../cards/QuotaBlockedCard';
import { MergePreviewCard } from '../cards/MergePreviewCard';
import { AskUserCard, AskUserReceiptNotice } from '../cards/AskUserCard';
import { TurnBlock } from './TurnBlock';
import { SystemNotice } from './SystemNotice';
import { readTurnEnd } from './TurnEndRow';
import { MessageHoverMeta } from './MessageHoverMeta';
import { MemberWorkCard } from './MemberWorkCard';
import { CompactCollabEvent, TurnTrigger } from './CompactCollabEvent';
import { CommandLateResponseRow, CommandRequestRow, PreflightFailedRow, parsePreflightFailedPayload } from './CommandRequestRow';
import { buildCommandRequestIndex, type CommandRequestBundle } from './commandRequests';
import { AutoApprovalSummary } from './AutoApprovalSummary';
import { ExperienceRecalledRow, ExperienceRecordedRow } from './NoticeRows';
import {
  askUserReceiptGateSeq,
  isAutoApprovalSummary,
  isDirectedSeatMessage,
  isSteeredUserPayload,
  parseExperienceRecalledEvent,
  parseExperienceRecordedEvent,
} from './mainline';
import { turnEndContext, type TurnRowContext } from './TimelineTurnRow';

type AttentionGate = Extract<AttentionItem, { source: 'gate' }>;

type ExtendedUserPayload = UserMessagePayload & { deliveryMode?: string; steered?: boolean; isSteer?: boolean };

export interface TimelineRowContext extends TurnRowContext {
  focusSeatId: SeatId | null;
  closedArbitrations?: ReadonlySet<number>;
  attentionBySeq?: ReadonlyMap<number, AttentionGate>;
  commandBundleBySeq?: ReadonlyMap<number, CommandRequestBundle>;
  /** Responses that arrived after their card was no longer the latest stretch, keyed by the response seq. */
  lateCommandBundleBySeq?: ReadonlyMap<number, CommandRequestBundle>;
  seatById: Map<SeatId, Seat>;
  staffingProposalByReceipt: Map<number, { ev: BoardEvent; payload: StaffingProposalPayload }>;
  decidedProposalWithDecisionSeq: Set<number>;
  escalationGateSeqs: Set<number>;
  askUserGateSeqs: ReadonlySet<number>;
  onOpenDrawer: (seatId: SeatId) => void;
}

export interface TimelineEventRenderArgs {
  ev: BoardEvent;
  isHighlighted: boolean;
  ctx: TimelineRowContext;
  trigger?: BoardEvent;
  inFold: boolean;
}

export type TimelineEventRenderer = (args: TimelineEventRenderArgs) => ReactNode;

function wrapSeq(ev: Pick<BoardEvent, 'seq'>, isHighlighted: boolean, node: ReactNode, cls = 'seq-highlight rounded-2xl p-1'): ReactNode {
  return (
    <div id={`board-seq-${ev.seq}`} className={isHighlighted ? cls : ''}>
      {node}
    </div>
  );
}

function CollapsibleUserBody({ body, steered }: { body: string; steered: boolean }) {
  const lineCount = body.split('\n').length;
  const long = body.length > 1200 || lineCount > 14;
  const [expanded, setExpanded] = useState(false);
  const clamped = long && !expanded;
  return (
    <>
      <div className={cn('relative', clamped && 'max-h-[280px] overflow-hidden')}>
        <PlainMessageText text={body} />
        {clamped && (
          <div
            aria-hidden="true"
            className={cn(
              'pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t to-transparent',
              steered ? 'from-info/10' : 'from-secondary',
            )}
          />
        )}
      </div>
      {long && (
        <button
          type="button"
          data-testid="user-message-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="mt-1 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {expanded ? '收起' : `展开全部（${lineCount} 行）`}
        </button>
      )}
    </>
  );
}

function SystemDetailsRow({
  seq,
  testId,
  isHighlighted,
  icon,
  summary,
  summaryClass,
  hasDetails = true,
  children,
}: {
  seq: number;
  testId: string;
  isHighlighted: boolean;
  icon: ReactNode;
  summary: string;
  summaryClass?: string;
  hasDetails?: boolean;
  children?: ReactNode;
}) {
  return (
    <details
      id={`board-seq-${seq}`}
      data-testid={testId}
      className={cn('group/details min-w-0', isHighlighted && 'seq-highlight rounded-md')}
    >
      <summary className="group/activity flex min-h-7 w-full min-w-0 cursor-pointer list-none items-center gap-2 rounded-md px-1.5 text-left text-ui transition-colors hover:bg-accent [&::-webkit-details-marker]:hidden">
        <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center [&_svg]:size-3.5">
          {icon}
        </span>
        <span className={cn('min-w-0 truncate group-hover/activity:text-foreground', summaryClass ?? 'text-muted-foreground')}>
          {summary}
        </span>
        {hasDetails && (
          <ChevronRight
            aria-hidden="true"
            className="size-3 shrink-0 text-muted-foreground opacity-0 transition-[transform,opacity] duration-150 group-open/details:rotate-90 group-open/details:opacity-100 group-hover/activity:opacity-100"
          />
        )}
      </summary>
      {hasDetails && children}
    </details>
  );
}

function LiveMemberWorkCard({
  fallbackLine,
  ...props
}: Omit<React.ComponentProps<typeof MemberWorkCard>, 'liveLine'> & { fallbackLine?: string }) {
  const stream = useSeatLiveStream(props.runtime === 'running' ? props.senderSeatId : null);
  return (
    <SeatLinkBase seatId={props.senderSeatId}>
      <MemberWorkCard {...props} liveLine={stream?.lastLine || fallbackLine} />
    </SeatLinkBase>
  );
}

function renderGateCard(
  { taskId, seq, actor, fromSnapshot }: Pick<BoardEvent, 'taskId' | 'seq' | 'fromSnapshot'> & { actor: SeatId | null },
  gate: NonNullable<ReturnType<typeof parseGatePayload>>,
  ctx: TimelineRowContext,
): ReactNode | null {
  switch (gate.type) {
    case 'staffing_proposal':
      return <StaffingCard taskId={taskId} proposalSeq={seq} payload={gate} />;
    case 'review_escalation':
      return <ReviewEscalationCard taskId={taskId} gateSeq={seq} payload={gate} />;
    case 'quota_blocked':
      return <QuotaBlockedCard taskId={taskId} gateSeq={seq} payload={gate} />;
    case 'merge_preview':
      return <MergePreviewCard key={`${taskId}-${seq}`} taskId={taskId} initialPayload={gate} />;
    case 'ask_user': {
      if (gate.status !== 'resolved') return null;
      const askerHandle = fromSnapshot?.handle ?? (actor ? ctx.seatById.get(actor)?.handle : undefined) ?? gate.askerHandle;
      const mergedReceiptSeq = ctx.askUserGateSeqs.has(seq) && typeof gate.receiptSeq === 'number' ? gate.receiptSeq : null;
      return (
        <>
          {mergedReceiptSeq !== null && <span id={`board-seq-${mergedReceiptSeq}`} aria-hidden="true" />}
          <AskUserCard payload={gate} askerHandle={askerHandle} />
        </>
      );
    }
    default:
      return null;
  }
}

function renderAttentionGate(item: AttentionGate, ctx: TimelineRowContext, highlighted: boolean): ReactNode {
  const card = renderGateCard(
    {
      taskId: item.taskId,
      seq: item.id,
      fromSnapshot: item.fromSnapshot ?? null,
      actor: item.actor === 'kernel' ? null : item.actor,
    },
    item.detail,
    ctx,
  );
  return card ? <React.Fragment key={item.id}>{wrapSeq({ seq: item.id }, highlighted, card)}</React.Fragment> : null;
}

function renderUserMessageEvent({ ev, isHighlighted }: TimelineEventRenderArgs): ReactNode {
  const userPayload = ev.payload as ExtendedUserPayload | null;
  const attachments: DraftAttachment[] = Array.isArray(userPayload?.attachments) ? userPayload!.attachments : [];
  const steered = isSteeredUserPayload(userPayload);
  return (
    <div id={`board-seq-${ev.seq}`} className={cn('group/msg flex flex-col items-end gap-1', isHighlighted && 'seq-highlight rounded-2xl')}>
      {steered && (
        <Badge data-testid="steer-message-tag" variant="info" className="gap-1 px-2 py-0.5 text-xs">
          <CornerDownRight className="size-2.5" />
          <span>中途插话</span>
        </Badge>
      )}
      {attachments.length > 0 && <AttachmentStrip attachments={attachments} compact className="justify-end max-w-[78%]" />}
      <div
        data-testid="user-message-bubble"
        className={cn(
          'max-w-[76%] rounded-2xl px-4 py-2 text-sm leading-relaxed text-foreground break-words',
          steered ? 'bg-info-subtle' : 'bg-secondary',
        )}
      >
        <CollapsibleUserBody body={ev.body} steered={steered} />
      </div>
      <MessageHoverMeta at={ev.createdAt} copyText={ev.body} className="-mt-0.5 h-4 pr-1" />
    </div>
  );
}

function renderStructuredNotice(ev: BoardEvent, isHighlighted: boolean, ctx: TimelineRowContext): ReactNode | undefined {
  if (isAutoApprovalSummary(ev)) return <AutoApprovalSummary ev={ev} isHighlighted={isHighlighted} />;
  const expRecorded = parseExperienceRecordedEvent(ev);
  if (expRecorded)
    return <ExperienceRecordedRow ev={ev} payload={expRecorded} isHighlighted={isHighlighted} onOpenDrawer={ctx.onOpenDrawer} />;
  const expRecalled = parseExperienceRecalledEvent(ev);
  if (expRecalled) return <ExperienceRecalledRow ev={ev} payload={expRecalled} isHighlighted={isHighlighted} />;
  return undefined;
}

function renderSystemEvent({ ev, isHighlighted, ctx }: TimelineEventRenderArgs): ReactNode {
  const notice = renderStructuredNotice(ev, isHighlighted, ctx);
  if (notice !== undefined) return notice;

  const sysPayload = ev.kind === 'system' ? ev.payload : null;
  if (sysPayload?.type === 'arbitration_pending') {
    const closed = ctx.closedArbitrations?.has(ev.seq);
    const author = ctx.handleOf(sysPayload.authorSeatId);
    const label = [
      author && '@' + author,
      '第 ' + sysPayload.round + ' 轮',
      closed ? '主控已仲裁' : '等待主控仲裁',
      sysPayload.blockers.length > 0 && sysPayload.blockers.length + ' 条阻断',
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <SystemDetailsRow
        seq={ev.seq}
        testId="arbitration-pending"
        isHighlighted={isHighlighted}
        icon={<Scale />}
        summary={label}
        summaryClass={closed ? undefined : 'text-warning-subtle-foreground'}
      >
        <div className="ml-6 whitespace-pre-wrap break-words text-ui text-muted-foreground">{ev.body}</div>
      </SystemDetailsRow>
    );
  }
  if (sysPayload?.type === 'arbitration_decision') {
    const [firstLine = ev.body, ...restLines] = ev.body.split('\n');
    const detailsBody = restLines.join('\n').trim();
    return (
      <SystemDetailsRow
        seq={ev.seq}
        testId="review-arbitration-card"
        isHighlighted={isHighlighted}
        icon={<Scale className="text-muted-foreground" />}
        summary={firstLine}
        hasDetails={Boolean(detailsBody)}
      >
        <div className="ml-[13px] mt-0.5 mb-1.5 border-l border-border pl-[17px] py-1 text-ui text-muted-foreground">
          <MarkdownContent content={detailsBody} compact preserveLineBreaks />
        </div>
      </SystemDetailsRow>
    );
  }
  if (sysPayload?.type === 'review_escalation_decision') {
    const reasonIdx = ev.body.indexOf('理由：');
    const summary = (reasonIdx > 0 ? ev.body.slice(0, reasonIdx) : (ev.body.split('\n')[0] ?? ev.body)).trim() || '主控裁决';
    const resolution = sysPayload.resolution?.trim() || (reasonIdx > 0 ? ev.body.slice(reasonIdx).trim() : '');
    return (
      <SystemDetailsRow
        seq={ev.seq}
        testId="review-escalation-decision-row"
        isHighlighted={isHighlighted}
        icon={<Scale className="text-muted-foreground" />}
        summary={summary}
        hasDetails={Boolean(resolution)}
      >
        <div className="ml-[13px] mt-0.5 mb-1.5 border-l border-border pl-[17px] py-1 text-ui text-muted-foreground">
          <MarkdownContent content={resolution} compact preserveLineBreaks />
        </div>
      </SystemDetailsRow>
    );
  }
  if (askUserReceiptGateSeq(ev) !== null) return wrapSeq(ev, isHighlighted, <AskUserReceiptNotice ev={ev} />, 'seq-highlight rounded-md');
  if (sysPayload?.type === 'staffing_decision') {
    const linked = ctx.staffingProposalByReceipt.get(ev.seq);
    if (linked) {
      return wrapSeq(ev, isHighlighted, <StaffingCard taskId={linked.ev.taskId} proposalSeq={linked.ev.seq} payload={linked.payload} />);
    }
  }
  return <SystemNotice ev={ev} isHighlighted={isHighlighted} />;
}

function renderCompactCollabEvent({ ev, isHighlighted, ctx, inFold }: TimelineEventRenderArgs): ReactNode {
  return (
    <CompactCollabEvent
      ev={ev}
      handleOf={ctx.handleOf}
      isHighlighted={isHighlighted}
      incoming={!inFold && Boolean(ctx.focusSeatId) && !(ev.from.kind === 'seat' && ev.from.seatId === ctx.focusSeatId)}
    />
  );
}

function renderPreflightFailedEvent(args: TimelineEventRenderArgs): ReactNode {
  const parsed = parsePreflightFailedPayload(args.ev);
  if (!parsed) return renderCompactCollabEvent(args);
  return (
    <PreflightFailedRow
      ev={args.ev}
      parsed={parsed}
      handleOf={args.ctx.handleOf}
      isHighlighted={args.isHighlighted}
      incoming={!args.inFold && Boolean(args.ctx.focusSeatId) && parsed.authorSeatId !== args.ctx.focusSeatId}
    />
  );
}

function renderCommandRequestEvent({ ev, isHighlighted, ctx }: TimelineEventRenderArgs): ReactNode {
  const late = ctx.lateCommandBundleBySeq?.get(ev.seq);
  if (late) return <CommandLateResponseRow bundle={late} handleOf={ctx.handleOf} onJumpToCard={ctx.onJumpToSeq} />;
  const bundle = ctx.commandBundleBySeq?.get(ev.seq) ?? buildCommandRequestIndex([ev]).bundleByPrimarySeq.get(ev.seq);
  if (!bundle) return <SystemNotice ev={ev} isHighlighted={isHighlighted} />;
  return <CommandRequestRow bundle={bundle} handleOf={ctx.handleOf} isHighlighted={isHighlighted} onLoadRequest={ctx.onJumpToSeq} />;
}

function renderAgentMessageEvent({ ev, isHighlighted, ctx, trigger, inFold }: TimelineEventRenderArgs): ReactNode {
  const { leadSeatId, focusSeatId, projectDir, seatById, handleOf, onJumpToSeq, onOpenDrawer, onInspectTool, onOpenDiff } = ctx;
  const senderSeatId = ev.from.kind === 'seat' ? ev.from.seatId : null;
  const senderSeat = senderSeatId ? (seatById.get(senderSeatId) ?? null) : null;
  const isMemberCard = senderSeatId !== null && senderSeatId !== (focusSeatId ?? leadSeatId);

  if (isDirectedSeatMessage(ev) && (inFold || !isMemberCard)) {
    return <CompactCollabEvent ev={ev} handleOf={handleOf} isHighlighted={isHighlighted} />;
  }

  const triggerRow = trigger ? <TurnTrigger ev={trigger} handleOf={handleOf} onJump={onJumpToSeq} /> : null;
  const senderHandle = ev.fromSnapshot?.handle ?? senderSeat?.handle;
  const turnEnd = readTurnEnd(ev.payload);
  const extra = (ev.payload ?? {}) as { diffStat?: string; lastStreamLine?: string; segment?: unknown };
  const isTurnMsg = Boolean((ev.kernelTurnId ?? ev.turnId) && (turnEnd || extra.segment === true));
  const inspect = (tool: ToolStep, timing?: ToolTiming) => onInspectTool({ tool, timing, seatHandle: senderHandle });

  if (isMemberCard && senderSeatId !== null) {
    const memberTurn = isTurnMsg ? (
      <TurnBlock
        loadSteps={ctx.loadTurnSteps}
        parts={[{ kind: 'steps', ev }]}
        final={turnEnd ? ev : null}
        anchors={false}
        renderEvent={() => null}
        onInspectTool={inspect}
        markdownClassName="text-ui"
      />
    ) : undefined;
    return (
      <LiveMemberWorkCard
        ev={ev}
        senderSeatId={senderSeatId}
        handle={senderHandle ?? '协作成员'}
        backend={ev.fromSnapshot?.backend ?? senderSeat?.model.backend ?? 'codex'}
        modelId={ev.fromSnapshot?.modelId ?? senderSeat?.model.modelId ?? ''}
        runtime={senderSeat?.runtime ?? 'idle'}
        diffStat={extra.diffStat}
        fallbackLine={extra.lastStreamLine}
        isHighlighted={isHighlighted}
        onOpenDrawer={onOpenDrawer}
        recipientHandle={focusSeatId && ev.to.includes(focusSeatId) ? seatById.get(focusSeatId)?.handle : undefined}
        incoming={!inFold && Boolean(focusSeatId)}
        content={
          triggerRow && memberTurn ? (
            <>
              {triggerRow}
              {memberTurn}
            </>
          ) : (
            memberTurn
          )
        }
      />
    );
  }

  if (isTurnMsg) {
    return (
      <div id={`board-seq-${ev.seq}`} className={cn('group/msg relative space-y-1', isHighlighted && 'seq-highlight rounded-xl')}>
        {!turnEnd && <MessageHoverMeta at={ev.createdAt} className="absolute -bottom-4 right-0 h-4" />}
        {triggerRow}
        <TurnBlock
          loadSteps={ctx.loadTurnSteps}
          parts={[{ kind: 'steps', ev }]}
          final={turnEnd ? ev : null}
          anchors={false}
          renderEvent={() => null}
          onInspectTool={inspect}
          end={turnEndContext(turnEnd ? ev : null, { leadSeatId, projectDir, onOpenDiff })}
        />
      </div>
    );
  }

  return (
    <div id={`board-seq-${ev.seq}`} className={cn('group/msg relative', isHighlighted && 'seq-highlight rounded-xl')}>
      <MessageHoverMeta at={ev.createdAt} className="absolute -bottom-4 right-0 h-4" />
      {ev.body && (
        <div data-reply>
          <MarkdownContent content={ev.body} />
        </div>
      )}
    </div>
  );
}

function renderGateEvent(args: TimelineEventRenderArgs): ReactNode {
  const pending = args.ctx.attentionBySeq?.get(args.ev.seq);
  if (pending) return renderAttentionGate(pending, args.ctx, args.isHighlighted);
  const gate = parseGatePayload(args.ev.payload);
  if (gate) {
    const card = renderGateCard({ ...args.ev, actor: args.ev.from.kind === 'seat' ? args.ev.from.seatId : null }, gate, args.ctx);
    return card ? wrapSeq(args.ev, args.isHighlighted, card) : null;
  }
  return renderAgentMessageEvent(args);
}

/** Each declared payload selects one of the existing timeline renderers. */
export const TIMELINE_RENDERERS = {
  user_message: renderUserMessageEvent,
  agent_message: renderAgentMessageEvent,
  'agent_message:turn_message': renderAgentMessageEvent,
  'agent_message:report_done': renderAgentMessageEvent,
  'agent_message:harness_issue': renderAgentMessageEvent,
  'handoff:handoff': renderCompactCollabEvent,
  'handoff:assign': renderCompactCollabEvent,
  'handoff:review_round_feedback': renderCompactCollabEvent,
  'handoff:work_resume': renderCompactCollabEvent,
  'handoff:review_resume': renderCompactCollabEvent,
  'handoff:delivery_preflight_failed': renderPreflightFailedEvent,
  review_request: renderCompactCollabEvent,
  review_verdict: renderCompactCollabEvent,
  'gate:staffing_proposal': renderGateEvent,
  'gate:review_escalation': renderGateEvent,
  'gate:ask_user': renderGateEvent,
  'gate:quota_blocked': renderGateEvent,
  'gate:merge_preview': renderGateEvent,
  'gate:dispute': renderGateEvent,
  'system:experience_recalled': renderSystemEvent,
  'system:experience_recorded': renderSystemEvent,
  'system:auto_approval_summary': renderSystemEvent,
  'system:delivery_verification_interrupted': renderSystemEvent,
  'system:delivery_verification_started': renderSystemEvent,
  'system:integration_conflict': renderSystemEvent,
  'system:review_escalation_decision': renderSystemEvent,
  'system:staffing_decision': renderSystemEvent,
  'system:quota_blocked_decision': renderSystemEvent,
  'system:ask_user_answer': renderSystemEvent,
  'system:ask_user_cancelled': renderSystemEvent,
  'system:integration_check_result': renderSystemEvent,
  'system:merge_applied': renderSystemEvent,
  'system:merge_needs_reconcile': renderSystemEvent,
  'system:checkpoint_rollback': renderSystemEvent,
  'system:checkpoint_fork': renderSystemEvent,
  'system:isolated_worktree': renderSystemEvent,
  'system:isolated_worktree_rebuilt': renderSystemEvent,
  'system:seat_renamed': renderSystemEvent,
  'system:context_reset': renderSystemEvent,
  'system:member_stopped': renderSystemEvent,
  'system:arbitration_pending': renderSystemEvent,
  'system:arbitration_decision': renderSystemEvent,
  'system:assignment_cancelled': renderSystemEvent,
  'system:assignment_checkers_bound': renderSystemEvent,
  'system:arbitration_overdue': renderSystemEvent,
  'system:command_request': renderCommandRequestEvent,
  'system:command_claim': renderCommandRequestEvent,
  'system:command_response': renderCommandRequestEvent,
  'system:stall': renderSystemEvent,
  'system:environment_failed': renderSystemEvent,
  'system:environment_ready': renderSystemEvent,
  'system:foreign_commit': renderSystemEvent,
  'system:context_compact_requested': renderSystemEvent,
  'system:context_compacted': renderSystemEvent,
  'system:context_compact_failed': renderSystemEvent,
  'system:account_switched': renderSystemEvent,
  'system:quota_retry_failed': renderSystemEvent,
  'system:workspace_member_dismissed': renderSystemEvent,
  'system:seat_resumed': renderSystemEvent,
  'system:seat_resume_blocked': renderSystemEvent,
} satisfies Record<PresentationKey, TimelineEventRenderer>;
