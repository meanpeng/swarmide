import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { subscribeTimelineScrollToBottom } from '../../lib/timelineScrollBus';
import { clearReadingPosition } from '../../lib/useReadingPosition';
import {
  geometryOf,
  isScrollbarHit,
  maxScrollTopOf,
  nextFollowingOnScroll,
  prefersReducedMotion,
  shouldDetachOnKeyDown,
  shouldDetachOnWheel,
  shouldShowScrollToBottom,
  type ScrollGeometry,
} from './timelineFollow';

export interface UseTimelineFollowParams {
  taskId: string | null;
  /** False when opening a task that has a saved historical reading position or an explicit jump target. */
  initialFollowing: boolean;
  /** Optional lower bound on content height (e.g. virtualized totalHeight when DOM scrollHeight is 0 in jsdom). */
  virtualTotalHeightRef?: RefObject<number>;
}

export interface TimelineFollowHandle {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  attachScrollRef: (node: HTMLDivElement | null) => void;
  attachContentRef: (node: HTMLDivElement | null) => void;
  following: boolean;
  followingRef: RefObject<boolean>;
  showScrollToBottom: boolean;
  scrollToBottom: (opts?: { smooth?: boolean }) => void;
  detachFollow: () => void;
  runProgrammaticScroll: (fn: () => void) => void;
  pinToBottomIfFollowing: () => void;
}

