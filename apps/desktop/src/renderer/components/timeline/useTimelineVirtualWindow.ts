import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { FOLLOW_REARM_PX, geometryOf, maxScrollTopOf } from './timelineFollow';
import {
  DEFAULT_OVERSCAN,
  DEFAULT_ROW_HEIGHT,
  DEFAULT_VIEWPORT_HEIGHT,
  VIRTUALIZE_THRESHOLD,
  buildHeightOffsets,
  findOffsetIndex,
  computePrependScrollDelta,
  computeScrollTopForIndex,
  computeVirtualWindow,
  type VirtualWindowSlice,
} from './virtualWindow';

interface AnchorRequest {
  key: string;
  nonce: number;
}

export interface UseTimelineVirtualWindowParams {
  taskKey: string | null;
  scrollRef: RefObject<HTMLElement | null>;
  keys: readonly string[];
  highlightedKey: string | number | null;
  highlightedIndex: number | null;
  anchorRequest?: AnchorRequest | null;
  pinnedIndices?: ReadonlySet<number>;
  following: boolean;
  followingRef: RefObject<boolean>;
  virtualTotalHeightRef?: RefObject<number>;
  runProgrammaticScroll: (fn: () => void) => void;
  detachFollow: () => void;
  threshold?: number;
  defaultHeight?: number;
  overscan?: number;
}

export interface TimelineVirtualWindowHandle {
  slice: VirtualWindowSlice;
  measureRowRef: (key: string) => (el: HTMLElement | null) => void;
  readingIndex: number;
  scrollToIndex: (index: number, align?: 'start' | 'center') => void;
}

function readViewportHeight(el: HTMLElement | null): number {
  if (!el) return DEFAULT_VIEWPORT_HEIGHT;
  return el.clientHeight > 0 ? el.clientHeight : DEFAULT_VIEWPORT_HEIGHT;
}

