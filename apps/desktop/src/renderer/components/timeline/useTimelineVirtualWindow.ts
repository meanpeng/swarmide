import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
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
  isAtBottom?: boolean;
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
  isAtBottom = true,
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

  const [viewportHeight, setViewportHeight] = useState<number>(() => readViewportHeight(scrollRef.current));
  const [scrollTop, setScrollTop] = useState<number>(() => (isVirtual ? Math.max(0, totalHeight - DEFAULT_VIEWPORT_HEIGHT) : 0));

  const scrollTopRef = useRef(scrollTop);
  scrollTopRef.current = scrollTop;
  const viewportHeightRef = useRef(viewportHeight);
  viewportHeightRef.current = viewportHeight;
  const isVirtualRef = useRef(isVirtual);
  isVirtualRef.current = isVirtual;
  const totalHeightRef = useRef(totalHeight);
  totalHeightRef.current = totalHeight;
  const isAtBottomRef = useRef(isAtBottom);
  isAtBottomRef.current = isAtBottom;

  const pinnedToBottomRef = useRef(true);
  const hasUserScrollRef = useRef(false);
  const prevTaskKeyRef = useRef<string | null>(taskKey);
  const prevVirtualRef = useRef<boolean>(isVirtual);
  const prevFirstKeyRef = useRef<string | null>(keys[0] ?? null);
  const prevCountRef = useRef<number>(keys.length);
  const prevTotalHeightRef = useRef<number>(totalHeight);
  const lastScrolledHighlightRef = useRef<string | number | null>(null);
  const lastHandledAnchorNonceRef = useRef<number>(0);

  // Keep bottom-follow in sync with useStickToBottom while below threshold.
  useEffect(() => {
    if (!isVirtual && !isAtBottom) pinnedToBottomRef.current = false;
  }, [isVirtual, isAtBottom]);

  // Reset per-task height cache and bottom anchoring on task switch.
  useLayoutEffect(() => {
    if (prevTaskKeyRef.current === taskKey) return;
    prevTaskKeyRef.current = taskKey;
    measuredRef.current.clear();
    for (const ro of observersRef.current.values()) ro.disconnect();
    observersRef.current.clear();
    pinnedToBottomRef.current = true;
    hasUserScrollRef.current = false;
    lastScrolledHighlightRef.current = null;
    lastHandledAnchorNonceRef.current = anchorRequest?.nonce ?? 0;
    prevVirtualRef.current = isVirtual;
    prevFirstKeyRef.current = keys[0] ?? null;
    prevCountRef.current = keys.length;
    const vh = readViewportHeight(scrollRef.current);
    setViewportHeight(vh);
    const nextTop = isVirtual ? Math.max(0, totalHeight - vh) : 0;
    if (scrollRef.current && isVirtual) scrollRef.current.scrollTop = nextTop;
    scrollTopRef.current = nextTop;
    setScrollTop(nextTop);
    prevTotalHeightRef.current = totalHeight;
  }, [taskKey, keys, totalHeight, isVirtual, scrollRef]);

  // Always listen to scroll and resize on the container (even below threshold) so crossing
  // the virtualization threshold preserves the user's reading position instead of snapping to bottom.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const syncMetrics = () => {
      const vh = readViewportHeight(el);
      const top = el.scrollTop;
      hasUserScrollRef.current = true;
      if (isVirtualRef.current) {
        const maxTop = Math.max(0, totalHeightRef.current - vh);
        pinnedToBottomRef.current = top >= maxTop - 80;
      } else if (el.scrollHeight > vh) {
        const maxTop = Math.max(0, el.scrollHeight - vh);
        pinnedToBottomRef.current = top >= maxTop - 80;
      } else {
        pinnedToBottomRef.current = isAtBottomRef.current && top === 0;
      }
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

  // Handle threshold crossing, prepend anchor preservation, and bottom-follow on append.
  useLayoutEffect(() => {
    const prevFirst = prevFirstKeyRef.current;
    const prevCount = prevCountRef.current;
    const prevTotal = prevTotalHeightRef.current;
    const wasVirtual = prevVirtualRef.current;
    prevFirstKeyRef.current = keys[0] ?? null;
    prevCountRef.current = keys.length;
    prevTotalHeightRef.current = totalHeight;
    prevVirtualRef.current = isVirtual;

    if (!isVirtual) {
      // Consume any manual anchor emitted during a non-virtual commit so it cannot fire later
      // when an unrelated append crosses the virtualization threshold.
      if (anchorRequest) lastHandledAnchorNonceRef.current = anchorRequest.nonce;
      return;
    }
    const el = scrollRef.current;
    const vh = readViewportHeight(el);
    const maxTop = Math.max(0, totalHeight - vh);

    // Explicit manual anchor (e.g. expanding a collapsed collab run): keep the clicked row header
    // in view at the top of the viewport instead of jumping to the bottom of the expanded list.
    if (anchorRequest && anchorRequest.nonce !== lastHandledAnchorNonceRef.current) {
      const anchorIdx = keys.indexOf(anchorRequest.key);
      if (anchorIdx >= 0) {
        lastHandledAnchorNonceRef.current = anchorRequest.nonce;
        const targetTop = Math.max(0, Math.min(maxTop, offsets[anchorIdx]!));
        hasUserScrollRef.current = true;
        pinnedToBottomRef.current = false;
        if (el) el.scrollTop = targetTop;
        scrollTopRef.current = targetTop;
        setScrollTop(targetTop);
        return;
      }
    }

    // First transition into virtualized mode (e.g. 300 -> 301 rows):
    // preserve the user's current scroll position if they were reading history rather than at bottom.
    if (!wasVirtual) {
      const domTop = el ? el.scrollTop : scrollTopRef.current;
      const readingHistory = !pinnedToBottomRef.current || (domTop > 0 && domTop < maxTop - 80);
      if (readingHistory) {
        pinnedToBottomRef.current = false;
        if (el && el.scrollTop !== domTop) el.scrollTop = domTop;
        scrollTopRef.current = domTop;
        setScrollTop(domTop);
        return;
      }
      if (el) el.scrollTop = maxTop;
      scrollTopRef.current = maxTop;
      setScrollTop(maxTop);
      return;
    }

    if (prevFirst && keys.length > prevCount && keys[0] !== prevFirst) {
      const delta = computePrependScrollDelta(prevFirst, keys, measuredRef.current, defaultHeight);
      if (delta > 0) {
        const baseTop = el ? el.scrollTop : scrollTopRef.current;
        const nextTop = baseTop + delta;
        if (el) el.scrollTop = nextTop;
        scrollTopRef.current = nextTop;
        setScrollTop(nextTop);
        return;
      }
    }

    if (pinnedToBottomRef.current && totalHeight !== prevTotal) {
      if (el) el.scrollTop = maxTop;
      scrollTopRef.current = maxTop;
      setScrollTop(maxTop);
    }
  }, [keys, offsets, totalHeight, isVirtual, defaultHeight, scrollRef, anchorRequest]);

  const scrollToIndex = useCallback(
    (index: number, align: 'start' | 'center' = 'center') => {
      const el = scrollRef.current;
      const vh = readViewportHeight(el);
      const targetTop =
        align === 'start' ? Math.min(offsets[index] ?? 0, Math.max(0, totalHeight - vh)) : computeScrollTopForIndex(offsets, index, vh);
      hasUserScrollRef.current = true;
      pinnedToBottomRef.current = targetTop >= Math.max(0, totalHeight - vh) - 80;
      if (el) el.scrollTop = targetTop;
      scrollTopRef.current = targetTop;
      setScrollTop(targetTop);
    },
    [offsets, totalHeight, scrollRef],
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
      : isVirtual && pinnedToBottomRef.current && !hasUserScrollRef.current && highlightedIndex === null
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
