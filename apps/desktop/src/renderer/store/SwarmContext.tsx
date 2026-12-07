import React, { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from 'react';
import type { KernelClient, SeatId, SeatPlanView } from '@swarmide/shared';
import { SwarmStore, type StreamBatchMode } from './SwarmStore';
import type { LiveSeatStream } from './streamState';
import type { SwarmControllers } from './controllers';
import type { ExperienceSlice, SwarmActions, SwarmContextValue, SwarmState } from './swarmTypes';

export * from './taskState';
export * from './streamState';
export type * from './swarmTypes';
export { SwarmStore, type StreamBatchMode } from './SwarmStore';
export * from './experienceHelper';
export type { EventSubscriber, RpcMethod, SwarmControllers } from './controllers';

const SwarmStoreContext = createContext<SwarmStore | null>(null);
const noopSubscribe = () => () => {};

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
  const { store } = storeRef.current;

  useEffect(() => {
    store.start();
    return () => { store.dispose(); };
  }, [store]);

  return <SwarmStoreContext.Provider value={store}>{children}</SwarmStoreContext.Provider>;
}

function useSwarmStore(): SwarmStore {
  const store = useContext(SwarmStoreContext);
  if (!store) throw new Error('useSwarm must be used inside SwarmProvider');
  return store;
}

export const useOptionalSwarmStore = (): SwarmStore | null => useContext(SwarmStoreContext);

function useStoreSelector<T>(
  store: SwarmStore | null,
  selector: (state: SwarmState) => T,
  isEqual: (a: T, b: T) => boolean,
  fallback?: T,
): T {
  const selectorRef = useRef(selector);
  const isEqualRef = useRef(isEqual);
  const fallbackRef = useRef(fallback);
  selectorRef.current = selector;
  isEqualRef.current = isEqual;
  fallbackRef.current = fallback;
  const cacheRef = useRef<{ state: SwarmState; selector: (s: SwarmState) => T; value: T } | null>(null);

  const getSnapshot = useCallback((): T => {
    if (!store) return fallbackRef.current as T;
    const state = store.getState();
    const sel = selectorRef.current;
    const cached = cacheRef.current;
    if (cached && cached.state === state && cached.selector === sel) return cached.value;
    const next = sel(state);
    const value = cached && isEqualRef.current(cached.value, next) ? cached.value : next;
    cacheRef.current = { state, selector: sel, value };
    return value;
  }, [store]);

  return useSyncExternalStore(store ? store.subscribe : noopSubscribe, getSnapshot, getSnapshot);
}

export function useOptionalSwarmSelector<T>(
  selector: (state: SwarmState) => T,
  fallback: T,
  isEqual: (a: T, b: T) => boolean = Object.is,
): T {
  return useStoreSelector(useContext(SwarmStoreContext), selector, isEqual, fallback);
}

export function useSwarmSelector<T>(selector: (state: SwarmState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
  return useStoreSelector(useSwarmStore(), selector, isEqual);
}

export const useSwarmActions = (): SwarmActions => useSwarmStore().actions;
/** Stable typed kernel command wrappers grouped by feature (settings / workspace / git / terminal / history). */
export const useSwarmControllers = (): SwarmControllers => useSwarmStore().controllers;
export const useSwarmStoreState = (): (() => SwarmState) => useSwarmStore().getState;
export const useSeatLiveStream = (seatId: SeatId | string | null | undefined): LiveSeatStream | undefined =>
  useSwarmSelector((s) => (seatId ? s.liveStreams[seatId] : undefined));
export const useSeatPlans = (): Record<string, SeatPlanView> => useSwarmSelector((s) => s.seatPlans);
export const useSeatPlan = (seatId: SeatId | string | null | undefined): SeatPlanView | null =>
  useSwarmSelector((s) => (seatId ? s.seatPlans[seatId] ?? null : null));
export const useActiveLiveStreams = (): Record<string, LiveSeatStream> => useSwarmSelector((s) => s.liveStreams);

const EXP_KEYS: readonly (keyof ExperienceSlice)[] = [
  'activeProjectDir', 'experienceEntries', 'experienceMirrorDir',
  'experienceSeatHandles', 'experienceOverThreshold', 'experienceLoading', 'experienceError',
];
const isExperienceSliceEqual = (a: ExperienceSlice, b: ExperienceSlice): boolean => EXP_KEYS.every((k) => a[k] === b[k]);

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
