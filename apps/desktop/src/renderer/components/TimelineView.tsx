import React, { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useStickToBottom } from 'use-stick-to-bottom';
import { ArrowDown, ChevronRight, CornerDownRight, Folder, FolderOpen, Scale, Terminal, X } from 'lucide-react';
import {
  parseGatePayload,
  type BoardEvent,
  type BoardSeq,
  type DraftAttachment,
  type ReviewCheckResultPayload,
  type Seat,
  type SeatId,
  type StaffingProposalPayload,
  type TaskId,
  type UserMessagePayload,
} from '@swarmide/shared';
import { Badge, Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useActiveLiveStreams, useSeatLiveStream, useSwarmActions, useSwarmSelector } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { SeatAvatar, shortenPath } from '../lib/avatars';
import { MarkdownContent } from './MarkdownContent';
import { PlainMessageText } from './PlainMessageText';
import { AttachmentStrip } from './AttachmentStrip';
import { StaffingCard } from './cards/StaffingCard';
import { BrainstormCard } from './cards/BrainstormCard';
import { ReviewEscalationCard } from './cards/ReviewEscalationCard';
import { QuotaBlockedCard } from './cards/QuotaBlockedCard';
import { MergePreviewCard } from './cards/MergePreviewCard';
import { FieldRecordCard } from './cards/FieldRecordCard';
import { FieldRecordBatchCard } from './cards/FieldRecordBatchCard';
import { ProfileUpdateProposalCard } from './cards/ProfileUpdateProposalCard';
import { AskUserCard, AskUserReceiptNotice } from './cards/AskUserCard';
import { SeatRecoveryBanner, isRecoverableSeatFailure } from './cards/SeatRecoveryBanner';
import { parsePersistedSteps, streamToSteps } from './timeline/steps';
import { TurnBlock } from './timeline/TurnBlock';
import { SystemNotice } from './timeline/SystemNotice';
import { TeamStatusBar, isTeamStatusSeat } from './timeline/TeamStatusBar';
import { TurnTrigger } from './timeline/TurnTrigger';
import { TurnEndRow, readTurnEnd } from './timeline/TurnEndRow';
import { TurnCheckpointActions } from './timeline/TurnCheckpointActions';
import { MessageHoverMeta } from './timeline/MessageHoverMeta';
import { TurnChangeSummary } from './timeline/TurnChangeSummary';
import { TurnMinimap, previewText, type TurnMinimapItem } from './timeline/TurnMinimap';
import { MemberWorkCard } from './timeline/MemberWorkCard';
import { CollabRunBar } from './timeline/CollabRunBar';
import { CompactCollabEvent, isCompactCollabKind } from './timeline/CompactCollabEvent';
import { AutoApprovalSummary } from './timeline/AutoApprovalSummary';
import { ExperienceRecordedRow } from './timeline/ExperienceRecordedRow';
import { ExperienceRecalledRow } from './timeline/ExperienceRecalledRow';
import { FieldRecordRecordedRow } from './timeline/FieldRecordRecordedRow';
import {
  eventInvolvesSeat,
  groupTimelineItems,
  computeTurnTriggers,
  selectShownTriggers,
  isSilentTimelineEvent,
  timelineGap,
  type TimelineGap,
  askUserReceiptGateSeq,
  isAutoApprovalSummary,
  isDirectedSeatMessage,
  isEmptyAgentMessage,
  isMainlineTimelineEvent,
  isSteeredUserPayload,
  parseExperienceRecalledEvent,
  parseExperienceRecordedEvent,
  parseFieldRecordAutoConfirmedEvent,
  readCheckpointMarker,
  turnItemSeqs,
  type TurnTimelineItem,
} from './timeline/mainline';
import type { ToolStep, ToolTiming } from './timeline/types';

export { isMainlineTimelineEvent };

const GAP_CLASS: Record<TimelineGap, string> = { none: '', tight: 'mt-1', normal: 'mt-3', loose: 'mt-5' };

type ExtendedUserPayload = UserMessagePayload & { deliveryMode?: string; steered?: boolean; isSteer?: boolean };

/** 「全部动态」的来源筛选：全部、某个岗位（主控或成员）说的话，或系统消息。 */
type SourceFilter = 'all' | 'system' | SeatId;

function matchesSource(ev: BoardEvent, filter: SourceFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'system') return ev.from.kind === 'kernel';
  if (ev.from.kind === 'seat') return ev.from.seatId === filter;
  return ev.kind === 'user_message' && ev.to.includes(filter);
}

function CollapsibleUserBody({ body, steered }: { body: string; steered: boolean }) {
  const long = body.length > 1200 || body.split('\n').length > 14;
  const [expanded, setExpanded] = useState(false);
  const clamped = long && !expanded;
  return (
    <>
      <div className={cn('relative', clamped && 'max-h-[280px] overflow-hidden')}>
        <PlainMessageText text={body} />
        {clamped && (
          <div aria-hidden="true" className={cn('pointer-events-none absolute inset-x-0 bottom-0 h-16 bg-gradient-to-t to-transparent', steered ? 'from-info/10' : 'from-secondary')} />
        )}
      </div>
      {long && (
        <button type="button" data-testid="user-message-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)} className="mt-1 text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60">
          {expanded ? '收起' : `展开全部（${body.split('\n').length} 行）`}
        </button>
      )}
    </>
  );
}

interface EventRowProps {
  ev: BoardEvent;
  isHighlighted: boolean;
  leadSeatId: SeatId;
  focusSeatId: SeatId | null;
  projectDir: string | null;
  seatById: Map<SeatId, Seat>;
  handleOf: (id: SeatId) => string | undefined;
  staffingProposalBySeq: Map<number, { ev: BoardEvent; payload: StaffingProposalPayload }>;
  decidedProposalWithDecisionSeq: Set<number>;
  escalationGateSeqs: Set<number>;
  askUserGateSeqs: ReadonlySet<number>;
  turnEvents?: BoardEvent[];
  /** 这条消息开启了一个回合时，唤醒它的那条消息。 */
  trigger?: BoardEvent;
  /** 渲染在回合的过程折叠里：一律用紧凑的一行，不用「来信」样式。 */
  inFold?: boolean;
  onJumpToSeq: (seq: number) => void;
  onOpenDrawer: (seatId: SeatId) => void;
  onInspectTool: (info: { tool: ToolStep; timing?: ToolTiming; seatHandle?: string }) => void;
  onOpenDiff: () => void;
}

