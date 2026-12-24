import { hasSavedReadingPosition, useReadingPosition } from '../lib/useReadingPosition';
import { requestActivity, resolvedArbitrations } from './timeline/requestActivity';
import { RequestProgress } from './timeline/RequestProgress';
import { attentionGates } from '../store/taskState';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BoardEvent, BoardSeq, SeatId } from '@swarmide/shared';
import { timelineGateRows } from './timeline/gateRows';
import { TimelineSourceControls } from './timeline/TimelineSourceControls';
import { Button } from '@/components/ui';
import { ScrollToBottomButton, useDetachedUnreadCount } from './timeline/ScrollToBottomButton';
import { TimelineEmptyState, TimelineLoadError, TimelineLoadingSkeleton } from './timeline/TimelineEmptyStates';
import { prefersReducedMotion } from './timeline/timelineFollow';
import { useTimelineFollow } from './timeline/useTimelineFollow';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { SeatAvatar } from '../lib/avatars';
import { SeatRecoveryBanner, isRecoverableSeatFailure } from './cards/SeatRecoveryBanner';
import { TeamStatusBar, useBottomBarMode } from './timeline/TeamStatusBar';
import { TurnMinimap, minimapEntries, currentRequest, type TurnMinimapItem } from './timeline/TurnMinimap';
import { CollabRunBar } from './timeline/CompactCollabEvent';
import { buildCommandRequestIndex, groupWithCommandResults, latestCommandResult } from './timeline/commandRequests';
import { CommandResultJump } from './timeline/CommandRequestRow';
import { TimelineEventRow, type TimelineRowContext } from './timeline/TimelineEventRow';
import { TimelineTurnRow } from './timeline/TimelineTurnRow';
import { LiveStreamsRegion, type SourceFilter } from './timeline/LiveStreamsRegion';
import { DraftWelcome } from './timeline/DraftWelcome';
import { MemberBrief } from './timeline/MemberBrief';
import { useTimelineVirtualWindow } from './timeline/useTimelineVirtualWindow';
import { buildFlatTimelineRows, computePinnedRowIndices, findFlatRowIndexBySeq, type FlatTimelineRow } from './timeline/virtualRows';
import {
  eventInvolvesSeat,
  groupTimelineItems,
  computeTurnTriggers,
  selectShownTriggers,
  isSilentTimelineEvent,
  isEmptyAgentMessage,
  isMainlineTimelineEvent,
  currentAssignmentOf,
} from './timeline/mainline';

export { isMainlineTimelineEvent };

function matchesSource(ev: BoardEvent, filter: SourceFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'system') return ev.from.kind === 'kernel';
  if (ev.from.kind === 'seat') return ev.from.seatId === filter;
  return ev.kind === 'user_message' && ev.to.includes(filter);
}