export function useTimelineVirtualWindow({
  taskKey,
  scrollRef,
  keys,
  highlightedKey,
  highlightedIndex,
  anchorRequest = null,
  pinnedIndices,
  following,
  followingRef,
  virtualTotalHeightRef,
  runProgrammaticScroll,
  detachFollow,
  threshold = VIRTUALIZE_THRESHOLD,
  defaultHeight = DEFAULT_ROW_HEIGHT,
  overscan = DEFAULT_OVERSCAN,
}: UseTimelineVirtualWindowParams): TimelineVirtualWindowHandle {
  const measuredRef = useRef<Map<string, number>>(new Map());
  const observersRef = useRef<Map<string, ResizeObserver>>(new Map());
  const [heightTick, setHeightTick] = useState(0);
  const pendingTickRef = useRef(false);

  const offsets = useMemo(
    () => buildHeightOffsets(keys, measuredRef.current, defaultHeight),
    // `heightTick` invalidates the prefix-sum array when ResizeObserver records real row heights.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [keys, defaultHeight, heightTick],
  );
  const totalHeight = offsets[keys.length] ?? 0;
  const isVirtual = keys.length > threshold;
  if (virtualTotalHeightRef) virtualTotalHeightRef.current = isVirtual ? totalHeight : 0;

  const [viewportHeight, setViewportHeight] = useState<number>(() => readViewportHeight(scrollRef.current));
  const [scrollTop, setScrollTop] = useState<number>(() =>
    isVirtual && following ? Math.max(0, totalHeight - DEFAULT_VIEWPORT_HEIGHT) : 0,
  );

  const scrollTopRef = useRef(scrollTop);
  scrollTopRef.current = scrollTop;
  const viewportHeightRef = useRef(viewportHeight);
  viewportHeightRef.current = viewportHeight;

  const prevTaskKeyRef = useRef<string | null>(taskKey);
  const prevVirtualRef = useRef<boolean>(isVirtual);
  const prevFirstKeyRef = useRef<string | null>(keys[0] ?? null);
  const prevCountRef = useRef<number>(keys.length);
  const prevTotalHeightRef = useRef<number>(totalHeight);
  const prevDomScrollHeightRef = useRef<number>(0);
  const lastScrolledHighlightRef = useRef<string | number | null>(null);
  const lastHandledAnchorNonceRef = useRef<number>(0);

  const computeBottomTop = useCallback(
    (el: HTMLElement | null, vh: number) => Math.max(0, totalHeight - vh, el ? maxScrollTopOf(geometryOf(el)) : 0),
    [totalHeight],
  );

  // Reset per-task height cache and bottom anchoring on task switch.
  useLayoutEffect(() => {
    if (prevTaskKeyRef.current === taskKey) return;
    prevTaskKeyRef.current = taskKey;
    measuredRef.current.clear();
    for (const ro of observersRef.current.values()) ro.disconnect();
    observersRef.current.clear();
    lastScrolledHighlightRef.current = null;
    lastHandledAnchorNonceRef.current = anchorRequest?.nonce ?? 0;
    prevVirtualRef.current = isVirtual;
    prevFirstKeyRef.current = keys[0] ?? null;
    prevCountRef.current = keys.length;
    const el = scrollRef.current;
    const vh = readViewportHeight(el);
    setViewportHeight(vh);
    const nextTop = isVirtual && followingRef.current ? computeBottomTop(el, vh) : (el?.scrollTop ?? 0);
    if (el && isVirtual && followingRef.current) {
      runProgrammaticScroll(() => {
        el.scrollTop = nextTop;
      });
    }
    scrollTopRef.current = nextTop;
    setScrollTop(nextTop);
    prevTotalHeightRef.current = totalHeight;
    prevDomScrollHeightRef.current = el?.scrollHeight ?? 0;
  }, [taskKey, keys, totalHeight, isVirtual, scrollRef, anchorRequest, followingRef, computeBottomTop, runProgrammaticScroll]);

  // Listen to scroll and resize on the container to keep virtual window slice metrics synchronized.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const syncMetrics = () => {
      const vh = readViewportHeight(el);
      const top = el.scrollTop;
      scrollTopRef.current = top;
      setViewportHeight((prev) => (prev === vh ? prev : vh));
      setScrollTop((prev) => (Math.abs(prev - top) < 1 ? prev : top));
    };

    const vh = readViewportHeight(el);
    if (vh !== viewportHeightRef.current) setViewportHeight(vh);

    el.addEventListener('scroll', syncMetrics, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(syncMetrics);
      ro.observe(el);
    }
    return () => {
      el.removeEventListener('scroll', syncMetrics);
      ro?.disconnect();
    };
  }, [scrollRef, taskKey]);

  // When follow mode is re-armed while already virtualized (e.g. send message or click "scroll to bottom"),
  // sync the virtual window scrollTop immediately to the bottom.
  const prevFollowingRef = useRef(following);
  useLayoutEffect(() => {
    const wasFollowing = prevFollowingRef.current;
    prevFollowingRef.current = following;
    if (!isVirtual || !following || wasFollowing) return;
    const el = scrollRef.current;
    const vh = readViewportHeight(el);
    const targetTop = computeBottomTop(el, vh);
    if (el && Math.abs(el.scrollTop - targetTop) > 1) {
      runProgrammaticScroll(() => {
        el.scrollTop = targetTop;
      });
    }
    if (Math.abs(scrollTopRef.current - targetTop) > 1) {
      scrollTopRef.current = targetTop;
      setScrollTop(targetTop);
    }
  }, [isVirtual, following, scrollRef, computeBottomTop, runProgrammaticScroll]);

  // Handle threshold crossing, prepend anchor preservation, and bottom-follow on append.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const prevFirst = prevFirstKeyRef.current;
    const prevCount = prevCountRef.current;
    const prevTotal = prevTotalHeightRef.current;
    const prevDomHeight = prevDomScrollHeightRef.current;
    const wasVirtual = prevVirtualRef.current;
    prevFirstKeyRef.current = keys[0] ?? null;
    prevCountRef.current = keys.length;
    prevTotalHeightRef.current = totalHeight;
    prevDomScrollHeightRef.current = el?.scrollHeight ?? 0;
    prevVirtualRef.current = isVirtual;

    if (!isVirtual) {
      // Consume any manual anchor emitted during a non-virtual commit so it cannot fire later
      // when an unrelated append crosses the virtualization threshold.
      if (anchorRequest) lastHandledAnchorNonceRef.current = anchorRequest.nonce;
      // Preserve reading position when prepending older history in non-virtualized mode.
      if (el && !followingRef.current && prevFirst && keys.length > prevCount && keys[0] !== prevFirst) {
        const delta = el.scrollHeight - prevDomHeight;
        if (delta > 0) {
          runProgrammaticScroll(() => {
            el.scrollTop += delta;
          });
        }
      }
      return;
    }

    const vh = readViewportHeight(el);
    const maxTop = Math.max(0, totalHeight - vh);

    // Explicit manual anchor (e.g. expanding a collapsed collab run): keep the clicked row header
    // in view at the top of the viewport instead of jumping to the bottom of the expanded list.
    if (anchorRequest && anchorRequest.nonce !== lastHandledAnchorNonceRef.current) {
      const anchorIdx = keys.indexOf(anchorRequest.key);
      if (anchorIdx >= 0) {
        lastHandledAnchorNonceRef.current = anchorRequest.nonce;
        const targetTop = Math.max(0, Math.min(maxTop, offsets[anchorIdx]!));
        detachFollow();
        if (el) {
          runProgrammaticScroll(() => {
            el.scrollTop = targetTop;
          });
        }
        scrollTopRef.current = targetTop;
        setScrollTop(targetTop);
        return;
      }
    }

    // First transition into virtualized mode (e.g. 300 -> 301 rows):
    // preserve the user's current scroll position if they were reading history rather than following.
    if (!wasVirtual) {
      const domTop = el ? el.scrollTop : scrollTopRef.current;
      const readingHistory = !followingRef.current || ((!el || el.scrollHeight === 0) && domTop > 0 && domTop < maxTop - FOLLOW_REARM_PX);
      if (readingHistory) {
        if (followingRef.current) detachFollow();
        if (el && el.scrollTop !== domTop) {
          runProgrammaticScroll(() => {
            el.scrollTop = domTop;
          });
        }
        scrollTopRef.current = domTop;
        setScrollTop(domTop);
        return;
      }
      const bottomTop = computeBottomTop(el, vh);
      if (el) {
        runProgrammaticScroll(() => {
          el.scrollTop = bottomTop;
        });
      }
      scrollTopRef.current = bottomTop;
      setScrollTop(bottomTop);
      return;
    }

    if (prevFirst && keys.length > prevCount && keys[0] !== prevFirst) {
      const delta = computePrependScrollDelta(prevFirst, keys, measuredRef.current, defaultHeight);
      if (delta > 0) {
        const baseTop = el ? el.scrollTop : scrollTopRef.current;
        const nextTop = baseTop + delta;
        if (el) {
          runProgrammaticScroll(() => {
            el.scrollTop = nextTop;
          });
        }
        scrollTopRef.current = nextTop;
        setScrollTop(nextTop);
        return;
      }
    }

    if (followingRef.current && totalHeight !== prevTotal) {
      const bottomTop = computeBottomTop(el, vh);
      if (el) {
        runProgrammaticScroll(() => {
          el.scrollTop = bottomTop;
        });
      }
      scrollTopRef.current = bottomTop;
      setScrollTop(bottomTop);
    }
  }, [
    keys,
    offsets,
    totalHeight,
    isVirtual,
    defaultHeight,
    scrollRef,
    anchorRequest,
    followingRef,
    detachFollow,
    runProgrammaticScroll,
    computeBottomTop,
  ]);

  const scrollToIndex = useCallback(
    (index: number, align: 'start' | 'center' = 'center') => {
      const el = scrollRef.current;
      const vh = readViewportHeight(el);
      const targetTop =
        align === 'start' ? Math.min(offsets[index] ?? 0, Math.max(0, totalHeight - vh)) : computeScrollTopForIndex(offsets, index, vh);
      detachFollow();
      if (el) {
        runProgrammaticScroll(() => {
          el.scrollTop = targetTop;
        });
      }
      scrollTopRef.current = targetTop;
      setScrollTop(targetTop);
    },
    [offsets, totalHeight, scrollRef, detachFollow, runProgrammaticScroll],
  );

  // When a new highlighted seq is requested in virtualized mode, jump the virtual window directly to it.
  // Track the stable `highlightedKey` (seq) rather than `highlightedIndex` so prepending older history
  // (which shifts indices) never hijacks the user's current scroll position.
  useLayoutEffect(() => {
    if (!isVirtual || highlightedKey === null || highlightedIndex === null) {
      if (highlightedKey === null) lastScrolledHighlightRef.current = null;
      return;
    }
    if (lastScrolledHighlightRef.current === highlightedKey) return;
    lastScrolledHighlightRef.current = highlightedKey;
    scrollToIndex(highlightedIndex);
  }, [isVirtual, highlightedKey, highlightedIndex, scrollToIndex]);

  const scheduleHeightTick = useCallback(() => {
    if (pendingTickRef.current) return;
    pendingTickRef.current = true;
    queueMicrotask(() => {
      pendingTickRef.current = false;
      setHeightTick((t) => t + 1);
    });
  }, []);

  const measureRowRef = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      const existing = observersRef.current.get(key);
      if (existing) {
        existing.disconnect();
        observersRef.current.delete(key);
      }
      if (!el || !isVirtual) return;

      const record = (height: number) => {
        if (height <= 0) return;
        const prev = measuredRef.current.get(key);
        if (prev !== undefined && Math.abs(prev - height) < 1) return;
        measuredRef.current.set(key, height);
        scheduleHeightTick();
      };

      record(el.offsetHeight);
      if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver((entries) => {
          const h = entries[0]?.contentRect.height ?? el.offsetHeight;
          record(h);
        });
        ro.observe(el);
        observersRef.current.set(key, ro);
      }
    },
    [isVirtual, scheduleHeightTick],
  );

  useEffect(
    () => () => {
      for (const ro of observersRef.current.values()) ro.disconnect();
      observersRef.current.clear();
    },
    [],
  );

  const pendingAnchorTop = (() => {
    if (!isVirtual || !anchorRequest || anchorRequest.nonce === lastHandledAnchorNonceRef.current) return null;
    const idx = keys.indexOf(anchorRequest.key);
    return idx >= 0 ? Math.max(0, Math.min(Math.max(0, totalHeight - viewportHeight), offsets[idx]!)) : null;
  })();

  const effectiveScrollTop =
    pendingAnchorTop !== null
      ? pendingAnchorTop
      : isVirtual && following && highlightedIndex === null
        ? Math.max(0, totalHeight - viewportHeight)
        : scrollTop;

  const slice = useMemo(
    () =>
      computeVirtualWindow({
        count: keys.length,
        offsets,
        scrollTop: effectiveScrollTop,
        viewportHeight,
        overscan,
        threshold,
        pinnedIndex: highlightedIndex,
        pinnedIndices,
      }),
    [keys.length, offsets, effectiveScrollTop, viewportHeight, overscan, threshold, highlightedIndex, pinnedIndices],
  );

  return {
    slice,
    measureRowRef,
    scrollToIndex,
    readingIndex: scrollTop + viewportHeight >= totalHeight - 1 ? keys.length - 1 : findOffsetIndex(offsets, scrollTop),
  };
}