export function useTimelineFollow({ taskId, initialFollowing, virtualTotalHeightRef }: UseTimelineFollowParams): TimelineFollowHandle {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [contentEl, setContentEl] = useState<HTMLDivElement | null>(null);

  const readGeometry = useCallback(
    (el: HTMLElement): ScrollGeometry => {
      const g = geometryOf(el);
      const minHeight = virtualTotalHeightRef?.current ?? 0;
      return minHeight > g.scrollHeight ? { ...g, scrollHeight: minHeight } : g;
    },
    [virtualTotalHeightRef],
  );

  const attachScrollRef = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollEl(node);
  }, []);

  const attachContentRef = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    setContentEl(node);
  }, []);

  const followingRef = useRef(initialFollowing);
  const [following, setFollowing] = useState(initialFollowing);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);

  const previousGeometryRef = useRef<ScrollGeometry | null>(null);
  const programmaticDepthRef = useRef(0);
  const expectedScrollTopRef = useRef<number | null>(null);
  const scrollbarPressRef = useRef(false);
  const mouseHeldRef = useRef(false);
  const touchActiveRef = useRef(false);
  const prevTaskIdRef = useRef<string | null>(taskId);

  const updateFollowing = useCallback((next: boolean) => {
    followingRef.current = next;
    setFollowing((prev) => (prev === next ? prev : next));
  }, []);

  const runProgrammaticScroll = useCallback(
    (fn: () => void) => {
      programmaticDepthRef.current += 1;
      try {
        fn();
        const el = scrollRef.current;
        if (el) {
          const geom = readGeometry(el);
          expectedScrollTopRef.current = geom.scrollTop;
          previousGeometryRef.current = geom;
          setShowScrollToBottom(shouldShowScrollToBottom(followingRef.current, geom));
        }
      } finally {
        programmaticDepthRef.current -= 1;
      }
    },
    [readGeometry],
  );

  const pinToBottomIfFollowing = useCallback(() => {
    if (!followingRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const geom = readGeometry(el);
    const maxTop = maxScrollTopOf(geom);
    if (Math.abs(el.scrollTop - maxTop) > 0.5) {
      runProgrammaticScroll(() => {
        el.scrollTop = maxTop;
      });
    } else {
      previousGeometryRef.current = geom;
      setShowScrollToBottom(false);
    }
  }, [readGeometry, runProgrammaticScroll]);

  const detachFollow = useCallback(() => {
    expectedScrollTopRef.current = null;
    if (followingRef.current) {
      updateFollowing(false);
    }
    const el = scrollRef.current;
    if (el) {
      const geom = readGeometry(el);
      previousGeometryRef.current = geom;
      setShowScrollToBottom(shouldShowScrollToBottom(false, geom));
    }
  }, [readGeometry, updateFollowing]);

  const scrollToBottom = useCallback(
    (opts?: { smooth?: boolean }) => {
      if (taskId) clearReadingPosition(taskId);
      updateFollowing(true);
      setShowScrollToBottom(false);
      const el = scrollRef.current;
      if (!el) return;
      const geom = readGeometry(el);
      const maxTop = maxScrollTopOf(geom);
      const useSmooth = Boolean(opts?.smooth && !prefersReducedMotion() && typeof el.scrollTo === 'function');
      if (useSmooth && Math.abs(el.scrollTop - maxTop) > 1) {
        expectedScrollTopRef.current = null;
        previousGeometryRef.current = geom;
        el.scrollTo({ top: maxTop, behavior: 'smooth' });
        return;
      }
      runProgrammaticScroll(() => {
        el.scrollTop = maxTop;
      });
    },
    [taskId, updateFollowing, readGeometry, runProgrammaticScroll],
  );

  // Reset follow state on task switch and immediately pin to bottom if starting in follow mode.
  useLayoutEffect(() => {
    if (prevTaskIdRef.current !== taskId) {
      prevTaskIdRef.current = taskId;
      previousGeometryRef.current = null;
      expectedScrollTopRef.current = null;
      scrollbarPressRef.current = false;
      mouseHeldRef.current = false;
      touchActiveRef.current = false;
      updateFollowing(initialFollowing);
      setShowScrollToBottom(false);
    }
    if (scrollEl && followingRef.current) {
      const maxTop = maxScrollTopOf(readGeometry(scrollEl));
      runProgrammaticScroll(() => {
        scrollEl.scrollTop = maxTop;
      });
    } else if (scrollEl) {
      const geom = readGeometry(scrollEl);
      previousGeometryRef.current = geom;
      setShowScrollToBottom(shouldShowScrollToBottom(false, geom));
    }
  }, [taskId, initialFollowing, scrollEl, updateFollowing, readGeometry, runProgrammaticScroll]);

  // Listen for task-scoped scroll-to-bottom requests (composer send, ask_user submit).
  useEffect(() => {
    if (!taskId) return;
    return subscribeTimelineScrollToBottom(taskId, () => {
      scrollToBottom({ smooth: false });
    });
  }, [taskId, scrollToBottom]);

  // Attach user gesture listeners and ResizeObserver to scroll container & content container.
  useEffect(() => {
    if (!scrollEl) return;
    const doc = scrollEl.ownerDocument;
    const view = doc.defaultView ?? window;

    const isUserScrollGestureActive = () => {
      if (scrollbarPressRef.current || touchActiveRef.current) return true;
      if (mouseHeldRef.current) {
        const sel = doc.getSelection();
        if (sel && !sel.isCollapsed && scrollEl.contains(sel.anchorNode)) return true;
      }
      return false;
    };

    const handleWheel = (e: WheelEvent) => {
      expectedScrollTopRef.current = null;
      if (!followingRef.current) return;
      const geom = readGeometry(scrollEl);
      if (shouldDetachOnWheel(e, scrollEl, geom)) {
        detachFollow();
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (!followingRef.current) return;
      const geom = readGeometry(scrollEl);
      if (shouldDetachOnKeyDown(e, scrollEl, geom)) {
        expectedScrollTopRef.current = null;
        detachFollow();
      }
    };

    const handlePointerDown = (e: PointerEvent) => {
      expectedScrollTopRef.current = null;
      if (isScrollbarHit(e, scrollEl)) scrollbarPressRef.current = true;
      if (e.button === 0 && e.pointerType === 'mouse') mouseHeldRef.current = true;
    };

    const handlePointerEnd = () => {
      scrollbarPressRef.current = false;
      mouseHeldRef.current = false;
    };

    const handleTouchStart = () => {
      expectedScrollTopRef.current = null;
      touchActiveRef.current = true;
    };

    const handleTouchEnd = () => {
      touchActiveRef.current = false;
    };

    const handleScroll = () => {
      const geom = readGeometry(scrollEl);
      const prev = previousGeometryRef.current;
      const matchesExpected = expectedScrollTopRef.current !== null && Math.abs(geom.scrollTop - expectedScrollTopRef.current) <= 1;
      const programmatic = programmaticDepthRef.current > 0 || matchesExpected;

      if (programmatic) {
        if (matchesExpected) expectedScrollTopRef.current = null;
        previousGeometryRef.current = geom;
        setShowScrollToBottom(shouldShowScrollToBottom(followingRef.current, geom));
        return;
      }

      expectedScrollTopRef.current = null;
      const next = nextFollowingOnScroll({
        following: followingRef.current,
        programmatic: false,
        geometry: geom,
        previous: prev,
        userScrollGestureActive: isUserScrollGestureActive(),
      });
      previousGeometryRef.current = geom;
      if (next !== followingRef.current) {
        updateFollowing(next);
      }
      setShowScrollToBottom(shouldShowScrollToBottom(next, geom));
    };

    const handleResize = () => {
      if (followingRef.current) {
        pinToBottomIfFollowing();
      } else {
        const geom = readGeometry(scrollEl);
        previousGeometryRef.current = geom;
        setShowScrollToBottom(shouldShowScrollToBottom(false, geom));
      }
    };

    if (!previousGeometryRef.current) {
      previousGeometryRef.current = readGeometry(scrollEl);
    }

    scrollEl.addEventListener('wheel', handleWheel, { passive: true });
    scrollEl.addEventListener('scroll', handleScroll, { passive: true });
    scrollEl.addEventListener('pointerdown', handlePointerDown, { passive: true });
    scrollEl.addEventListener('touchstart', handleTouchStart, { passive: true });
    scrollEl.addEventListener('touchend', handleTouchEnd, { passive: true });
    scrollEl.addEventListener('touchcancel', handleTouchEnd, { passive: true });
    view.addEventListener('pointerup', handlePointerEnd, true);
    view.addEventListener('pointercancel', handlePointerEnd, true);
    doc.addEventListener('keydown', handleKeyDown);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(handleResize);
      ro.observe(scrollEl);
      if (contentEl) ro.observe(contentEl);
    }

    return () => {
      scrollEl.removeEventListener('wheel', handleWheel);
      scrollEl.removeEventListener('scroll', handleScroll);
      scrollEl.removeEventListener('pointerdown', handlePointerDown);
      scrollEl.removeEventListener('touchstart', handleTouchStart);
      scrollEl.removeEventListener('touchend', handleTouchEnd);
      scrollEl.removeEventListener('touchcancel', handleTouchEnd);
      view.removeEventListener('pointerup', handlePointerEnd, true);
      view.removeEventListener('pointercancel', handlePointerEnd, true);
      doc.removeEventListener('keydown', handleKeyDown);
      ro?.disconnect();
    };
  }, [scrollEl, contentEl, detachFollow, pinToBottomIfFollowing, readGeometry, updateFollowing]);

  return {
    scrollRef,
    contentRef,
    attachScrollRef,
    attachContentRef,
    following,
    followingRef,
    showScrollToBottom,
    scrollToBottom,
    detachFollow,
    runProgrammaticScroll,
    pinToBottomIfFollowing,
  };
}
