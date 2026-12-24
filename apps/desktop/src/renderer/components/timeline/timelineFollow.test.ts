import { describe, expect, it, vi } from 'vitest';
import type { TaskId } from '@swarmide/shared';
import {
  FOLLOW_REARM_PX,
  distanceFromBottom,
  isHorizontalWheel,
  isNestedScrollableTarget,
  isScrollbarHit,
  nextFollowingOnScroll,
  shouldDetachOnKeyDown,
  shouldDetachOnWheel,
  shouldShowScrollToBottom,
  type ScrollGeometry,
} from './timelineFollow';
import { requestTimelineScrollToBottom, subscribeTimelineScrollToBottom } from '../../lib/timelineScrollBus';

const geom = (scrollTop: number, scrollHeight = 2000, clientHeight = 400): ScrollGeometry => ({
  scrollTop,
  scrollHeight,
  clientHeight,
});

describe('timelineFollow pure state machine', () => {
  it('never detaches on content growth, viewport shrink, shrink-clamp, or programmatic scroll', () => {
    // Content grows while following (streaming, new message, image load)
    expect(
      nextFollowingOnScroll({
        following: true,
        programmatic: false,
        previous: geom(1600, 2000, 400),
        geometry: geom(1600, 2200, 400),
      }),
    ).toBe(true);

    // Viewport shrinks (composer or status bar grows)
    expect(
      nextFollowingOnScroll({
        following: true,
        programmatic: false,
        previous: geom(1600, 2000, 400),
        geometry: geom(1600, 2000, 320),
      }),
    ).toBe(true);

    // Content shrinks and browser clamps scrollTop down to new maxScrollTop (dist === 0)
    expect(
      nextFollowingOnScroll({
        following: true,
        programmatic: false,
        previous: geom(1600, 2000, 400),
        geometry: geom(1400, 1800, 400),
      }),
    ).toBe(true);

    // Programmatic scroll upward does not alter follow state on its own
    expect(
      nextFollowingOnScroll({
        following: true,
        programmatic: true,
        previous: geom(1600, 2000, 400),
        geometry: geom(500, 2000, 400),
      }),
    ).toBe(true);
  });

  it('detaches on upward scroll even within 70px or during streaming growth', () => {
    // Upward scroll by 40px (within old 70px dead zone)
    expect(
      nextFollowingOnScroll({
        following: true,
        programmatic: false,
        previous: geom(1600, 2000, 400),
        geometry: geom(1560, 2000, 400),
      }),
    ).toBe(false);

    // Upward scroll by 10px while streaming also grows scrollHeight
    expect(
      nextFollowingOnScroll({
        following: true,
        programmatic: false,
        previous: geom(1600, 2000, 400),
        geometry: geom(1590, 2080, 400),
      }),
    ).toBe(false);
  });

  it('re-arms only when scrolling downward into FOLLOW_REARM_PX, never while still scrolling up', () => {
    // Still scrolling up while inside 16px band -> must NOT pull user back
    expect(
      nextFollowingOnScroll({
        following: false,
        programmatic: false,
        previous: geom(1595, 2000, 400), // dist = 5
        geometry: geom(1588, 2000, 400), // dist = 12 (<= 16, but moving UP)
      }),
    ).toBe(false);

    // Content shrinks into 16px band without downward user scroll -> stays detached
    expect(
      nextFollowingOnScroll({
        following: false,
        programmatic: false,
        previous: geom(1550, 2000, 400),
        geometry: geom(1550, 1960, 400), // dist = 10, scrollTop unchanged
      }),
    ).toBe(false);

    // Scrolling downward but still outside FOLLOW_REARM_PX -> stays detached
    expect(
      nextFollowingOnScroll({
        following: false,
        programmatic: false,
        previous: geom(1500, 2000, 400),
        geometry: geom(1600 - (FOLLOW_REARM_PX + 5), 2000, 400),
      }),
    ).toBe(false);

    // Scrolling downward into FOLLOW_REARM_PX -> re-arms follow
    expect(
      nextFollowingOnScroll({
        following: false,
        programmatic: false,
        previous: geom(1500, 2000, 400),
        geometry: geom(1600 - FOLLOW_REARM_PX, 2000, 400),
      }),
    ).toBe(true);
  });

  it('shows scroll-to-bottom button whenever detached with content below, and never while following', () => {
    expect(shouldShowScrollToBottom(true, geom(1500, 2000, 400))).toBe(false);
    expect(shouldShowScrollToBottom(false, geom(1560, 2000, 400))).toBe(true); // 40px from bottom (inside old 70px)
    expect(shouldShowScrollToBottom(false, geom(1590, 2000, 400))).toBe(true); // 10px from bottom
    expect(shouldShowScrollToBottom(false, geom(1600, 2000, 400))).toBe(false); // at bottom
    expect(shouldShowScrollToBottom(false, geom(0, 300, 400))).toBe(false); // no overflow
    expect(distanceFromBottom(geom(1560, 2000, 400))).toBe(40);
  });

  it('classifies wheel, keyboard, nested code block scrolls, and scrollbar hits accurately', () => {
    const container = document.createElement('div');
    const codeBlock = document.createElement('pre');
    codeBlock.style.overflowY = 'auto';
    Object.defineProperties(codeBlock, {
      scrollHeight: { value: 600, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollTop: { value: 120, writable: true, configurable: true },
    });
    const codeInner = document.createElement('code');
    codeBlock.appendChild(codeInner);
    const plainMsg = document.createElement('p');
    container.append(codeBlock, plainMsg);
    document.body.appendChild(container);

    try {
      // Nested scrollable code block scrolling up does NOT detach outer timeline
      expect(isNestedScrollableTarget(codeInner, container, -40)).toBe(true);
      expect(
        shouldDetachOnWheel({ deltaY: -40, deltaX: 0, ctrlKey: false, shiftKey: false, target: codeInner }, container, geom(1600)),
      ).toBe(false);

      // Plain message wheel up detaches when scrollTop > 0
      expect(
        shouldDetachOnWheel({ deltaY: -40, deltaX: 0, ctrlKey: false, shiftKey: false, target: plainMsg }, container, geom(1600)),
      ).toBe(true);
      // Wheel up at scrollTop === 0 does not detach (nothing above)
      expect(shouldDetachOnWheel({ deltaY: -40, deltaX: 0, ctrlKey: false, shiftKey: false, target: plainMsg }, container, geom(0))).toBe(
        false,
      );
      // Wheel down / horizontal / zoom do not detach
      expect(isHorizontalWheel(-10, { deltaX: 50, shiftKey: false })).toBe(true);
      expect(shouldDetachOnWheel({ deltaY: 40, deltaX: 0, ctrlKey: false, shiftKey: false, target: plainMsg }, container, geom(1600))).toBe(
        false,
      );
      expect(shouldDetachOnWheel({ deltaY: -40, deltaX: 0, ctrlKey: true, shiftKey: false, target: plainMsg }, container, geom(1600))).toBe(
        false,
      );

      // Keyboard: PageUp / Home / ArrowUp / Shift+Space detach; inputs and nested scrollables ignored
      for (const key of ['PageUp', 'Home', 'ArrowUp']) {
        expect(
          shouldDetachOnKeyDown(
            { key, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, target: document.body },
            container,
            geom(1600),
          ),
        ).toBe(true);
      }
      expect(
        shouldDetachOnKeyDown(
          { key: ' ', altKey: false, ctrlKey: false, metaKey: false, shiftKey: true, isComposing: false, target: plainMsg },
          container,
          geom(1600),
        ),
      ).toBe(true);
      expect(
        shouldDetachOnKeyDown(
          { key: 'ArrowUp', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, target: codeInner },
          container,
          geom(1600),
        ),
      ).toBe(false);
      const input = document.createElement('textarea');
      container.appendChild(input);
      expect(
        shouldDetachOnKeyDown(
          { key: 'ArrowUp', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, isComposing: false, target: input },
          container,
          geom(1600),
        ),
      ).toBe(false);

      // Scrollbar hit test on trailing edge
      container.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
      Object.defineProperties(container, {
        offsetWidth: { value: 500, configurable: true },
        clientWidth: { value: 488, configurable: true },
      });
      expect(isScrollbarHit({ target: container, clientX: 495 }, container)).toBe(true);
      expect(isScrollbarHit({ target: container, clientX: 250 }, container)).toBe(false);
    } finally {
      container.remove();
    }
  });
});

describe('timelineScrollBus', () => {
  it('scopes scroll-to-bottom requests to the target taskId and replays pending requests on mount', () => {
    const taskA = 'task-bus-a' as TaskId;
    const taskB = 'task-bus-b' as TaskId;
    const taskC = 'task-bus-c' as TaskId;
    const onA = vi.fn();
    const onB = vi.fn();
    const unsubA = subscribeTimelineScrollToBottom(taskA, onA);
    const unsubB = subscribeTimelineScrollToBottom(taskB, onB);

    requestTimelineScrollToBottom(taskA);
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();

    // Request before mount (e.g. brand-new task created on send) is replayed upon subscribe
    requestTimelineScrollToBottom(taskC);
    const onC = vi.fn();
    const unsubC = subscribeTimelineScrollToBottom(taskC, onC);
    expect(onC).toHaveBeenCalledTimes(1);

    unsubA();
    unsubB();
    unsubC();
  });
});
