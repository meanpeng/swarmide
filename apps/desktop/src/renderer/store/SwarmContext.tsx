import React, { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type { KernelClient, SeatId } from '@swarmide/shared';
import { TooltipProvider } from '@/components/ui';
import { SwarmStore, type StreamBatchMode } from './SwarmStore';
import type { LiveSeatStream } from './streamState';
import type { ExperienceSlice, SwarmActions, SwarmContextValue, SwarmState } from './swarmTypes';

export {
  NOTICE_AUTO_DISMISS_MS, applyApprovalToPending, applyCapturedDiffEvent, applySeatUpdateToCandidates, countDiffStats,
  deriveCandidatesFromSeats, filterVisibleNotices, foldBufferedSnapshotEvents, getActiveSeat, getSeatSession,
  loadDraftConfig, loadTimelineActivityModes, mergeBoardEvents, saveDraftConfig, saveTimelineActivityModes,
  seedModelListsFromTalent, upsertSeat, upsertSession, upsertWorktree,
  type BufferedEvent, type CapturedDiffFile, type CenterTab, type DraftTaskConfig, type NoticeBanner,
  type PrimaryNav, type TimelineActivityMode,
} from './taskState';
export {
  applyNormEvent, applyNormEventToTaskStreams, applySegmentFlushToStreams, applySegmentFlushToTaskStreams,
  buildStreamFromActiveTurn, replayTaskStreamsFromSnapshot, stripFlushedSegmentFromStream, type LiveSeatStream,
} from './streamState';
export type { DeliveryFocus, ExperienceSlice, SwarmActions, SwarmContextValue, SwarmState } from './swarmTypes';
export { SwarmStore, type StreamBatchMode } from './SwarmStore';
export {
  EMPTY_EXPERIENCE_STATE, isSameWorkspacePath, matchesActiveWorkspace, normalizeWorkspacePath,
  type ExperienceCleanupInput, type ExperienceCreateInput, type ExperienceExportInput,
  type ExperienceListQueryParams, type WorkspaceExperienceState,
} from './experienceHelper';

const SwarmStoreContext = createContext<SwarmStore | null>(null);

export function SwarmProvider({
  children, injectedClient, batchMode,
}: {
  children: React.ReactNode;
  injectedClient?: KernelClient;
  batchMode?: StreamBatchMode;
}) {
  const storeRef = useRef<{ store: SwarmStore; client?: KernelClient; batchMode?: StreamBatchMode } | null>(null);
  if (!storeRef.current || storeRef.current.client !== injectedClient || storeRef.current.batchMode !== batchMode) {
    storeRef.current = { store: new SwarmStore({ injectedClient, batchMode }), client: injectedClient, batchMode };
  }
  const store = storeRef.current.store;

  useEffect(() => {
    store.start();
    return () => { store.dispose(); };
  }, [store]);

  return (
    <TooltipProvider delayDuration={250}>
      <SwarmStoreContext.Provider value={store}>{children}</SwarmStoreContext.Provider>
    </TooltipProvider>
  );
}

const noopSubscribe = () => () => {};

function useSwarmStore(): SwarmStore {
  const store = useContext(SwarmStoreContext);
  if (!store) throw new Error('useSwarm must be used inside SwarmProvider');
  return store;
}

export function useOptionalSwarmStore(): SwarmStore | null {
  return useContext(SwarmStoreContext);
}

export function useOptionalSwarmSelector<T>(
  selector: (state: SwarmState) => T,
  fallback: T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  const store = useContext(SwarmStoreContext);
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  const fallbackRef = useRef(fallback);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;
  fallbackRef.current = fallback;
  const cacheRef = useRef<{ state: SwarmState; selector: (s: SwarmState) => T; value: T } | null>(null);

  const subscribe = store ? store.subscribe : noopSubscribe;
  const getSnapshot = useCallback((): T => {
    if (!store) return fallbackRef.current;
    const state = store.getState();
    const sel = selectorRef.current;
    const cached = cacheRef.current;
    if (cached && cached.state === state && cached.selector === sel) return cached.value;
    const next = sel(state);
    if (cached && isEqualRef.current(cached.value, next)) {
      cacheRef.current = { state, selector: sel, value: cached.value };
      return cached.value;
    }
    cacheRef.current = { state, selector: sel, value: next };
    return next;
  }, [store]);

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useSwarmSelector<T>(selector: (state: SwarmState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
  const store = useSwarmStore();
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;
  const cacheRef = useRef<{ state: SwarmState; selector: (s: SwarmState) => T; value: T } | null>(null);

  const getSnapshot = useCallback((): T => {
    const state = store.getState();
    const sel = selectorRef.current;
    const cached = cacheRef.current;
    if (cached && cached.state === state && cached.selector === sel) return cached.value;
    const next = sel(state);
    if (cached && isEqualRef.current(cached.value, next)) {
      cacheRef.current = { state, selector: sel, value: cached.value };
      return cached.value;
    }
    cacheRef.current = { state, selector: sel, value: next };
    return next;
  }, [store]);

  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}

export const useSwarmActions = (): SwarmActions => useSwarmStore().actions;
/** 返回非订阅的最新状态读取函数，供事件处理器使用，不触发重渲染。 */
export const useSwarmStoreState = (): (() => SwarmState) => useSwarmStore().getState;
export const useSeatLiveStream = (seatId: SeatId | string | null | undefined): LiveSeatStream | undefined =>
  useSwarmSelector((s) => (seatId ? s.liveStreams[seatId] : undefined));
export const useActiveLiveStreams = (): Record<string, LiveSeatStream> => useSwarmSelector((s) => s.liveStreams);

const isExperienceSliceEqual = (a: ExperienceSlice, b: ExperienceSlice): boolean =>
  a.activeProjectDir === b.activeProjectDir && a.experienceEntries === b.experienceEntries &&
  a.experienceMirrorDir === b.experienceMirrorDir && a.experienceSeatHandles === b.experienceSeatHandles &&
  a.experienceOverThreshold === b.experienceOverThreshold && a.experienceLoading === b.experienceLoading &&
  a.experienceError === b.experienceError;

export const useExperienceSlice = (): ExperienceSlice =>
  useSwarmSelector(
    (s) => ({
      activeProjectDir: s.activeProjectDir, experienceEntries: s.experienceEntries, experienceMirrorDir: s.experienceMirrorDir,
      experienceSeatHandles: s.experienceSeatHandles, experienceOverThreshold: s.experienceOverThreshold,
      experienceLoading: s.experienceLoading, experienceError: s.experienceError,
    }),
    isExperienceSliceEqual,
  );

export function useSwarm(): SwarmContextValue {
  const store = useSwarmStore();
  return useSyncExternalStore(store.subscribe, store.getContextValue, store.getContextValue);
}
