import React, { memo, useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import { useStickToBottom } from 'use-stick-to-bottom';
import { ArrowDown, CornerDownRight, Folder, FolderOpen, Loader2, X } from 'lucide-react';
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
import { AskUserCard } from './cards/AskUserCard';
import { SeatRecoveryBanner, isRecoverableSeatFailure } from './cards/SeatRecoveryBanner';
import { StepsRenderer, parseLegacyToolCalls, parsePersistedSteps, streamToSteps } from './timeline/StepsRenderer';
import { WorkLogGroup } from './timeline/WorkLogGroup';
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
import {
  eventInvolvesSeat,
  groupTimelineItems,
  isAutoApprovalSummary,
  isEmptyAgentMessage,
  isMainlineTimelineEvent,
  parseExperienceRecordedEvent,
  readCheckpointMarker,
} from './timeline/mainline';
import type { ToolStep, ToolTiming } from './timeline/types';

export { isMainlineTimelineEvent };

type ExtendedUserPayload = UserMessagePayload & { deliveryMode?: string; steered?: boolean; isSteer?: boolean };

const isSteeredUserPayload = (payload: unknown): boolean => {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as ExtendedUserPayload;
  return p.deliveryMode === 'steer' || p.steered === true || p.isSteer === true;
};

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
  turnEvents?: BoardEvent[];
  onOpenDrawer: (seatId: SeatId) => void;
  onInspectTool: (info: { tool: ToolStep; timing?: ToolTiming; seatHandle?: string }) => void;
  onAnswerAskUser: (taskId: TaskId, seq: BoardSeq, text: string, option?: string) => Promise<void>;
  onOpenDiff: () => void;
}

