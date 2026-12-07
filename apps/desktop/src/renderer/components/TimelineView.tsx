import { attentionGateEvent, attentionGates } from '../store/taskState';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useStickToBottom } from 'use-stick-to-bottom';
import { ArrowDown } from 'lucide-react';
import {
  parseGatePayload,
  type BoardEvent,
  type BoardSeq,
  type SeatId,
  type StaffingProposalPayload,
} from '@swarmide/shared';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { SeatAvatar } from '../lib/avatars';
import { SeatRecoveryBanner, isRecoverableSeatFailure } from './cards/SeatRecoveryBanner';
import { TeamStatusBar, useBottomBarMode } from './timeline/TeamStatusBar';
import { TurnMinimap, previewText, type TurnMinimapItem } from './timeline/TurnMinimap';
import { CollabRunBar } from './timeline/CompactCollabEvent';
import { TimelineEventRow, type TimelineRowContext } from './timeline/TimelineEventRow';
import { TimelineTurnRow } from './timeline/TimelineTurnRow';
import { LiveStreamsRegion, type SourceFilter } from './timeline/LiveStreamsRegion';
import { DraftWelcome } from './timeline/DraftWelcome';
import { useTimelineVirtualWindow } from './timeline/useTimelineVirtualWindow';
import {
  buildFlatTimelineRows,
  computePinnedRowIndices,
  findFlatRowIndexBySeq,
  type FlatTimelineRow,
} from './timeline/virtualRows';
import {
  eventInvolvesSeat,
  groupTimelineItems,
  computeTurnTriggers,
  selectShownTriggers,
  isSilentTimelineEvent,
  isEmptyAgentMessage,
  isMainlineTimelineEvent,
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
  const [dirtyRowKeys, setDirtyRowKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [anchorRequest, setAnchorRequest] = useState<{ key: string; nonce: number } | null>(null);
  const [sourceFilterState, setSourceFilterState] = useState<{ taskId: string | null; value: SourceFilter }>({ taskId: null, value: 'all' });
  const askUserGateCacheRef = useRef<{ key: string; seqs: ReadonlySet<number>; receiptToGate: Map<number, number> }>({ key: '', seqs: new Set(), receiptToGate: new Map() });
  const stickyTalentGatesRef = useRef<{ taskId: string | null; events: Map<number, BoardEvent> }>({ taskId: null, events: new Map() });
  const toggleRun = useCallback((key: number) => {
    setExpandedRuns((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
        setAnchorRequest((cur) => ({ key: `run-${key}`, nonce: (cur?.nonce ?? 0) + 1 }));
      }
      return next;
    });
  }, []);

  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottom({ resize: 'instant', initial: 'instant' });

  const { staffingProposalBySeq, decidedProposalWithDecisionSeq, escalationGateSeqs } = useMemo(() => {
    const bySeq = new Map<number, { ev: BoardEvent; payload: StaffingProposalPayload }>();
    const hasDecision = new Set<number>();
    const escalationSeqs = new Set<number>();
    for (const ev of boardEvents) {
      const gate = parseGatePayload(ev.payload);
      if (gate?.type === 'staffing_proposal') bySeq.set(ev.seq, { ev, payload: gate });
      else if (gate?.type === 'review_escalation') escalationSeqs.add(ev.seq);
      if (ev.kind === 'system' && ev.payload && typeof ev.payload === 'object' && (ev.payload as { type?: unknown }).type === 'staffing_decision') {
        const pSeq = Number((ev.payload as { proposalSeq?: unknown }).proposalSeq);
        if (Number.isFinite(pSeq)) hasDecision.add(pSeq);
      }

    }
    return { staffingProposalBySeq: bySeq, decidedProposalWithDecisionSeq: hasDecision, escalationGateSeqs: escalationSeqs };
  }, [boardEvents]);

  const turnTriggers = useMemo(() => computeTurnTriggers(boardEvents), [boardEvents]);
  const jumpInChat = useCallback((seq: number) => { if (activeTaskId) void jumpToSeq(activeTaskId, seq as BoardSeq, 'chat'); }, [activeTaskId, jumpToSeq]);
  const seatById = useMemo(() => new Map((snapshot?.seats ?? []).map((s) => [s.id, s])), [snapshot?.seats]);
  const handleOf = useCallback((id: SeatId) => seatById.get(id)?.handle, [seatById]);
  const assignmentById = useMemo(() => new Map((snapshot?.assignments ?? []).map((view) => [view.id, view])), [snapshot?.assignments]);
  const openDiffTab = useCallback(() => setCenterTab('diff'), [setCenterTab]);

  const leadSeatId = snapshot?.task.leadSeatId ?? ('' as SeatId);
  const projectDir = snapshot?.task.projectDir ?? null;
  const timelineEvents = useMemo(() => boardEvents.filter((ev) => !isEmptyAgentMessage(ev)), [boardEvents]);
  const sourceFilter: SourceFilter = snapshot && !focusSeatId && timelineActivityMode === 'all' && sourceFilterState.taskId === snapshot.task.id
    ? sourceFilterState.value
    : 'all';
  const visibleEvents = useMemo(() => {
    if (!snapshot) return [];
    return focusSeatId
      ? timelineEvents.filter((ev) => eventInvolvesSeat(ev, focusSeatId))
      : timelineEvents.filter((ev) => matchesSource(ev, sourceFilter));
  }, [snapshot, timelineEvents, focusSeatId, sourceFilter]);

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
  // 仅当已裁决的成员变更卡在当前视图可见时才静默其决策回执，并把回执序号映射到卡片，保证搜索/跳转仍能定位。
  const { rosterGateSeqs, rosterReceiptToGate } = useMemo(() => {
    const seqs = new Set<number>();
    const receiptToGate = new Map<number, number>();
    for (const ev of visibleEvents) {
      if (ev.kind !== 'gate') continue;
      const gate = parseGatePayload(ev.payload);
      if (gate?.type !== 'roster_change' || gate.status === 'pending') continue;
      seqs.add(ev.seq);
      if (typeof gate.receiptSeq === 'number') receiptToGate.set(gate.receiptSeq, ev.seq);
    }
    return { rosterGateSeqs: seqs, rosterReceiptToGate: receiptToGate };
  }, [visibleEvents]);
  const mergedGateOf = useCallback(
    (seq: number | null) => (seq === null ? null : askUserReceiptToGate.get(seq) ?? rosterReceiptToGate.get(seq) ?? null),
    [askUserReceiptToGate, rosterReceiptToGate],
  );

  const loadTurnSteps = useSwarmControllers().history.turnSteps;
  const rowCtx = useMemo<TimelineRowContext>(() => ({
    leadSeatId,
    focusSeatId,
    projectDir,
    seatById,
    handleOf,
    staffingProposalBySeq,
    decidedProposalWithDecisionSeq,
    escalationGateSeqs,
    rosterGateSeqs,
    askUserGateSeqs,
    onJumpToSeq: jumpInChat,
    onOpenDrawer: setDrawerSeatId,
    onInspectTool: setInspectedTool,
    onOpenDiff: openDiffTab,
    loadTurnSteps,
  }), [
    leadSeatId,
    focusSeatId,
    projectDir,
    seatById,
    handleOf,
    staffingProposalBySeq,
    decidedProposalWithDecisionSeq,
    escalationGateSeqs,
    rosterGateSeqs,
    askUserGateSeqs,
    jumpInChat,
    setDrawerSeatId,
    setInspectedTool,
    openDiffTab,
    loadTurnSteps,
  ]);

  useEffect(() => {
    if (highlightedSeq === null || !snapshot || focusSeatId || timelineActivityMode !== 'main') return;
    const grouped = groupTimelineItems(boardEvents.filter((ev) => !isEmptyAgentMessage(ev)), snapshot.task.leadSeatId);
    const hit = grouped.find((item) => item.type === 'collab' && item.events.some((e) => {
      if (e.seq === highlightedSeq) return true;
      const g = parseGatePayload(e.payload);
      return (g?.type === 'ask_user' && g.status === 'resolved' && g.receiptSeq === highlightedSeq) ||
        (g?.type === 'roster_change' && g.status !== 'pending' && g.receiptSeq === highlightedSeq);
    }));
    if (hit?.type === 'collab') setExpandedRuns((prev) => (prev.has(hit.key) ? prev : new Set(prev).add(hit.key)));
  }, [highlightedSeq, snapshot, focusSeatId, timelineActivityMode, boardEvents]);

  useEffect(() => {
    if (highlightedSeq === null || !snapshot) return;
    const target = boardEvents.find((ev) => ev.seq === highlightedSeq);
    if (!target) return;
    if (focusSeatId) {
      if (!eventInvolvesSeat(target, focusSeatId)) setFocusSeatId(null);
    } else if (timelineActivityMode === 'all' && sourceFilterState.taskId === snapshot.task.id && !matchesSource(target, sourceFilterState.value)) {
      setSourceFilterState({ taskId: null, value: 'all' });
    }
  }, [highlightedSeq, snapshot, boardEvents, focusSeatId, timelineActivityMode, sourceFilterState, setFocusSeatId]);

  const groupedMainline = Boolean(snapshot) && !focusSeatId && timelineActivityMode === 'main';
  const bottomBarShown = groupedMainline || Boolean(snapshot && focusSeatId);
  const bottomBarMode = useBottomBarMode({ allSeats: snapshot?.seats ?? [], focusSeatId, leadSeatId, enabled: bottomBarShown });
  const turnOwner = snapshot ? (focusSeatId ?? (sourceFilter !== 'all' && sourceFilter !== 'system' ? sourceFilter : null)) : null;
  const isSilent = useCallback(
    (ev: BoardEvent) => isSilentTimelineEvent(ev, { decidedProposalSeqs: decidedProposalWithDecisionSeq, escalationGateSeqs, rosterGateSeqs, askUserGateSeqs }),
    [decidedProposalWithDecisionSeq, escalationGateSeqs, rosterGateSeqs, askUserGateSeqs],
  );
  const timelineItems = useMemo(
    () => (!snapshot ? null : groupedMainline ? groupTimelineItems(visibleEvents, leadSeatId) : turnOwner ? groupTimelineItems(visibleEvents, turnOwner, { foldOutsideTurns: false }) : null),
    [snapshot, groupedMainline, visibleEvents, leadSeatId, turnOwner],
  );
  const shownTimelineItems = useMemo(
    () => (timelineItems ? timelineItems.filter((item) => !(item.type === 'event' && isSilent(item.ev))) : null),
    [timelineItems, isSilent],
  );
  const flatRows = useMemo(
    () => buildFlatTimelineRows(shownTimelineItems, visibleEvents, expandedRuns),
    [shownTimelineItems, visibleEvents, expandedRuns],
  );
  const rowKeys = useMemo(() => flatRows.map((row) => row.key), [flatRows]);
  const pinnedRowIndices = useMemo(() => computePinnedRowIndices(flatRows, dirtyRowKeys), [flatRows, dirtyRowKeys]);
  const effectiveHighlightedSeq = highlightedSeq !== null ? (mergedGateOf(highlightedSeq) ?? highlightedSeq) : null;
  const highlightedIndex = useMemo(
    () => (effectiveHighlightedSeq === null ? null : findFlatRowIndexBySeq(flatRows, effectiveHighlightedSeq)),
    [effectiveHighlightedSeq, flatRows],
  );

  const virtual = useTimelineVirtualWindow({
    taskKey: snapshot?.task.id ?? null,
    scrollRef: scrollRef as unknown as RefObject<HTMLElement | null>,
    keys: rowKeys,
    highlightedKey: effectiveHighlightedSeq,
    highlightedIndex,
    anchorRequest,
    pinnedIndices: pinnedRowIndices,
    isAtBottom,
  });

  useEffect(() => {
    setDirtyRowKeys(new Set());
    setAnchorRequest(null);
  }, [snapshot?.task.id]);

  const markRowDirty = useCallback((target: EventTarget | null) => {
    const el = target instanceof Element ? target.closest('[data-virtual-key]') : null;
    const key = el?.getAttribute('data-virtual-key');
    if (!key) return;
    setDirtyRowKeys((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  }, []);

  useEffect(() => {
    if (highlightedSeq !== null) document.getElementById(`board-seq-${highlightedSeq}`)?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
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
          <div className="h-3 w-1/3 rounded bg-muted" />
          <div className="space-y-2.5"><div className="h-3 w-10/12 rounded bg-secondary" /><div className="h-3 w-2/3 rounded bg-secondary" /></div>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <DraftWelcome
        projectDir={draftConfig.projectDir ?? null} tasks={tasks}
        onPickDir={() => void handlePickDraftDir()}
        onClearDir={() => updateDraftConfig({ projectDir: null })}
        onSelectTask={(id) => void selectTask(id)}
      />
    );
  }

  const hasMemberSeats = snapshot.seats.some((s) => s.role === 'member' && s.lifecycle !== 'dismissed');
  const nonMainlineCount = timelineEvents.reduce((acc, ev) => (isMainlineTimelineEvent(ev, leadSeatId) ? acc : acc + 1), 0);
  const showActivityModeSwitcher = !focusSeatId && (hasMemberSeats || nonMainlineCount > 0);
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
  const shownTriggers = selectShownTriggers(timelineItems ?? visibleEvents.map((ev) => ({ type: 'event' as const, ev })), turnTriggers, isSilent);
  const claimedTurnIds = new Set((timelineItems ?? []).flatMap((item) => (item.type === 'turn' && !item.final ? [item.kernelTurnId ?? item.turnId] : [])));
  const focusedSeat = focusSeatId ? seatById.get(focusSeatId) ?? null : null;

  const replySeatId = focusSeatId ?? leadSeatId;
  const minimapItems: TurnMinimapItem[] = [];
  for (const ev of visibleEvents) {
    if (ev.kind === 'user_message') minimapItems.push({ anchorId: `board-seq-${ev.seq}`, seq: ev.seq, userText: previewText(ev.body, 120), assistantText: null });
    else if (minimapItems.length > 0 && ev.kind === 'agent_message' && ev.from.kind === 'seat' && ev.from.seatId === replySeatId && ev.body.trim()) {
      minimapItems[minimapItems.length - 1]!.assistantText = previewText(ev.body);
    }
  }
  const minimapCurrentHint = (() => {
    if (!virtual.slice.virtualized || minimapItems.length === 0) return null;
    const midIdx = Math.min(flatRows.length - 1, Math.max(0, Math.floor((virtual.slice.startIndex + virtual.slice.endIndex) / 2)));
    const midSeq = flatRows[midIdx]?.seqs[0];
    if (midSeq === undefined) return minimapItems.length - 1;
    let best = 0;
    for (let i = 0; i < minimapItems.length; i++) {
      if ((minimapItems[i]!.seq ?? 0) <= midSeq) best = i;
      else break;
    }
    return best;
  })();
  const handleMinimapJump = (item: TurnMinimapItem) => {
    if (virtual.slice.virtualized && item.seq !== undefined) {
      const idx = findFlatRowIndexBySeq(flatRows, item.seq);
      if (idx !== null) {
        virtual.scrollToIndex(idx);
        return;
      }
    }
    document.getElementById(item.anchorId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const pendingQuotaGateSeatIds = new Set<SeatId>();
  const pendingViews = attentionGates(snapshot.attention);
  for (const view of pendingViews) {
    if (view.taskId !== snapshot.task.id || view.status !== 'pending' || view.lane !== 'decision' || view.detail.type !== 'quota_blocked') continue;
    pendingQuotaGateSeatIds.add(view.detail.seatId);
  }
  const loadedSeqs = new Set(boardEvents.map((e) => e.seq));
  const sticky = stickyTalentGatesRef.current;
  if (sticky.taskId !== snapshot.task.id) {
    sticky.taskId = snapshot.task.id;
    sticky.events = new Map();
  }
  for (const view of pendingViews) {
    if (view.taskId === snapshot.task.id && view.status === 'pending' && view.lane === 'talent' && view.detail.type !== 'field_record' && !loadedSeqs.has(view.id)) {
      sticky.events.set(view.id, attentionGateEvent(view));
    }
  }
  const orphanPendingTalentGates = !focusSeatId && sourceFilter === 'all'
    ? [...sticky.events.values()].filter((ev) => !loadedSeqs.has(ev.seq)).sort((a, b) => a.seq - b.seq)
    : [];
  const leadFullAccess = snapshot.seats.some((seat) => seat.id === leadSeatId && seat.permission === 'full_access');
  const failedSeats = (focusedSeat ? [focusedSeat] : snapshot.seats.filter((s) => s.lifecycle !== 'dismissed')).filter(
    (s) => isRecoverableSeatFailure(s) && !pendingQuotaGateSeatIds.has(s.id) && !(leadFullAccess && s.role === 'member'),
  );

  const renderRow = (ev: BoardEvent, inFold = false) => {
    return (
      <TimelineEventRow
        key={ev.seq} ev={ev} ctx={rowCtx}
        isHighlighted={highlightedSeq === ev.seq || mergedGateOf(highlightedSeq) === ev.seq}
        trigger={inFold ? undefined : shownTriggers.get(ev.seq)}
        inFold={inFold}
      />
    );
  };

  const renderFlatRow = (row: FlatTimelineRow) => {
    if (row.kind === 'event') return renderRow(row.ev);
    if (row.kind === 'turn') {
      return (
        <TimelineTurnRow
          item={row.item} ctx={rowCtx}
          highlightedSeq={effectiveHighlightedSeq}
          renderRow={renderRow} seatHandle={seatById.get(row.item.seatId)?.handle}
          trigger={shownTriggers.get(row.item.parts.find((p) => p.kind === 'steps')?.ev.seq ?? -1)}
        />
      );
    }
    if (row.kind === 'collab-inline') {
      return (
        <CollabRunBar events={row.item.events} handleOf={handleOf} assignment={row.item.assignmentId ? assignmentById.get(row.item.assignmentId) : undefined} expanded={row.expanded} onToggle={() => toggleRun(row.item.key)}>
          {row.item.events.map((ev) => renderRow(ev))}
        </CollabRunBar>
      );
    }
    if (row.kind === 'collab-head') {
      return <CollabRunBar events={row.item.events} handleOf={handleOf} assignment={row.item.assignmentId ? assignmentById.get(row.item.assignmentId) : undefined} expanded={row.expanded} onToggle={() => toggleRun(row.item.key)} />;
    }
    return <div className="ml-[13px] border-l border-border pl-[17px] py-1.5">{renderRow(row.ev)}</div>;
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
      <div ref={scrollRef} data-testid="timeline-scroll-container" className="flex-1 overflow-y-auto px-6 py-4">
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
              <div className="inline-flex items-center gap-0.5 rounded-md border border-border bg-surface p-0.5">
                {(['main', 'all'] as const).map((mode) => (
                  <Button
                    key={mode}
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid={`timeline-mode-${mode}`}
                    aria-pressed={timelineActivityMode === mode}
                    onClick={() => setTimelineActivityMode(mode, snapshot.task.id)}
                    className={cn(
                      'h-5 rounded-sm px-2 text-2xs',
                      timelineActivityMode === mode
                        ? 'bg-background text-foreground shadow-xs hover:bg-background'
                        : 'text-muted-foreground hover:text-foreground hover:bg-transparent',
                    )}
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
              <p className="text-ui text-muted-foreground max-w-[420px] mx-auto leading-relaxed">可直接单聊处理编码任务；需要跨模型协同开发或交叉审查时，告诉主控即可按需发起招聘计划。</p>
            </div>
          )}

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
            taskId={snapshot.task.id} leadSeatId={leadSeatId} focusSeatId={focusSeatId}
            timelineActivityMode={timelineActivityMode} seatById={seatById} claimedTurnIds={claimedTurnIds}
            sourceFilter={sourceFilter} onInspectTool={setInspectedTool}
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

      {bottomBarShown && <TeamStatusBar taskId={snapshot.task.id} allSeats={snapshot.seats} focusSeatId={focusSeatId} leadSeatId={leadSeatId} onOpenSeat={setDrawerSeatId} />}
      <TurnMinimap
        items={minimapItems}
        scrollRef={scrollRef as unknown as RefObject<HTMLElement | null>}
        onJumpItem={handleMinimapJump}
        currentHint={minimapCurrentHint}
      />
      {!isAtBottom && (
        <Button type="button" variant="outline" size="icon" aria-label="回到底部" title="回到底部" onClick={() => void scrollToBottom()} className={cn('absolute right-3 z-20 rounded-full bg-background/95 shadow-md', bottomBarMode ? 'bottom-12' : 'bottom-3')}>
          <ArrowDown className="size-4" />
        </Button>
      )}
    </div>
  );
}