/** Memoized historical event row: prevents full timeline re-renders during live token streaming. */
const TimelineEventRow = memo(function TimelineEventRow({
  ev, isHighlighted, leadSeatId, focusSeatId, projectDir, seatById, handleOf,
  staffingProposalBySeq, decidedProposalWithDecisionSeq, escalationGateSeqs, askUserGateSeqs,
  turnEvents, trigger, inFold = false, onJumpToSeq, onOpenDrawer, onInspectTool, onOpenDiff,
}: EventRowProps) {
  const triggerRow = trigger ? <TurnTrigger ev={trigger} handleOf={handleOf} onJump={onJumpToSeq} /> : null;
  const wrap = (node: React.ReactNode, cls = 'seq-highlight rounded-2xl p-1') => (
    <div id={`board-seq-${ev.seq}`} className={isHighlighted ? cls : ''}>{node}</div>
  );

  if (ev.kind === 'user_message') {
    const userPayload = ev.payload as ExtendedUserPayload | null;
    const attachments: DraftAttachment[] = Array.isArray(userPayload?.attachments) ? userPayload!.attachments : [];
    const steered = isSteeredUserPayload(userPayload);
    return (
      <div id={`board-seq-${ev.seq}`} className={cn('group/msg flex flex-col items-end gap-1', isHighlighted && 'seq-highlight rounded-2xl')}>
        {steered && (
          <Badge data-testid="steer-message-tag" variant="info" className="gap-1 px-2 py-0.5 text-2xs">
            <CornerDownRight className="size-2.5" /><span>中途插话</span>
          </Badge>
        )}
        {attachments.length > 0 && <AttachmentStrip attachments={attachments} compact className="justify-end max-w-[78%]" />}
        <div data-testid="user-message-bubble" className={cn('max-w-[76%] rounded-2xl px-4 py-2 text-sm leading-relaxed text-foreground break-words', steered ? 'bg-info/10 border border-info/25' : 'bg-secondary')}>
          <CollapsibleUserBody body={ev.body} steered={steered} />
        </div>
        <MessageHoverMeta at={ev.createdAt} copyText={ev.body} className="-mt-0.5 h-4 pr-1" />
      </div>
    );
  }

  if (isSilentTimelineEvent(ev, { decidedProposalSeqs: decidedProposalWithDecisionSeq, escalationGateSeqs, askUserGateSeqs })) return null;

  const gate = parseGatePayload(ev.payload);
  if (gate) {
    if (gate.type === 'staffing_proposal') {
      return wrap(<StaffingCard taskId={ev.taskId} proposalSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'review_escalation') {
      return wrap(<ReviewEscalationCard taskId={ev.taskId} gateSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'quota_blocked') {
      return wrap(<QuotaBlockedCard taskId={ev.taskId} gateSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'field_record') {
      return wrap(<FieldRecordCard record={gate.record} />);
    }
    if (gate.type === 'field_record_batch') {
      return wrap(<FieldRecordBatchCard taskId={ev.taskId} gateSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'profile_update_proposal') {
      return wrap(<ProfileUpdateProposalCard taskId={ev.taskId} gateSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'ask_user') {
      // 待回答的提问在输入框上方的问答面板作答，时间线只保留解决后的折叠回执。
      if (gate.status !== 'resolved') return null;
      const askerSeatId = ev.from.kind === 'seat' ? ev.from.seatId : null;
      const askerHandle = ev.fromSnapshot?.handle ?? (askerSeatId ? seatById.get(askerSeatId)?.handle : undefined) ?? gate.askerHandle ?? gate.seatHandle;
      // 回答/取消的系统事件已并入这条回执：保留它的序号锚点，按事件序号跳转仍能定位到这里。
      const mergedReceiptSeq = askUserGateSeqs.has(ev.seq) && typeof gate.receiptSeq === 'number' ? gate.receiptSeq : null;
      return wrap(<>{mergedReceiptSeq !== null && <span id={`board-seq-${mergedReceiptSeq}`} aria-hidden="true" />}<AskUserCard payload={gate} askerHandle={askerHandle} /></>);
    }
    return wrap(
      <>
        {gate.type === 'brainstorm' && <BrainstormCard payload={gate} />}
        {gate.type === 'merge_preview' && <MergePreviewCard key={`${ev.taskId}-${ev.seq}`} taskId={ev.taskId} initialPayload={gate} />}
      </>,
    );
  }

  if (isAutoApprovalSummary(ev)) return <AutoApprovalSummary ev={ev} isHighlighted={isHighlighted} />;
  const expRecorded = parseExperienceRecordedEvent(ev);
  if (expRecorded) return <ExperienceRecordedRow ev={ev} payload={expRecorded} isHighlighted={isHighlighted} onOpenDrawer={onOpenDrawer} />;
  const expRecalled = parseExperienceRecalledEvent(ev);
  if (expRecalled) return <ExperienceRecalledRow ev={ev} payload={expRecalled} isHighlighted={isHighlighted} />;
  const autoRecorded = parseFieldRecordAutoConfirmedEvent(ev);
  if (autoRecorded) return <FieldRecordRecordedRow ev={ev} payload={autoRecorded} isHighlighted={isHighlighted} />;

  if (ev.kind === 'system') {
    const sysPayload = ev.payload as { type?: unknown; proposalSeq?: unknown; gateSeq?: unknown } | null;
    if (ev.from.kind === 'kernel' && sysPayload?.type === 'review_check_result') {
      const { result } = ev.payload as ReviewCheckResultPayload;
      const summaryLine = ev.body.split('\n')[0] || ev.body;
      const failed = result.status === 'failed' || (typeof result.exitCode === 'number' && result.exitCode !== 0);
      return (
        <details id={`board-seq-${ev.seq}`} data-testid="review-check-result-card" className={cn('group/details min-w-0', isHighlighted && 'seq-highlight rounded-md')}>
          <summary className="group/activity flex min-h-7 w-full min-w-0 cursor-pointer list-none items-center gap-2 rounded-md px-1.5 text-left text-ui transition-colors hover:bg-accent/70 [&::-webkit-details-marker]:hidden">
            <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center [&_svg]:size-3.5">
              <Terminal className={failed ? 'text-warning-subtle-foreground' : 'text-muted-foreground'} />
            </span>
            <span className={cn('min-w-0 truncate group-hover/activity:text-foreground', failed ? 'text-warning-subtle-foreground' : 'text-muted-foreground')}>{summaryLine}</span>
            <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground opacity-0 transition-[transform,opacity] duration-150 group-open/details:rotate-90 group-open/details:opacity-100 group-hover/activity:opacity-100" />
          </summary>
          <pre className="ml-[13px] mt-0.5 mb-1.5 max-h-64 overflow-auto border-l border-border pl-[17px] py-1 whitespace-pre-wrap break-words text-xs text-muted-foreground">{result.output || '命令没有输出'}</pre>
        </details>
      );
    }
    if (sysPayload?.type === 'review_arbitration') {
      const [firstLine = ev.body, ...restLines] = ev.body.split('\n');
      const detailsBody = restLines.join('\n').trim();
      return (
        <details id={`board-seq-${ev.seq}`} data-testid="review-arbitration-card" className={cn('group/details min-w-0', isHighlighted && 'seq-highlight rounded-md')}>
          <summary className="group/activity flex min-h-7 w-full min-w-0 cursor-pointer list-none items-center gap-2 rounded-md px-1.5 text-left text-ui transition-colors hover:bg-accent/70 [&::-webkit-details-marker]:hidden">
            <span aria-hidden="true" className="grid size-4 shrink-0 place-items-center [&_svg]:size-3.5">
              <Scale className="text-muted-foreground" />
            </span>
            <span className="min-w-0 truncate text-muted-foreground group-hover/activity:text-foreground">{firstLine}</span>
            {detailsBody && (
              <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-muted-foreground opacity-0 transition-[transform,opacity] duration-150 group-open/details:rotate-90 group-open/details:opacity-100 group-hover/activity:opacity-100" />
            )}
          </summary>
          {detailsBody && (
            <div className="ml-[13px] mt-0.5 mb-1.5 border-l border-border pl-[17px] py-1 text-ui text-muted-foreground">
              <MarkdownContent content={detailsBody} compact preserveLineBreaks />
            </div>
          )}
        </details>
      );
    }
    if (askUserReceiptGateSeq(ev) !== null) {
      // 原提问不在已加载/可见范围时，回执单独显示为一行紧凑的可展开记录。
      return wrap(<AskUserReceiptNotice ev={ev} />, 'seq-highlight rounded-md');
    }
    if (sysPayload?.type === 'staffing_decision') {
      const pSeq = Number(sysPayload.proposalSeq);
      const linked = Number.isFinite(pSeq) ? staffingProposalBySeq.get(pSeq) : undefined;
      if (linked && linked.payload.status !== 'pending') {
        return wrap(<StaffingCard taskId={linked.ev.taskId} proposalSeq={linked.ev.seq} payload={linked.payload} />);
      }
    }
    return <SystemNotice ev={ev} isHighlighted={isHighlighted} />;
  }

  if (isCompactCollabKind(ev)) {
    return (
      <CompactCollabEvent
        ev={ev}
        handleOf={handleOf}
        isHighlighted={isHighlighted}
        incoming={!inFold && Boolean(focusSeatId) && !(ev.from.kind === 'seat' && ev.from.seatId === focusSeatId)}
      />
    );
  }

  const senderSeatId = ev.from.kind === 'seat' ? ev.from.seatId : null;
  const senderSeat = senderSeatId ? seatById.get(senderSeatId) ?? null : null;
  const isMemberCard = focusSeatId
    ? senderSeatId !== null && senderSeatId !== focusSeatId
    : senderSeatId !== null && senderSeatId !== leadSeatId;

  // 发给其他岗位的消息写成「谁 → @谁：首句」一行；折叠里一律如此，折叠外是当前视角自己发出的。
  if (isDirectedSeatMessage(ev) && (inFold || !isMemberCard)) {
    return <CompactCollabEvent ev={ev} handleOf={handleOf} isHighlighted={isHighlighted} />;
  }

  if (isMemberCard && senderSeatId !== null) {
    const extra = (ev.payload ?? {}) as { diffStat?: string; lastStreamLine?: string; segment?: unknown };
    const memberTurnEnd = readTurnEnd(ev.payload);
    const memberHandle = ev.fromSnapshot?.handle ?? senderSeat?.handle;
    const memberTurn = ev.turnId && (memberTurnEnd || extra.segment === true)
      ? (
        <TurnBlock
          parts={[{ kind: 'steps', ev }]}
          final={memberTurnEnd ? ev : null}
          anchors={false}
          renderEvent={() => null}
          onInspectTool={(tool, timing) => onInspectTool({ tool, timing, seatHandle: memberHandle })}
          markdownClassName="text-ui"
        />
      )
      : undefined;
    const memberContent = triggerRow && memberTurn ? <>{triggerRow}{memberTurn}</> : memberTurn;
    return (
      <LiveMemberWorkCard
        ev={ev}
        senderSeatId={senderSeatId}
        handle={ev.fromSnapshot?.handle ?? senderSeat?.handle ?? '协作职位'}
        backend={ev.fromSnapshot?.backend ?? senderSeat?.model.backend ?? 'codex'}
        modelId={ev.fromSnapshot?.modelId ?? senderSeat?.model.modelId ?? ''}
        runtime={senderSeat?.runtime ?? 'idle'}
        diffStat={extra.diffStat}
        fallbackLine={extra.lastStreamLine}
        isHighlighted={isHighlighted}
        onOpenDrawer={onOpenDrawer}
        recipientHandle={focusSeatId && ev.to.includes(focusSeatId) ? seatById.get(focusSeatId)?.handle : undefined}
        incoming={!inFold && Boolean(focusSeatId)}
        content={memberContent}
      />
    );
  }

  const senderHandle = ev.fromSnapshot?.handle ?? senderSeat?.handle;
  const turnEnd = readTurnEnd(ev.payload);
  const inspect = (tool: ToolStep, timing?: ToolTiming) => onInspectTool({ tool, timing, seatHandle: senderHandle });

  if (ev.turnId && (turnEnd || (ev.payload as { segment?: unknown } | null)?.segment === true)) {
    return (
      <div id={`board-seq-${ev.seq}`} className={cn('group/msg relative space-y-1', isHighlighted && 'seq-highlight rounded-xl')}>
        {!turnEnd && <MessageHoverMeta at={ev.createdAt} className="absolute -bottom-4 right-0 h-4" />}
        {triggerRow}
        <TurnBlock
          parts={[{ kind: 'steps', ev }]}
          final={turnEnd ? ev : null}
          anchors={false}
          renderEvent={() => null}
          onInspectTool={inspect}
          footer={({ answer }) => (
            <TurnFooter ev={ev} leadSeatId={leadSeatId} answer={answer} turnEvents={turnEvents} projectDir={projectDir} onOpenDiff={onOpenDiff} />
          )}
        />
      </div>
    );
  }

  return (
    <div id={`board-seq-${ev.seq}`} className={cn('group/msg relative', isHighlighted && 'seq-highlight rounded-xl')}>
      <MessageHoverMeta at={ev.createdAt} className="absolute -bottom-4 right-0 h-4" />
      {ev.body && <MarkdownContent content={ev.body} />}
    </div>
  );
});

function TurnFooter({ ev, leadSeatId, answer, turnEvents, projectDir, onOpenDiff }: {
  ev: BoardEvent; leadSeatId: SeatId; answer: string | null; turnEvents?: BoardEvent[];
  projectDir: string | null; onOpenDiff: () => void;
}) {
  const turnEnd = readTurnEnd(ev.payload);
  if (!turnEnd) return null;
  const checkpoint = readCheckpointMarker(ev.payload);
  const showTaskCheckpointActions = Boolean(
    checkpoint && ev.from.kind === 'seat' && ev.from.seatId === leadSeatId && checkpoint.scope === 'task',
  );
  return (
    <>
      {ev.turnId && ev.from.kind === 'seat' && <TurnChangeSummary turnEvents={turnEvents ?? [ev]} projectDir={projectDir} onOpenDiff={onOpenDiff} />}
      <TurnEndRow
        turnEnd={turnEnd}
        finishedAt={ev.createdAt}
        copyText={answer ?? ev.body}
        actions={showTaskCheckpointActions && checkpoint ? <TurnCheckpointActions event={ev} checkpoint={checkpoint} /> : undefined}
      />
    </>
  );
}

/** 主线模式下的主控回合：分段、回合内协作和运行中的实时步骤合成一个块。 */
const TimelineTurnRow = memo(function TimelineTurnRow({
  item, leadSeatId, highlightedSeq, projectDir, turnEvents, renderRow, onInspectTool, onOpenDiff, seatHandle, trigger, handleOf, onJumpToSeq,
}: {
  item: TurnTimelineItem;
  leadSeatId: SeatId;
  highlightedSeq: number | null;
  projectDir: string | null;
  turnEvents?: BoardEvent[];
  renderRow: (ev: BoardEvent, inFold?: boolean) => React.ReactNode;
  onInspectTool: (info: { tool: ToolStep; timing?: ToolTiming; seatHandle?: string }) => void;
  onOpenDiff: () => void;
  seatHandle?: string;
  trigger?: BoardEvent;
  handleOf: (id: SeatId) => string | undefined;
  onJumpToSeq: (seq: number) => void;
}) {
  const stream = useSeatLiveStream(item.final ? null : item.seatId);
  const live = stream && stream.turnId === item.turnId
    ? { steps: streamToSteps(stream), startedAt: stream.startedAt, toolTimings: stream.toolTimings, steered: Boolean(stream.steered) }
    : null;
  const seqs = useMemo(() => new Set(turnItemSeqs(item)), [item]);
  const forceOpenSeqs = useMemo(
    () => (highlightedSeq !== null && seqs.has(highlightedSeq) ? new Set([highlightedSeq]) : undefined),
    [highlightedSeq, seqs],
  );
  const final = item.final;
  const highlighted = highlightedSeq !== null && item.parts.some((p) => (p.kind === 'steps' || p.kind === 'post') && p.ev.seq === highlightedSeq);
  return (
    <div data-testid="timeline-turn" className={cn('group/msg relative space-y-1', highlighted && 'seq-highlight rounded-xl')}>
      {trigger && <TurnTrigger ev={trigger} handleOf={handleOf} onJump={onJumpToSeq} />}
      <TurnBlock
        parts={item.parts}
        final={final}
        live={live}
        forceOpenSeqs={forceOpenSeqs}
        renderEvent={(ev) => renderRow(ev)}
        renderFoldEvent={(ev) => renderRow(ev, true)}
        onInspectTool={(tool, timing) => onInspectTool({ tool, timing, seatHandle })}
        footer={final ? ({ answer }) => (
          <TurnFooter ev={final} leadSeatId={leadSeatId} answer={answer} turnEvents={turnEvents} projectDir={projectDir} onOpenDiff={onOpenDiff} />
        ) : undefined}
      />
    </div>
  );
});

function LiveMemberWorkCard({
  fallbackLine,
  ...props
}: Omit<React.ComponentProps<typeof MemberWorkCard>, 'liveLine'> & { fallbackLine?: string }) {
  const stream = useSeatLiveStream(props.runtime === 'running' ? props.senderSeatId : null);
  return <MemberWorkCard {...props} liveLine={stream?.lastLine || fallbackLine} />;
}

const LiveStreamsRegion = memo(function LiveStreamsRegion({
  taskId,
  leadSeatId,
  focusSeatId,
  timelineActivityMode,
  seatById,
  claimedTurnIds,
  sourceFilter,
  onInspectTool,
}: {
  taskId: TaskId;
  leadSeatId: SeatId;
  focusSeatId: SeatId | null;
  timelineActivityMode: 'main' | 'all';
  seatById: Map<SeatId, Seat>;
  /** 已由主线回合块就地渲染的回合，这里不再重复。 */
  claimedTurnIds: ReadonlySet<string>;
  sourceFilter: SourceFilter;
  onInspectTool: (payload: { tool: ToolStep; timing?: ToolTiming; seatHandle?: string } | null) => void;
}) {
  const liveStreams = useActiveLiveStreams();
  const entries = Object.entries(liveStreams).filter(
    ([seatId, stream]) =>
      stream.taskId === taskId &&
      !(stream.turnId && claimedTurnIds.has(stream.turnId)) &&
      (focusSeatId ? seatId === focusSeatId : timelineActivityMode === 'main' ? seatId === leadSeatId : sourceFilter === 'all' || seatId === sourceFilter),
  );
  if (entries.length === 0) return null;
  return (
    <>
      {entries.map(([seatId, stream]) => {
        const seat = seatById.get(seatId as SeatId);
        const steps = streamToSteps(stream);
        return (
          <div key={seatId} data-testid={`live-stream-${seatId}`} className="space-y-2">
            <div className="flex items-center gap-2">
              {seat && seat.id !== leadSeatId && (
                <div className="flex items-center gap-2 py-1 text-ui">
                  <SeatAvatar handle={seat.handle} size={18} runtime="running" />
                  <span className="font-medium text-foreground">{seat.handle}</span>
                  <span className="text-xs activity-shimmer">输出中…</span>
                </div>
              )}
              {stream.steered && (
                <Badge data-testid="live-steered-badge" variant="info" className="gap-1 px-2 py-0.5 text-2xs">
                  <CornerDownRight className="size-2.5" /><span>已接收插话，调整中</span>
                </Badge>
              )}
            </div>
            <TurnBlock
              parts={[]}
              final={null}
              live={{ steps, startedAt: stream.startedAt, toolTimings: stream.toolTimings }}
              renderEvent={() => null}
              onInspectTool={(tool, timing) => onInspectTool({ tool, timing, seatHandle: seat?.handle })}
            />
          </div>
        );
      })}
    </>
  );
});

export function TimelineView() {
  const {
    selectTask, setFocusSeatId, setDrawerSeatId, setInspectedTool, setSeatModel, retrySeat,
    setTimelineActivityMode, updateDraftConfig, setCenterTab, jumpToSeq,
  } = useSwarmActions();
  const {
    snapshot, activeTaskId, tasks, boardEvents, modelLists,
    focusSeatId, timelineActivityMode, highlightedSeq, draftConfig,
  } = useShallowSwarm((s) => ({
    snapshot: s.snapshot, activeTaskId: s.activeTaskId, tasks: s.tasks, boardEvents: s.boardEvents,
    modelLists: s.modelLists, focusSeatId: s.focusSeatId,
    timelineActivityMode: s.timelineActivityMode, highlightedSeq: s.highlightedSeq, draftConfig: s.draftConfig,
  }));
  const hasActiveStreams = useSwarmSelector((s) => Object.keys(s.liveStreams).length > 0);

  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<number>>(() => new Set());
  const [sourceFilterState, setSourceFilterState] = useState<{ taskId: string | null; value: SourceFilter }>({ taskId: null, value: 'all' });
  // 补渲染过的旧页确认卡在本会话内保持挂载：处理完后它会离开待处理列表，但仍需原位显示终态回执。
  const askUserGateCacheRef = useRef<{ key: string; seqs: ReadonlySet<number>; receiptToGate: Map<number, number> }>({ key: '', seqs: new Set(), receiptToGate: new Map() });
  const stickyTalentGatesRef = useRef<{ taskId: string | null; events: Map<number, BoardEvent> }>({ taskId: null, events: new Map() });
  const toggleRun = useCallback((key: number) => {
    setExpandedRuns((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  }, []);

  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottom({ resize: 'instant', initial: 'instant' });

  const { staffingProposalBySeq, decidedProposalWithDecisionSeq, escalationGateSeqs } = useMemo(() => {
    const bySeq = new Map<number, { ev: BoardEvent; payload: StaffingProposalPayload }>();
    const hasDecision = new Set<number>();
    const escalationSeqs = new Set<number>();
    for (const ev of boardEvents) {
      const gate = parseGatePayload(ev.payload);
      if (gate?.type === 'staffing_proposal') bySeq.set(ev.seq, { ev, payload: gate });
      if (gate?.type === 'review_escalation') escalationSeqs.add(ev.seq);
      if (ev.kind === 'system' && ev.payload && typeof ev.payload === 'object' && (ev.payload as { type?: unknown }).type === 'staffing_decision') {
        const pSeq = Number((ev.payload as { proposalSeq?: unknown }).proposalSeq);
        if (Number.isFinite(pSeq)) hasDecision.add(pSeq);
      }
    }
    return { staffingProposalBySeq: bySeq, decidedProposalWithDecisionSeq: hasDecision, escalationGateSeqs: escalationSeqs };
  }, [boardEvents]);

  const eventsByTurn = useMemo(() => {
    const map = new Map<string, BoardEvent[]>();
    for (const ev of boardEvents) {
      if (ev.kind !== 'agent_message' || !ev.turnId || ev.from.kind !== 'seat') continue;
      const key = `${ev.from.seatId}:${ev.turnId}`;
      const list = map.get(key);
      if (list) list.push(ev); else map.set(key, [ev]);
    }
    return map;
  }, [boardEvents]);

  const turnTriggers = useMemo(() => computeTurnTriggers(boardEvents), [boardEvents]);
  const jumpInChat = useCallback((seq: number) => { if (activeTaskId) void jumpToSeq(activeTaskId, seq as BoardSeq, 'chat'); }, [activeTaskId, jumpToSeq]);
  const seatById = useMemo(() => new Map((snapshot?.seats ?? []).map((s) => [s.id, s])), [snapshot?.seats]);
  const handleOf = useCallback((id: SeatId) => seatById.get(id)?.handle, [seatById]);
  const openDiffTab = useCallback(() => setCenterTab('diff'), [setCenterTab]);

  useEffect(() => {
    if (highlightedSeq === null) return;
    if (snapshot && !focusSeatId && timelineActivityMode === 'main') {
      const grouped = groupTimelineItems(boardEvents.filter((ev) => !isEmptyAgentMessage(ev)), snapshot.task.leadSeatId);
      const hit = grouped.find((item) => item.type === 'collab' && item.events.some((e) => {
        if (e.seq === highlightedSeq) return true;
        const g = parseGatePayload(e.payload);
        return g?.type === 'ask_user' && g.status === 'resolved' && g.receiptSeq === highlightedSeq;
      }));
      if (hit && hit.type === 'collab') {
        setExpandedRuns((prev) => (prev.has(hit.key) ? prev : new Set(prev).add(hit.key)));
      }
    }
  }, [highlightedSeq, snapshot, focusSeatId, timelineActivityMode, boardEvents]);

  // 跳转目标被当前视图筛掉时（聚焦了别的岗位、或按来源筛选），退回能显示它的视图，保证定位一定能挂载目标。
  useEffect(() => {
    if (highlightedSeq === null || !snapshot) return;
    const target = boardEvents.find((ev) => ev.seq === highlightedSeq);
    if (!target) return;
    if (focusSeatId) {
      if (!eventInvolvesSeat(target, focusSeatId)) setFocusSeatId(null);
      return;
    }
    if (timelineActivityMode === 'all' && sourceFilterState.taskId === snapshot.task.id && !matchesSource(target, sourceFilterState.value)) {
      setSourceFilterState({ taskId: null, value: 'all' });
    }
  }, [highlightedSeq, snapshot, boardEvents, focusSeatId, timelineActivityMode, sourceFilterState, setFocusSeatId]);

  useEffect(() => {
    if (highlightedSeq === null) return;
    document.getElementById(`board-seq-${highlightedSeq}`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [highlightedSeq, expandedRuns, focusSeatId, sourceFilterState]);

  const handlePickDraftDir = async () => {
    const chosen = await window.swarmDesktop?.selectDirectory(draftConfig.projectDir ?? undefined);
    if (chosen) updateDraftConfig({ projectDir: chosen });
  };

  if (!snapshot && activeTaskId) {
    return (
      <div data-testid="timeline-loading" aria-busy="true" aria-label="正在载入任务" className="flex-1 overflow-hidden px-6 py-6">
        <div className="mx-auto w-full max-w-[780px] space-y-6 animate-pulse">
          <div className="ml-auto h-9 w-2/5 rounded-2xl bg-secondary" />
          <div className="space-y-2.5"><div className="h-3 w-11/12 rounded bg-secondary" /><div className="h-3 w-4/5 rounded bg-secondary" /><div className="h-3 w-3/5 rounded bg-secondary" /></div>
          <div className="h-3 w-1/3 rounded bg-secondary/70" />
          <div className="space-y-2.5"><div className="h-3 w-10/12 rounded bg-secondary" /><div className="h-3 w-2/3 rounded bg-secondary" /></div>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    const dirInfo = draftConfig.projectDir ? shortenPath(draftConfig.projectDir) : null;
    const inProgress = draftConfig.projectDir
      ? tasks.filter((t) => t.projectDir === draftConfig.projectDir && t.status === 'active' && (t.anyRunning || t.pendingApprovals > 0 || (t.pendingDecisionGates ?? 0) > 0))
      : [];
    return (
      <div data-testid="draft-welcome" className="flex flex-col items-center px-6 pb-6 select-none">
        <div className="max-w-[480px] w-full text-center space-y-5">
          <div className="space-y-2">
            <h2 className="text-2xl font-semibold tracking-tight text-foreground">今天想做点什么？</h2>
            <p className="text-ui text-muted-foreground leading-relaxed">直接发消息开始单聊；需要多人分工、头脑风暴或交叉审查时，告诉主控按需招聘即可。</p>
          </div>
          <div className="flex items-center justify-center">
            {dirInfo ? (
              <div className="inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary/60 pl-3 pr-1.5 py-1 text-xs text-foreground">
                <Folder className="size-3.5 text-muted-foreground shrink-0" />
                <button type="button" onClick={() => void handlePickDraftDir()} className="hover:text-info-subtle-foreground transition-colors cursor-pointer truncate max-w-[260px] rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/60" title={draftConfig.projectDir ?? undefined}>
                  <span className="font-medium">{dirInfo.folderName}</span>
                  <span className="text-muted-foreground ml-1.5">{dirInfo.displayPath}</span>
                </button>
                <Button type="button" variant="ghost" size="icon-sm" onClick={() => updateDraftConfig({ projectDir: null })} className="size-5 rounded-full text-muted-foreground hover:text-foreground" title="切回纯对话（不绑定目录）">
                  <X className="size-3" />
                </Button>
              </div>
            ) : (
              <Button type="button" variant="outline" size="sm" data-testid="draft-pick-dir-btn" onClick={() => void handlePickDraftDir()} className="rounded-full px-3.5 text-xs text-muted-foreground hover:text-foreground">
                <FolderOpen className="size-3.5 text-muted-foreground" /><span>纯对话模式 · 点击绑定项目目录</span>
              </Button>
            )}
          </div>
          {inProgress.length > 0 && (
            <div className="space-y-1.5 text-xs text-muted-foreground" aria-label="此工作区进行中的会话">
              <p>该工作区已有会话在处理，可以打开原会话继续。</p>
              {inProgress.map((task) => (
                <Button key={task.id} type="button" variant="link" size="sm" className="mx-auto block h-auto max-w-full truncate p-0 text-xs text-info-subtle-foreground" title={task.title} onClick={() => void selectTask(task.id)}>
                  {task.title}
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const leadSeatId = snapshot.task.leadSeatId;
  const hasMemberSeats = snapshot.seats.some((s) => s.role === 'member' && s.lifecycle !== 'dismissed');
  const timelineEvents = boardEvents.filter((ev) => !isEmptyAgentMessage(ev));
  const nonMainlineCount = timelineEvents.reduce((acc, ev) => (isMainlineTimelineEvent(ev, leadSeatId) ? acc : acc + 1), 0);
  const showActivityModeSwitcher = !focusSeatId && (hasMemberSeats || nonMainlineCount > 0);
  const groupedMainline = !focusSeatId && timelineActivityMode === 'main';
  const sourceFilter: SourceFilter = !focusSeatId && timelineActivityMode === 'all' && sourceFilterState.taskId === snapshot.task.id
    ? sourceFilterState.value
    : 'all';
  const sourceOptions: { value: SourceFilter; label: string }[] = [{ value: 'all', label: '全部' }];
  if (!focusSeatId && timelineActivityMode === 'all') {
    const speakers = new Set(timelineEvents.flatMap((ev) => (ev.from.kind === 'seat' ? [ev.from.seatId] : [])));
    const ordered = [...snapshot.seats].sort((a, b) => Number(b.id === leadSeatId) - Number(a.id === leadSeatId));
    for (const seat of ordered) {
      if (speakers.has(seat.id) || (seat.lifecycle !== 'dismissed' && seat.id !== leadSeatId)) {
        sourceOptions.push({ value: seat.id, label: seat.id === leadSeatId ? '主控' : `@${seat.handle}` });
      }
    }
    if (timelineEvents.some((ev) => ev.from.kind === 'kernel')) sourceOptions.push({ value: 'system', label: '系统' });
  }
  const visibleEvents = focusSeatId
    ? timelineEvents.filter((ev) => eventInvolvesSeat(ev, focusSeatId))
    : timelineEvents.filter((ev) => matchesSource(ev, sourceFilter));
  // 主线按主控回合分组并折叠协作；聚焦某个岗位或按岗位筛选时，按该岗位的回合分组，其余事件照常平铺。
  const turnOwner = focusSeatId ?? (sourceFilter !== 'all' && sourceFilter !== 'system' ? sourceFilter : null);
  const timelineItems = groupedMainline
    ? groupTimelineItems(visibleEvents, leadSeatId)
    : turnOwner ? groupTimelineItems(visibleEvents, turnOwner, { foldOutsideTurns: false }) : null;
  // 可见且已解决的 ask_user gate：其回答/取消系统事件并入 gate 回执。用序号串做 memo 键，避免每次渲染都换新 Set 打穿行级 memo。
  const askUserGateKey = visibleEvents
    .filter((ev) => ev.kind === 'gate' && (ev.payload as { type?: unknown } | null)?.type === 'ask_user' && (ev.payload as { status?: unknown }).status === 'resolved')
    .map((ev) => {
      const p = ev.payload as { receiptSeq?: unknown; answerSeq?: unknown };
      const rSeq = typeof p.receiptSeq === 'number' ? p.receiptSeq : typeof p.answerSeq === 'number' ? p.answerSeq : '';
      return `${ev.seq}:${String(rSeq)}`;
    })
    .join(',');
  if (askUserGateCacheRef.current.key !== askUserGateKey) {
    const seqs = new Set<number>();
    const receiptToGate = new Map<number, number>();
    for (const part of askUserGateKey ? askUserGateKey.split(',') : []) {
      const [gateSeq, receiptSeq] = part.split(':');
      seqs.add(Number(gateSeq));
      if (receiptSeq) receiptToGate.set(Number(receiptSeq), Number(gateSeq));
    }
    askUserGateCacheRef.current = { key: askUserGateKey, seqs, receiptToGate };
  }
  const { seqs: askUserGateSeqs, receiptToGate: askUserReceiptToGate } = askUserGateCacheRef.current;
  const isSilent = (ev: BoardEvent) => isSilentTimelineEvent(ev, { decidedProposalSeqs: decidedProposalWithDecisionSeq, escalationGateSeqs, askUserGateSeqs });
  const shownTriggers = selectShownTriggers(timelineItems ?? visibleEvents.map((ev) => ({ type: 'event' as const, ev })), turnTriggers, isSilent);
  const claimedTurnIds = new Set((timelineItems ?? []).flatMap((item) => (item.type === 'turn' && !item.final ? [item.turnId as string] : [])));
  const focusedSeat = focusSeatId ? seatById.get(focusSeatId) ?? null : null;
  const teamStatusSeats = snapshot.seats.filter(isTeamStatusSeat);

  const replySeatId = focusSeatId ?? leadSeatId;
  const minimapItems: TurnMinimapItem[] = [];
  for (const ev of visibleEvents) {
    if (ev.kind === 'user_message') minimapItems.push({ anchorId: `board-seq-${ev.seq}`, userText: previewText(ev.body, 120), assistantText: null });
    else if (minimapItems.length > 0 && ev.kind === 'agent_message' && ev.from.kind === 'seat' && ev.from.seatId === replySeatId && ev.body.trim()) {
      minimapItems[minimapItems.length - 1]!.assistantText = previewText(ev.body);
    }
  }

  const pendingQuotaGateSeatIds = new Set<SeatId>();
  for (const ev of snapshot.pendingDecisionGates ? snapshot.pendingDecisionGates.map((g) => g.event) : boardEvents) {
    if (ev.taskId !== snapshot.task.id) continue;
    const gate = parseGatePayload(ev.payload);
    if (gate?.type === 'quota_blocked' && gate.status === 'pending') pendingQuotaGateSeatIds.add(gate.seatId);
  }
  // 超出已加载分页的待确认实测/画像卡：在主线末尾补出完整卡片，保证可逐条编辑与审批。
  const loadedSeqs = new Set(boardEvents.map((e) => e.seq));
  const sticky = stickyTalentGatesRef.current;
  if (sticky.taskId !== snapshot.task.id) {
    sticky.taskId = snapshot.task.id;
    sticky.events = new Map();
  }
  for (const ev of snapshot.pendingTalentGates ?? []) {
    if (ev.taskId === snapshot.task.id && !loadedSeqs.has(ev.seq)) sticky.events.set(ev.seq, ev);
  }
  const orphanPendingTalentGates = !focusSeatId && sourceFilter === 'all'
    ? [...sticky.events.values()].filter((ev) => !loadedSeqs.has(ev.seq)).sort((a, b) => a.seq - b.seq)
    : [];
  const leadFullAccess = snapshot.seats.some((seat) => seat.id === snapshot.task.leadSeatId && seat.permission === 'full_access');
  const failedSeats = (focusedSeat ? [focusedSeat] : snapshot.seats.filter((s) => s.lifecycle !== 'dismissed')).filter(
    (s) => isRecoverableSeatFailure(s) && !pendingQuotaGateSeatIds.has(s.id) && !(leadFullAccess && s.role === 'member'),
  );

  const renderRow = (ev: BoardEvent, inFold = false) => {
    const senderSeatId = ev.from.kind === 'seat' ? ev.from.seatId : null;
    const turnKey = senderSeatId && ev.turnId ? `${senderSeatId}:${ev.turnId}` : null;
    return (
      <TimelineEventRow
        key={ev.seq}
        ev={ev}
        isHighlighted={highlightedSeq === ev.seq || (highlightedSeq !== null && askUserReceiptToGate.get(highlightedSeq) === ev.seq)}
        leadSeatId={leadSeatId}
        focusSeatId={focusSeatId}
        projectDir={snapshot.task.projectDir ?? null}
        seatById={seatById}
        handleOf={handleOf}
        staffingProposalBySeq={staffingProposalBySeq}
        decidedProposalWithDecisionSeq={decidedProposalWithDecisionSeq}
        escalationGateSeqs={escalationGateSeqs}
        askUserGateSeqs={askUserGateSeqs}
        turnEvents={turnKey ? eventsByTurn.get(turnKey) : undefined}
        trigger={inFold ? undefined : shownTriggers.get(ev.seq)}
        inFold={inFold}
        onJumpToSeq={jumpInChat}
        onOpenDrawer={setDrawerSeatId}
        onInspectTool={setInspectedTool}
        onOpenDiff={openDiffTab}
      />
    );
  };

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      {focusedSeat && (
        <div data-testid="focus-seat-header" className="flex shrink-0 items-center justify-between gap-3 border-b border-border bg-info/[0.06] px-6 py-2">
          <div className="mx-auto flex w-full max-w-[780px] items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 text-ui">
              <SeatAvatar handle={focusedSeat.handle} size={20} runtime={focusedSeat.runtime} />
              <span className="shrink-0 font-medium text-foreground">@{focusedSeat.handle} 的会话</span>
              <span className="truncate text-xs text-muted-foreground">只显示与 TA 相关的消息；不带 @ 的消息直接发给 TA</span>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setFocusSeatId(null)} className="h-7 shrink-0 px-2.5 text-xs">返回全局对话</Button>
          </div>
        </div>
      )}
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-6 py-4">
        <div ref={contentRef} data-testid="timeline-content" className="mx-auto w-full max-w-[780px] overflow-x-clip space-y-4">
          {showActivityModeSwitcher && (
            <div data-testid="timeline-activity-mode-switcher" className="flex items-center justify-end gap-2 text-2xs text-muted-foreground">
              {timelineActivityMode === 'all' && sourceOptions.length > 2 && (
                <div data-testid="timeline-source-filter" role="group" aria-label="按来源筛选" className="mr-auto flex min-w-0 flex-wrap items-center gap-1">
                  {sourceOptions.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`timeline-source-${opt.value}`}
                      aria-pressed={sourceFilter === opt.value}
                      onClick={() => setSourceFilterState({ taskId: snapshot.task.id, value: opt.value })}
                      className={cn(
                        'h-5 cursor-pointer rounded-sm px-1.5 text-2xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
                        sourceFilter === opt.value ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground',
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
              <div className="inline-flex items-center gap-0.5 rounded-md border border-border bg-secondary/40 p-0.5">
                {(['main', 'all'] as const).map((mode) => (
                  <Button
                    key={mode}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`timeline-mode-${mode}`}
                    aria-pressed={timelineActivityMode === mode}
                    onClick={() => setTimelineActivityMode(mode, snapshot.task.id)}
                    className={cn('h-5 rounded-sm px-2 text-2xs', timelineActivityMode === mode ? 'bg-background text-foreground shadow-xs hover:bg-background' : 'text-muted-foreground hover:text-foreground hover:bg-transparent')}
                  >
                    {mode === 'main' ? '主线对话' : '全部动态'}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {visibleEvents.length === 0 && !hasActiveStreams && (
            <div className="py-20 text-center space-y-2">
              <div className="text-base font-semibold text-foreground">{focusedSeat ? `开始与 @${focusedSeat.handle} 对话` : '开始你的新任务'}</div>
              <p className="text-ui text-muted-foreground max-w-[420px] mx-auto leading-relaxed">可直接单聊处理编码任务；需要跨模型协同开发、头脑风暴或交叉审查时，告诉主控即可按需发起招聘计划。</p>
            </div>
          )}

          {timelineItems ? (
            <div data-testid="timeline-items">
              {timelineItems.filter((item) => !(item.type === 'event' && isSilent(item.ev))).map((item, i, shown) => {
                const key = item.type === 'event' ? `ev-${item.ev.seq}` : item.type === 'turn' ? `turn-${item.key}` : `run-${item.key}`;
                const gap = GAP_CLASS[timelineGap(shown[i - 1] ?? null, item)];
                return (
                  <div key={key} data-gap={gap || undefined} className={gap}>
                    {item.type === 'event' ? renderRow(item.ev) : item.type === 'turn' ? (
                      <TimelineTurnRow
                        item={item}
                        leadSeatId={leadSeatId}
                        highlightedSeq={highlightedSeq !== null ? (askUserReceiptToGate.get(highlightedSeq) ?? highlightedSeq) : null}
                        projectDir={snapshot.task.projectDir ?? null}
                        turnEvents={eventsByTurn.get(`${item.seatId}:${item.turnId}`)}
                        renderRow={renderRow}
                        onInspectTool={setInspectedTool}
                        onOpenDiff={openDiffTab}
                        seatHandle={seatById.get(item.seatId)?.handle}
                        trigger={shownTriggers.get(item.parts.find((p) => p.kind === 'steps')?.ev.seq ?? -1)}
                        handleOf={handleOf}
                        onJumpToSeq={jumpInChat}
                      />
                    ) : (
                      <CollabRunBar
                        events={item.events}
                        handleOf={handleOf}
                        expanded={expandedRuns.has(item.key)}
                        onToggle={() => toggleRun(item.key)}
                      >
                        {item.events.map((ev) => renderRow(ev))}
                      </CollabRunBar>
                    )}
                  </div>
                );
              })}
            </div>
          ) : null}
          {!timelineItems && visibleEvents.map((ev) => renderRow(ev))}

          <LiveStreamsRegion
            taskId={snapshot.task.id}
            leadSeatId={leadSeatId}
            focusSeatId={focusSeatId}
            timelineActivityMode={timelineActivityMode}
            seatById={seatById}
            claimedTurnIds={claimedTurnIds}
            sourceFilter={sourceFilter}
            onInspectTool={setInspectedTool}
          />

          {orphanPendingTalentGates.length > 0 && (
            <div data-testid="timeline-orphan-talent-gates" className="space-y-2">
              <div className="text-2xs text-muted-foreground">较早的实测与画像确认卡（不在已加载的历史中）</div>
              {orphanPendingTalentGates.map((ev) => renderRow(ev))}
            </div>
          )}

          {failedSeats.length > 0 && (
            <div className="space-y-2.5 pt-1">
              {failedSeats.map((seat) => (
                <SeatRecoveryBanner key={seat.id} seat={seat} modelLists={modelLists} onRetry={(s) => retrySeat(s.taskId, s.id)} onSelectModel={(s, nextModel) => setSeatModel(s.id, nextModel)} />
              ))}
            </div>
          )}
        </div>
      </div>

      {groupedMainline && (
        <TeamStatusBar taskId={snapshot.task.id} seats={teamStatusSeats} onOpenSeat={setDrawerSeatId} />
      )}
      <TurnMinimap items={minimapItems} scrollRef={scrollRef as unknown as RefObject<HTMLElement | null>} />
      {!isAtBottom && (
        <Button type="button" variant="outline" size="icon" aria-label="回到底部" title="回到底部" onClick={() => void scrollToBottom()} className={cn('absolute right-3 z-20 rounded-full bg-background/95 shadow-md', groupedMainline && teamStatusSeats.length > 0 ? 'bottom-12' : 'bottom-3')}>
          <ArrowDown className="size-4" />
        </Button>
      )}
    </div>
  );
}