/** Memoized historical event row: prevents full timeline re-renders during live token streaming. */
const TimelineEventRow = memo(function TimelineEventRow({
  ev, isHighlighted, leadSeatId, focusSeatId, projectDir, seatById, handleOf,
  staffingProposalBySeq, decidedProposalWithDecisionSeq, escalationGateSeqs,
  turnEvents, onOpenDrawer, onInspectTool, onAnswerAskUser, onOpenDiff,
}: EventRowProps) {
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

  const gate = parseGatePayload(ev.payload);
  if (gate) {
    if (gate.type === 'staffing_proposal') {
      if (gate.status === 'pending' || decidedProposalWithDecisionSeq.has(ev.seq)) return null;
      return wrap(<StaffingCard taskId={ev.taskId} proposalSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'review_escalation') {
      if (gate.status === 'pending' && !gate.resolution) return null;
      return wrap(<ReviewEscalationCard taskId={ev.taskId} gateSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'quota_blocked') {
      if (gate.status === 'pending') return null;
      return wrap(<QuotaBlockedCard taskId={ev.taskId} gateSeq={ev.seq} payload={gate} />);
    }
    if (gate.type === 'field_record') {
      return gate.record.confirmedByUser ? wrap(<FieldRecordCard record={gate.record} />) : null;
    }
    if (gate.type === 'ask_user') {
      if (gate.decisionOwner === 'lead' && gate.status === 'pending') return null;
      const askerSeatId = ev.from.kind === 'seat' ? ev.from.seatId : null;
      const askerHandle = ev.fromSnapshot?.handle ?? (askerSeatId ? seatById.get(askerSeatId)?.handle : undefined) ?? gate.seatHandle;
      return wrap(
        gate.status === 'resolved' ? (
          <AskUserCard payload={gate} askerHandle={askerHandle} />
        ) : (
          <AskUserCard
            payload={gate}
            askerHandle={askerHandle}
            onSubmit={({ selectedOptions, customText, answer }) =>
              onAnswerAskUser(ev.taskId, ev.seq, selectedOptions.length === 1 && !customText ? '' : answer, selectedOptions.length === 1 ? selectedOptions[0] : undefined)
            }
          />
        ),
      );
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

  if (ev.kind === 'system') {
    const sysPayload = ev.payload as { type?: unknown; proposalSeq?: unknown; gateSeq?: unknown } | null;
    if (ev.from.kind === 'kernel' && sysPayload?.type === 'review_check_result') {
      const { result } = ev.payload as ReviewCheckResultPayload;
      const summaryLine = ev.body.split('\n')[0] || ev.body;
      return (
        <details id={`board-seq-${ev.seq}`} data-testid="review-check-result-card" className={cn('rounded-xl border border-border bg-secondary/60 px-3 py-2 text-xs', isHighlighted && 'seq-highlight')}>
          <summary className="cursor-pointer break-words font-medium text-foreground">{summaryLine}</summary>
          <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words text-muted-foreground">{result.output || '命令没有输出'}</pre>
        </details>
      );
    }
    if (sysPayload?.type === 'review_arbitration') {
      const [firstLine = ev.body, ...restLines] = ev.body.split('\n');
      const detailsBody = restLines.join('\n').trim();
      return (
        <details id={`board-seq-${ev.seq}`} data-testid="review-arbitration-card" className={cn('rounded-xl border border-border bg-secondary/60 px-3 py-2 text-xs', isHighlighted && 'seq-highlight')}>
          <summary className="cursor-pointer break-words font-medium text-foreground">{firstLine}</summary>
          {detailsBody && (
            <div className="mt-2 border-t border-border/60 pt-2 text-muted-foreground">
              <MarkdownContent content={detailsBody} compact preserveLineBreaks />
            </div>
          )}
        </details>
      );
    }
    if (sysPayload?.type === 'review_escalation_decision' && escalationGateSeqs.has(Number(sysPayload.gateSeq))) return null;
    if (sysPayload?.type === 'staffing_decision') {
      const pSeq = Number(sysPayload.proposalSeq);
      const linked = Number.isFinite(pSeq) ? staffingProposalBySeq.get(pSeq) : undefined;
      if (linked && linked.payload.status !== 'pending') {
        return wrap(<StaffingCard taskId={linked.ev.taskId} proposalSeq={linked.ev.seq} payload={linked.payload} />);
      }
    }
    return (
      <div id={`board-seq-${ev.seq}`} className={cn('flex justify-center py-0.5', isHighlighted && 'seq-highlight rounded-xl')}>
        <div data-testid="system-notice-pill" className="max-w-full rounded-full bg-secondary border border-border px-3 py-0.5 text-xs text-muted-foreground break-words">
          <MarkdownContent content={ev.body} inline />
        </div>
      </div>
    );
  }

  if (isCompactCollabKind(ev)) {
    return (
      <CompactCollabEvent
        ev={ev}
        handleOf={handleOf}
        isHighlighted={isHighlighted}
        incoming={Boolean(focusSeatId) && !(ev.from.kind === 'seat' && ev.from.seatId === focusSeatId)}
      />
    );
  }

  const senderSeatId = ev.from.kind === 'seat' ? ev.from.seatId : null;
  const senderSeat = senderSeatId ? seatById.get(senderSeatId) ?? null : null;
  const checkpoint = readCheckpointMarker(ev.payload);
  const checkpointActions = checkpoint && <TurnCheckpointActions event={ev} checkpoint={checkpoint} />;
  const isMemberCard = focusSeatId
    ? senderSeatId !== null && senderSeatId !== focusSeatId
    : senderSeatId !== null && senderSeatId !== leadSeatId;

  if (isMemberCard && senderSeatId !== null) {
    const extra = (ev.payload ?? {}) as { diffStat?: string; lastStreamLine?: string };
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
        incoming={Boolean(focusSeatId)}
        checkpointActions={checkpointActions}
      />
    );
  }

  const persistedSteps = parsePersistedSteps(ev);
  const legacyTools = parseLegacyToolCalls(ev);
  const senderHandle = ev.fromSnapshot?.handle ?? senderSeat?.handle;
  const turnEnd = readTurnEnd(ev.payload);

  return (
    <div id={`board-seq-${ev.seq}`} className={cn('group/msg relative space-y-2', turnEnd && 'pb-5', isHighlighted && 'seq-highlight rounded-xl')}>
      {!turnEnd && <MessageHoverMeta at={ev.createdAt} className="absolute -bottom-4 right-0 h-4" />}
      {persistedSteps ? (
        <StepsRenderer steps={persistedSteps} onInspectTool={(tool, timing) => onInspectTool({ tool, timing, seatHandle: senderHandle })} />
      ) : (
        <>
          {ev.body && <MarkdownContent content={ev.body} />}
          {legacyTools.length > 0 && (
            <WorkLogGroup steps={legacyTools} streaming={false} onInspectTool={(tool, timing) => onInspectTool({ tool, timing, seatHandle: senderHandle })} />
          )}
        </>
      )}
      {turnEnd && ev.turnId && ev.from.kind === 'seat' && (
        <TurnChangeSummary turnEvents={turnEvents ?? [ev]} projectDir={projectDir} onOpenDiff={onOpenDiff} />
      )}
      {turnEnd && <TurnEndRow turnEnd={turnEnd} finishedAt={ev.createdAt} copyText={ev.body} actions={checkpointActions} />}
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
  onInspectTool,
}: {
  taskId: TaskId;
  leadSeatId: SeatId;
  focusSeatId: SeatId | null;
  timelineActivityMode: 'main' | 'all';
  seatById: Map<SeatId, Seat>;
  onInspectTool: (payload: { tool: ToolStep; timing?: ToolTiming; seatHandle?: string } | null) => void;
}) {
  const liveStreams = useActiveLiveStreams();
  const entries = Object.entries(liveStreams).filter(
    ([seatId, stream]) =>
      stream.taskId === taskId &&
      (focusSeatId ? seatId === focusSeatId : timelineActivityMode === 'main' ? seatId === leadSeatId : true),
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
            {steps.length > 0 ? (
              <StepsRenderer
                steps={steps}
                streaming
                toolTimings={stream.toolTimings}
                onInspectTool={(tool, timing) => onInspectTool({ tool, timing, seatHandle: seat?.handle })}
              />
            ) : (
              <div className="inline-flex min-h-7 items-center gap-2 px-1.5 text-ui">
                <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
                <span className="activity-shimmer">思考中…</span>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
});

export function TimelineView() {
  const {
    selectTask, setFocusSeatId, setDrawerSeatId, setInspectedTool, setSeatModel, retrySeat,
    answerAskUser, setTimelineActivityMode, updateDraftConfig, setCenterTab,
  } = useSwarmActions();
  const {
    snapshot, activeTaskId, tasks, boardEvents, modelLists, capabilities,
    focusSeatId, timelineActivityMode, highlightedSeq, draftConfig,
  } = useShallowSwarm((s) => ({
    snapshot: s.snapshot, activeTaskId: s.activeTaskId, tasks: s.tasks, boardEvents: s.boardEvents,
    modelLists: s.modelLists, capabilities: s.capabilities, focusSeatId: s.focusSeatId,
    timelineActivityMode: s.timelineActivityMode, highlightedSeq: s.highlightedSeq, draftConfig: s.draftConfig,
  }));
  const hasActiveStreams = useSwarmSelector((s) => Object.keys(s.liveStreams).length > 0);

  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<number>>(() => new Set());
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

  const seatById = useMemo(() => new Map((snapshot?.seats ?? []).map((s) => [s.id, s])), [snapshot?.seats]);
  const handleOf = useCallback((id: SeatId) => seatById.get(id)?.handle, [seatById]);
  const openDiffTab = useCallback(() => setCenterTab('diff'), [setCenterTab]);

  useEffect(() => {
    if (highlightedSeq === null) return;
    if (snapshot && !focusSeatId && timelineActivityMode === 'main') {
      const grouped = groupTimelineItems(boardEvents.filter((ev) => !isEmptyAgentMessage(ev)), snapshot.task.leadSeatId);
      const hit = grouped.find((item) => item.type === 'collab' && item.events.some((e) => e.seq === highlightedSeq));
      if (hit && hit.type === 'collab') {
        setExpandedRuns((prev) => (prev.has(hit.key) ? prev : new Set(prev).add(hit.key)));
      }
    }
  }, [highlightedSeq, snapshot, focusSeatId, timelineActivityMode, boardEvents]);

  useEffect(() => {
    if (highlightedSeq === null) return;
    document.getElementById(`board-seq-${highlightedSeq}`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [highlightedSeq, expandedRuns]);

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
  const visibleEvents = focusSeatId
    ? timelineEvents.filter((ev) => eventInvolvesSeat(ev, focusSeatId))
    : timelineEvents;
  const timelineItems = groupedMainline ? groupTimelineItems(visibleEvents, leadSeatId) : null;
  const focusedSeat = focusSeatId ? seatById.get(focusSeatId) ?? null : null;

  const replySeatId = focusSeatId ?? leadSeatId;
  const minimapItems: TurnMinimapItem[] = [];
  for (const ev of visibleEvents) {
    if (ev.kind === 'user_message') minimapItems.push({ anchorId: `board-seq-${ev.seq}`, userText: previewText(ev.body, 120), assistantText: null });
    else if (minimapItems.length > 0 && ev.kind === 'agent_message' && ev.from.kind === 'seat' && ev.from.seatId === replySeatId && ev.body.trim()) {
      minimapItems[minimapItems.length - 1]!.assistantText = previewText(ev.body);
    }
  }

  const pendingQuotaGateSeatIds = new Set<SeatId>();
  const orphanPendingAskUsers: BoardEvent[] = [];
  const visibleSeqSet = new Set(visibleEvents.map((e) => e.seq));
  for (const ev of snapshot.pendingDecisionGates ? snapshot.pendingDecisionGates.map((g) => g.event) : boardEvents) {
    if (ev.taskId !== snapshot.task.id) continue;
    const gate = parseGatePayload(ev.payload);
    if (gate?.type === 'quota_blocked' && gate.status === 'pending') pendingQuotaGateSeatIds.add(gate.seatId);
    else if (gate?.type === 'ask_user' && gate.status === 'pending' && gate.decisionOwner !== 'lead' && !visibleSeqSet.has(ev.seq) && (!focusSeatId || (ev.from.kind === 'seat' && ev.from.seatId === focusSeatId))) {
      orphanPendingAskUsers.push(ev);
    }
  }
  const leadFullAccess = snapshot.seats.some((seat) => seat.id === snapshot.task.leadSeatId && seat.permission === 'full_access');
  const failedSeats = (focusedSeat ? [focusedSeat] : snapshot.seats.filter((s) => s.lifecycle !== 'dismissed')).filter(
    (s) => isRecoverableSeatFailure(s) && !pendingQuotaGateSeatIds.has(s.id) && !(leadFullAccess && s.role === 'member'),
  );

  const renderRow = (ev: BoardEvent) => {
    const senderSeatId = ev.from.kind === 'seat' ? ev.from.seatId : null;
    const turnKey = senderSeatId && ev.turnId ? `${senderSeatId}:${ev.turnId}` : null;
    return (
      <TimelineEventRow
        key={ev.seq}
        ev={ev}
        isHighlighted={highlightedSeq === ev.seq}
        leadSeatId={leadSeatId}
        focusSeatId={focusSeatId}
        projectDir={snapshot.task.projectDir ?? null}
        seatById={seatById}
        handleOf={handleOf}
        staffingProposalBySeq={staffingProposalBySeq}
        decidedProposalWithDecisionSeq={decidedProposalWithDecisionSeq}
        escalationGateSeqs={escalationGateSeqs}
        turnEvents={turnKey ? eventsByTurn.get(turnKey) : undefined}
        onOpenDrawer={setDrawerSeatId}
        onInspectTool={setInspectedTool}
        onAnswerAskUser={answerAskUser}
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
              {timelineActivityMode === 'main' && nonMainlineCount > 0 && <span>已收起 {nonMainlineCount} 条协作动态</span>}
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

          {timelineItems
            ? timelineItems.map((item) =>
                item.type === 'event' ? renderRow(item.ev) : (
                  <CollabRunBar
                    key={`run-${item.key}`}
                    events={item.events}
                    handleOf={handleOf}
                    expanded={expandedRuns.has(item.key)}
                    onToggle={() => toggleRun(item.key)}
                  >
                    {item.events.map(renderRow)}
                  </CollabRunBar>
                ),
              )
            : visibleEvents.map(renderRow)}

          <LiveStreamsRegion
            taskId={snapshot.task.id}
            leadSeatId={leadSeatId}
            focusSeatId={focusSeatId}
            timelineActivityMode={timelineActivityMode}
            seatById={seatById}
            onInspectTool={setInspectedTool}
          />

          {orphanPendingAskUsers.map(renderRow)}

          {failedSeats.length > 0 && (
            <div className="space-y-2.5 pt-1">
              {failedSeats.map((seat) => (
                <SeatRecoveryBanner key={seat.id} seat={seat} modelLists={modelLists} capabilities={capabilities} onRetry={(s) => retrySeat(s.taskId, s.id)} onSelectModel={(s, nextModel) => setSeatModel(s.id, nextModel)} />
              ))}
            </div>
          )}
        </div>
      </div>

      <TurnMinimap items={minimapItems} scrollRef={scrollRef as unknown as RefObject<HTMLElement | null>} />
      {!isAtBottom && (
        <Button type="button" variant="outline" size="icon" aria-label="回到底部" title="回到底部" onClick={() => void scrollToBottom()} className="absolute bottom-3 right-3 z-20 rounded-full bg-background/95 shadow-md">
          <ArrowDown className="size-4" />
        </Button>
      )}
    </div>
  );
}