export function TimelineView() {
  const {
    selectTask,
    setFocusSeatId,
    setDrawerSeatId,
    setInspectedTool,
    setSeatModel,
    retrySeat,
    setTimelineActivityMode,
    setCenterTab,
    jumpToSeq,
  } = useSwarmActions();
  const {
    task,
    seats,
    assignments,
    turnSummaries,
    attention,
    activity,
    activeTaskId,
    boardEvents,
    modelLists,
    focusSeatId,
    timelineActivityMode,
    highlightedSeq,
  } = useShallowSwarm((s) => ({
    task: s.snapshot?.task,
    seats: s.snapshot?.seats,
    assignments: s.snapshot?.assignments,
    turnSummaries: s.snapshot?.turnSummaries,
    attention: s.snapshot?.attention,
    activity: s.snapshot?.activity,
    activeTaskId: s.activeTaskId,
    boardEvents: s.boardEvents,
    modelLists: s.modelLists,
    focusSeatId: s.focusSeatId,
    timelineActivityMode: s.timelineActivityMode,
    highlightedSeq: s.highlightedSeq,
  }));
  const switchingTask = useSwarmSelector((s) => s.switchingTask);
  const hasActiveStreams = useSwarmSelector((s) => Object.keys(s.liveStreams).length > 0);

  const [expandedRuns, setExpandedRuns] = useState<ReadonlySet<number>>(() => new Set());
  const [dirtyRowKeys, setDirtyRowKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [anchorRequest, setAnchorRequest] = useState<{ key: string; nonce: number } | null>(null);
  const [sourceFilterState, setSourceFilterState] = useState<{ taskId: string | null; value: SourceFilter }>({
    taskId: null,
    value: 'all',
  });
  const virtualTotalHeightRef = useRef(0);
  const follow = useTimelineFollow({
    taskId: task?.id ?? null,
    initialFollowing: highlightedSeq === null && !hasSavedReadingPosition(task?.id),
    virtualTotalHeightRef,
  });

  const toggleRun = useCallback(
    (key: number) => {
      setExpandedRuns((prev) => {
        const next = new Set(prev);
        if (next.has(key)) {
          next.delete(key);
        } else {
          next.add(key);
          follow.detachFollow();
          setAnchorRequest((cur) => ({ key: `run-${key}`, nonce: (cur?.nonce ?? 0) + 1 }));
        }
        return next;
      });
    },
    [follow.detachFollow],
  );

  const turnTriggers = useMemo(() => computeTurnTriggers(boardEvents), [boardEvents]);
  const jumpInChat = useCallback(
    (seq: number) => {
      if (activeTaskId) void jumpToSeq(activeTaskId, seq as BoardSeq, 'chat');
    },
    [activeTaskId, jumpToSeq],
  );
  const seatById = useMemo(() => new Map((seats ?? []).map((s) => [s.id, s])), [seats]);
  const handleOf = useCallback((id: SeatId) => seatById.get(id)?.handle, [seatById]);
  const assignmentById = useMemo(() => new Map((assignments ?? []).map((view) => [view.id, view])), [assignments]);
  const openDiffTab = useCallback(() => setCenterTab('diff'), [setCenterTab]);

  const leadSeatId = task?.leadSeatId ?? ('' as SeatId);
  const projectDir = task?.projectDir ?? null;
  const timelineEvents = useMemo(() => boardEvents.filter((ev) => !isEmptyAgentMessage(ev)), [boardEvents]);
  const closedArbitrations = useMemo(() => resolvedArbitrations(timelineEvents), [timelineEvents]);
  const sourceFilter: SourceFilter =
    task && !focusSeatId && timelineActivityMode === 'all' && sourceFilterState.taskId === task.id ? sourceFilterState.value : 'all';
  const hasTask = Boolean(task);
  const visibleEvents = useMemo(() => {
    if (!hasTask) return [];
    return focusSeatId
      ? timelineEvents.filter((ev) => eventInvolvesSeat(ev, focusSeatId, assignmentById))
      : timelineEvents.filter((ev) => matchesSource(ev, sourceFilter));
  }, [hasTask, timelineEvents, focusSeatId, sourceFilter, assignmentById]);

  const { staffingProposalByReceipt, decidedProposalWithDecisionSeq, escalationGateSeqs, askUserGateSeqs, gateRedirects } = useMemo(
    () => timelineGateRows(boardEvents, visibleEvents),
    [boardEvents, visibleEvents],
  );
  const commandIndex = useMemo(() => buildCommandRequestIndex(visibleEvents, boardEvents), [visibleEvents, boardEvents]);
  const displayEvents = useMemo(
    () => (commandIndex.secondarySeqs.size > 0 ? visibleEvents.filter((ev) => !commandIndex.secondarySeqs.has(ev.seq)) : visibleEvents),
    [visibleEvents, commandIndex.secondarySeqs],
  );
  const groupedMainline = Boolean(task) && !focusSeatId && timelineActivityMode === 'main';
  const turnOwner = task ? (focusSeatId ?? (sourceFilter !== 'all' && sourceFilter !== 'system' ? sourceFilter : null)) : null;
  const isSilent = useCallback(
    (ev: BoardEvent) =>
      isSilentTimelineEvent(ev, { decidedProposalSeqs: decidedProposalWithDecisionSeq, escalationGateSeqs, askUserGateSeqs }),
    [decidedProposalWithDecisionSeq, escalationGateSeqs, askUserGateSeqs],
  );
  // Grouped mainline keeps late command results as light pointers back to their card; other modes merge them.
  const grouped = useMemo(
    () =>
      !hasTask
        ? null
        : groupedMainline
          ? groupWithCommandResults(visibleEvents, commandIndex, leadSeatId, isSilent)
          : turnOwner
            ? { items: groupTimelineItems(displayEvents, turnOwner, { foldOutsideTurns: false }), late: null }
            : null,
    [hasTask, groupedMainline, visibleEvents, commandIndex, leadSeatId, isSilent, turnOwner, displayEvents],
  );
  const timelineItems = grouped?.items ?? null;
  const lateCommandBundleBySeq = grouped?.late ?? null;
  const mergedGateOf = useCallback(
    (seq: number | null) => (seq === null ? null : (gateRedirects.get(seq) ?? commandIndex.secondarySeqToPrimary.get(seq) ?? null)),
    [gateRedirects, commandIndex.secondarySeqToPrimary],
  );

  const loadTurnSteps = useSwarmControllers().history.turnSteps;
  const attentionBySeq = useMemo(() => new Map(attentionGates(attention).map((item) => [item.id, item])), [attention]);
  const rowCtx = useMemo<TimelineRowContext>(
    () => ({
      closedArbitrations,
      attentionBySeq,
      commandBundleBySeq: commandIndex.bundleByPrimarySeq,
      lateCommandBundleBySeq: lateCommandBundleBySeq ?? undefined,
      leadSeatId,
      focusSeatId,
      projectDir,
      seatById,
      handleOf,
      staffingProposalByReceipt,
      decidedProposalWithDecisionSeq,
      escalationGateSeqs,
      askUserGateSeqs,
      onJumpToSeq: jumpInChat,
      onOpenDrawer: setDrawerSeatId,
      onInspectTool: setInspectedTool,
      onOpenDiff: openDiffTab,
      loadTurnSteps,
    }),
    [
      closedArbitrations,
      attentionBySeq,
      commandIndex.bundleByPrimarySeq,
      lateCommandBundleBySeq,
      leadSeatId,
      focusSeatId,
      projectDir,
      seatById,
      handleOf,
      staffingProposalByReceipt,
      decidedProposalWithDecisionSeq,
      escalationGateSeqs,
      askUserGateSeqs,
      jumpInChat,
      setDrawerSeatId,
      setInspectedTool,
      openDiffTab,
      loadTurnSteps,
    ],
  );

  useEffect(() => {
    setExpandedRuns(new Set());
    setDirtyRowKeys(new Set());
    setAnchorRequest(null);
  }, [task?.id]);

  const shownTimelineItems = useMemo(() => {
    if (groupedMainline && timelineItems) return requestActivity(timelineItems, turnSummaries ?? [], leadSeatId, closedArbitrations);
    return timelineItems?.filter((item) => item.type !== 'event' || !isSilent(item.ev)) ?? null;
  }, [timelineItems, isSilent, groupedMainline, turnSummaries, leadSeatId, closedArbitrations]);
  useEffect(() => {
    if (highlightedSeq === null || !task || !groupedMainline || !timelineItems) return;
    const targetSeq = mergedGateOf(highlightedSeq) ?? highlightedSeq;
    const parent = shownTimelineItems?.find((item) => item.type === 'activity' && item.seqs.includes(targetSeq));
    const hit = (parent?.type === 'activity' ? parent.items : timelineItems).find(
      (item) => item.type === 'collab' && item.events.some((e) => e.seq === highlightedSeq || e.seq === targetSeq),
    );
    const keys = [parent?.type === 'activity' ? parent.key : null, hit?.type === 'collab' ? hit.key : null].filter(
      (k): k is number => k !== null,
    );
    if (keys.length) setExpandedRuns((prev) => (keys.every((k) => prev.has(k)) ? prev : new Set([...prev, ...keys])));
  }, [highlightedSeq, task, groupedMainline, timelineItems, mergedGateOf, shownTimelineItems]);

  useEffect(() => {
    if (highlightedSeq === null || !task) return;
    const target = boardEvents.find((ev) => ev.seq === highlightedSeq);
    if (!target) return;
    if (focusSeatId) {
      if (!eventInvolvesSeat(target, focusSeatId, assignmentById)) setFocusSeatId(null);
    } else if (timelineActivityMode === 'all' && sourceFilterState.taskId === task.id && !matchesSource(target, sourceFilterState.value)) {
      setSourceFilterState({ taskId: null, value: 'all' });
    }
  }, [highlightedSeq, task, boardEvents, focusSeatId, timelineActivityMode, sourceFilterState, setFocusSeatId, assignmentById]);

  const bottomBarShown = groupedMainline || Boolean(task && focusSeatId);
  const bottomBarMode = useBottomBarMode({ activity, allSeats: seats ?? [], focusSeatId, leadSeatId, enabled: bottomBarShown });
  const flatRows = useMemo(
    () => buildFlatTimelineRows(shownTimelineItems, displayEvents, expandedRuns),
    [shownTimelineItems, displayEvents, expandedRuns],
  );
  const rowKeys = useMemo(() => flatRows.map((row) => row.key), [flatRows]);
  const pinnedRowIndices = useMemo(() => computePinnedRowIndices(flatRows, dirtyRowKeys), [flatRows, dirtyRowKeys]);
  const effectiveHighlightedSeq = highlightedSeq !== null ? (mergedGateOf(highlightedSeq) ?? highlightedSeq) : null;
  const highlightedIndex = useMemo(
    () => (effectiveHighlightedSeq === null ? null : findFlatRowIndexBySeq(flatRows, effectiveHighlightedSeq)),
    [effectiveHighlightedSeq, flatRows],
  );

  const virtual = useTimelineVirtualWindow({
    taskKey: task?.id ?? null,
    scrollRef: follow.scrollRef,
    keys: rowKeys,
    // Seq plus the row holding it: when a jump first lands on a folded run and the run then expands into
    // its own rows, the target moves to a new row and the virtual window must scroll a second time.
    highlightedKey:
      effectiveHighlightedSeq === null
        ? null
        : `${effectiveHighlightedSeq}:${highlightedIndex === null ? '' : (flatRows[highlightedIndex]?.key ?? '')}`,
    highlightedIndex,
    anchorRequest,
    pinnedIndices: pinnedRowIndices,
    following: follow.following,
    followingRef: follow.followingRef,
    virtualTotalHeightRef,
    runProgrammaticScroll: follow.runProgrammaticScroll,
    detachFollow: follow.detachFollow,
  });

  useReadingPosition(
    task?.id,
    follow.scrollRef,
    rowKeys,
    effectiveHighlightedSeq,
    follow.detachFollow,
    virtual.slice.virtualized,
    virtual.scrollToIndex,
    follow.runProgrammaticScroll,
  );

  const unreadCount = useDetachedUnreadCount(task?.id, follow.following, visibleEvents);

  useLayoutEffect(() => {
    if (!virtual.slice.virtualized) follow.pinToBottomIfFollowing();
  }, [flatRows.length, hasActiveStreams, bottomBarMode, virtual.slice.virtualized, follow.pinToBottomIfFollowing]);

  const markRowDirty = useCallback((target: EventTarget | null) => {
    const el = target instanceof Element ? target.closest('[data-virtual-key]') : null;
    const key = el?.getAttribute('data-virtual-key');
    if (!key) return;
    setDirtyRowKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  }, []);

  useEffect(() => {
    if (effectiveHighlightedSeq === null) return;
    follow.detachFollow();
    const target = document.getElementById(`board-seq-${effectiveHighlightedSeq}`);
    if (!target) return;
    follow.runProgrammaticScroll(() => {
      target.scrollIntoView?.({ block: 'center', behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    });
  }, [effectiveHighlightedSeq, expandedRuns, focusSeatId, sourceFilterState, follow.detachFollow, follow.runProgrammaticScroll]);
  if (!task && activeTaskId && !switchingTask) return <TimelineLoadError onRetry={() => void selectTask(activeTaskId)} />;
  if (!task && activeTaskId) return <TimelineLoadingSkeleton />;

  if (!task || !seats || !assignments) {
    return <DraftWelcome />;
  }

  const hasMemberSeats = seats.some((s) => s.role === 'member' && s.lifecycle !== 'dismissed');
  const nonMainlineCount = timelineEvents.reduce((acc, ev) => (isMainlineTimelineEvent(ev, leadSeatId) ? acc : acc + 1), 0);
  const showActivityModeSwitcher = !focusSeatId && (hasMemberSeats || nonMainlineCount > 0);
  const sourceOptions: { value: SourceFilter; label: string }[] = [{ value: 'all', label: '全部' }];
  if (!focusSeatId && timelineActivityMode === 'all') {
    const speakers = new Set(timelineEvents.flatMap((ev) => (ev.from.kind === 'seat' ? [ev.from.seatId] : [])));
    const ordered = [...seats].sort((a, b) => Number(b.id === leadSeatId) - Number(a.id === leadSeatId));
    for (const seat of ordered) {
      if (speakers.has(seat.id) || (seat.lifecycle !== 'dismissed' && seat.id !== leadSeatId)) {
        sourceOptions.push({ value: seat.id, label: seat.id === leadSeatId ? '主控' : `@${seat.handle}` });
      }
    }
    if (timelineEvents.some((ev) => ev.from.kind === 'kernel')) sourceOptions.push({ value: 'system', label: '系统' });
  }
  const shownTriggers = selectShownTriggers(
    timelineItems ?? visibleEvents.map((ev) => ({ type: 'event' as const, ev })),
    turnTriggers,
    isSilent,
  );
  const claimedTurnIds = new Set(
    (timelineItems ?? []).flatMap((item) => (item.type === 'turn' && !item.final ? [item.kernelTurnId ?? item.turnId] : [])),
  );
  const focusedSeat = focusSeatId ? (seatById.get(focusSeatId) ?? null) : null;
  const focusedBrief = focusedSeat ? currentAssignmentOf(assignments, focusedSeat.id) : null;

  const minimapItems = minimapEntries(visibleEvents, focusSeatId ?? leadSeatId);
  const minimapCurrentHint = virtual.slice.virtualized ? currentRequest(minimapItems, flatRows, virtual.readingIndex) : null;
  const handleMinimapJump = (item: TurnMinimapItem) => {
    follow.detachFollow();
    if (virtual.slice.virtualized && item.seq !== undefined) {
      const idx = findFlatRowIndexBySeq(flatRows, item.seq);
      if (idx !== null) {
        virtual.scrollToIndex(idx, 'start');
        return;
      }
    }
    follow.runProgrammaticScroll(() => {
      document.getElementById(item.anchorId)?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
    });
  };

  const pendingQuotaGateSeatIds = new Set<SeatId>();
  const pendingViews = attentionGates(attention);
  for (const view of pendingViews) {
    if (view.taskId !== task.id || view.status !== 'pending' || view.lane !== 'decision' || view.detail.type !== 'quota_blocked') continue;
    pendingQuotaGateSeatIds.add(view.detail.seatId);
  }
  const failedSeats = (focusedSeat ? [focusedSeat] : seats.filter((s) => s.lifecycle !== 'dismissed')).filter(
    (s) => isRecoverableSeatFailure(s) && !pendingQuotaGateSeatIds.has(s.id),
  );

  const renderRow = (ev: BoardEvent, inFold = false) => {
    return (
      <TimelineEventRow
        key={ev.seq}
        ev={ev}
        ctx={rowCtx}
        isHighlighted={highlightedSeq === ev.seq || mergedGateOf(highlightedSeq) === ev.seq}
        trigger={inFold ? undefined : shownTriggers.get(ev.seq)}
        inFold={inFold}
      />
    );
  };

  const renderFlatRow = (row: FlatTimelineRow) => {
    if (row.kind === 'activity')
      return (
        <RequestProgress
          activity={row.item}
          handleOf={handleOf}
          assignments={assignmentById}
          open={row.expanded}
          toggle={() => toggleRun(row.item.key)}
        />
      );
    if (row.kind === 'event') return renderRow(row.ev);
    if (row.kind === 'turn') {
      return (
        <TimelineTurnRow
          item={row.item}
          ctx={rowCtx}
          highlightedSeq={effectiveHighlightedSeq}
          renderRow={renderRow}
          seatHandle={seatById.get(row.item.seatId)?.handle}
          review={turnTriggers.get(row.item.parts.find((p) => p.kind === 'steps')?.ev.seq ?? -1)?.kind === 'review_request'}
          trigger={shownTriggers.get(row.item.parts.find((p) => p.kind === 'steps')?.ev.seq ?? -1)}
        />
      );
    }
    if (row.kind === 'collab-inline') {
      const result = row.expanded ? null : latestCommandResult(row.item.events, commandIndex.bundleByPrimarySeq, lateCommandBundleBySeq);
      return (
        <CollabRunBar
          events={row.item.events}
          handleOf={handleOf}
          assignment={row.item.assignmentId ? assignmentById.get(row.item.assignmentId) : undefined}
          expanded={row.expanded}
          onToggle={() => toggleRun(row.item.key)}
          headerAction={result ? <CommandResultJump bundle={result} onJumpToCard={jumpInChat} /> : undefined}
        >
          {row.item.events.map((ev) => renderRow(ev))}
        </CollabRunBar>
      );
    }
    if (row.kind === 'collab-head') {
      return (
        <CollabRunBar
          events={row.item.events}
          handleOf={handleOf}
          assignment={row.item.assignmentId ? assignmentById.get(row.item.assignmentId) : undefined}
          expanded={row.expanded}
          onToggle={() => toggleRun(row.item.key)}
        />
      );
    }
    return <div className="ml-[13px] border-l border-border pl-[17px] py-1.5">{renderRow(row.ev)}</div>;
  };

  return (
    <div className="relative flex-1 min-h-0 flex flex-col">
      {focusedSeat && (
        <div data-testid="focus-seat-header" className="flex shrink-0 items-center justify-between gap-3 bg-muted px-6 py-2">
          <div className="mx-auto flex w-full max-w-[780px] items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2 text-ui">
              <SeatAvatar handle={focusedSeat.handle} size={20} runtime={focusedSeat.runtime} />
              <span className="shrink-0 font-medium text-foreground">@{focusedSeat.handle} 的会话</span>
              <span className="truncate text-xs text-muted-foreground">只显示与 TA 相关的消息；不带 @ 的消息直接发给 TA</span>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => setFocusSeatId(null)} className="h-7 shrink-0 px-2.5 text-xs">
              返回全局对话
            </Button>
          </div>
        </div>
      )}
      {focusedBrief && (
        <MemberBrief
          assignment={focusedBrief}
          leadHandle={seatById.get(leadSeatId)?.handle ?? '主控'}
          onOpen={focusedBrief.handoffSeq !== null ? () => void jumpToSeq(task.id, focusedBrief.handoffSeq, 'chat') : undefined}
        />
      )}
      <div ref={follow.attachScrollRef} data-testid="timeline-scroll-container" className="flex-1 overflow-y-auto px-6 py-4">
        <div
          ref={follow.attachContentRef}
          data-testid="timeline-content"
          className="mx-auto w-full max-w-[780px] overflow-x-clip space-y-4"
        >
          {showActivityModeSwitcher && (
            <TimelineSourceControls
              mode={timelineActivityMode}
              source={sourceFilter}
              sources={sourceOptions}
              onSource={(value) => setSourceFilterState({ taskId: task.id, value })}
              onMode={(mode) => setTimelineActivityMode(mode, task.id)}
            />
          )}

          {visibleEvents.length === 0 && !hasActiveStreams && <TimelineEmptyState focusedHandle={focusedSeat?.handle} />}

          {/* Unified container skeleton across virtualized (>300) and non-virtualized (<=300) modes so crossing the threshold never remounts existing rows or discards active edits. */}
          <div
            data-testid={shownTimelineItems ? 'timeline-items' : 'timeline-virtual-list'}
            data-virtualized={virtual.slice.virtualized ? 'true' : undefined}
            data-total-rows={virtual.slice.virtualized ? flatRows.length : undefined}
            data-rendered-rows={virtual.slice.virtualized ? Math.max(0, virtual.slice.endIndex - virtual.slice.startIndex + 1) : undefined}
            className={shownTimelineItems ? undefined : 'space-y-4'}
            onInputCapture={(e) => markRowDirty(e.target)}
            onChangeCapture={(e) => markRowDirty(e.target)}
          >
            <div
              data-testid="timeline-virtual-top-spacer"
              aria-hidden="true"
              hidden={!virtual.slice.virtualized || virtual.slice.topSpacer <= 0}
              style={virtual.slice.virtualized && virtual.slice.topSpacer > 0 ? { height: virtual.slice.topSpacer } : undefined}
            />
            {virtual.slice.indices.map((i) => {
              const row = flatRows[i]!;
              const inWindow = !virtual.slice.virtualized || (i >= virtual.slice.startIndex && i <= virtual.slice.endIndex);
              return (
                <div
                  key={row.key}
                  ref={virtual.slice.virtualized && inWindow ? virtual.measureRowRef(row.key) : undefined}
                  data-gap={inWindow && row.gap ? row.gap : undefined}
                  data-virtual-key={row.key}
                  data-virtual-row={virtual.slice.virtualized && inWindow ? 'true' : undefined}
                  data-virtual-pinned-offscreen={virtual.slice.virtualized && !inWindow ? 'true' : undefined}
                  data-virtual-index={virtual.slice.virtualized ? i : undefined}
                  hidden={!inWindow}
                  className={inWindow ? row.gap : undefined}
                >
                  {renderFlatRow(row)}
                </div>
              );
            })}
            <div
              data-testid="timeline-virtual-bottom-spacer"
              aria-hidden="true"
              hidden={!virtual.slice.virtualized || virtual.slice.bottomSpacer <= 0}
              style={virtual.slice.virtualized && virtual.slice.bottomSpacer > 0 ? { height: virtual.slice.bottomSpacer } : undefined}
            />
          </div>

          <LiveStreamsRegion
            taskId={task.id}
            leadSeatId={leadSeatId}
            focusSeatId={focusSeatId}
            timelineActivityMode={timelineActivityMode}
            seatById={seatById}
            claimedTurnIds={claimedTurnIds}
            sourceFilter={sourceFilter}
            onInspectTool={setInspectedTool}
          />

          {failedSeats.length > 0 && (
            <div className="space-y-2.5 pt-1">
              {failedSeats.map((seat) => (
                <SeatRecoveryBanner
                  key={seat.id}
                  seat={seat}
                  modelLists={modelLists}
                  onRetry={(s) => retrySeat(s.taskId, s.id)}
                  onSelectModel={(s, nextModel) => setSeatModel(s.id, nextModel)}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      {bottomBarShown && activity && (
        <TeamStatusBar
          activity={activity}
          taskId={task.id}
          allSeats={seats}
          focusSeatId={focusSeatId}
          leadSeatId={leadSeatId}
          onOpenSeat={setDrawerSeatId}
        />
      )}
      <TurnMinimap items={minimapItems} scrollRef={follow.scrollRef} onJumpItem={handleMinimapJump} currentHint={minimapCurrentHint} />
      <ScrollToBottomButton
        visible={follow.showScrollToBottom}
        unreadCount={unreadCount}
        bottomBarMode={bottomBarMode}
        onClick={() => follow.scrollToBottom({ smooth: !virtual.slice.virtualized })}
      />
    </div>
  );
}
