/**
 * Pure scroll-follow state machine and gesture classifiers for the conversation timeline.
 *
 * Design notes & MIT attributions:
 * - Upward-scroll detachment and geometry-based follow transitions are inspired by Orca
 *   (`native-chat-autoscroll.ts`, MIT) and T3 Code (`timelineViewport.ts`, MIT).
 * - Nested scrollable area detection (`isNestedScrollableTarget`) and horizontal-wheel filtering
 *   are adapted from T3 Code (`timelineScrollTarget.ts`, MIT).
 */

export interface ScrollGeometry {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/**
 * Distance from bottom within which a downward user scroll re-arms follow mode.
 * 16px is less than one line of body text (~20-24px) and matches the timeline's bottom padding (`py-4`),
 * eliminating the 70px dead zone while tolerating subpixel/momentum rounding at the bottom edge.
 */
export const FOLLOW_REARM_PX = 16;

/** Tolerance for subpixel rounding when checking whether content exists below the viewport. */
const CONTENT_BELOW_EPSILON_PX = 1;

/** Hit strip along the trailing edge of the scroll container to detect macOS overlay scrollbar grabs. */
const SCROLLBAR_HIT_PX = 16;

const UPWARD_SCROLL_KEYS = new Set(['PageUp', 'Home', 'ArrowUp']);

export function geometryOf(element: Pick<HTMLElement, 'scrollTop' | 'scrollHeight' | 'clientHeight'>): ScrollGeometry {
  return {
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  };
}

export function maxScrollTopOf(geometry: ScrollGeometry): number {
  return Math.max(0, geometry.scrollHeight - geometry.clientHeight);
}

export function distanceFromBottom(geometry: ScrollGeometry): number {
  return Math.max(0, geometry.scrollHeight - geometry.clientHeight - geometry.scrollTop);
}

/**
 * Show the "scroll to bottom" button whenever follow is detached and there is content below the viewport.
 * Never shown while following, so streaming growth cannot cause flicker.
 */
export function shouldShowScrollToBottom(following: boolean, geometry: ScrollGeometry): boolean {
  if (following) return false;
  return distanceFromBottom(geometry) > CONTENT_BELOW_EPSILON_PX;
}

export interface FollowScrollIntent {
  readonly following: boolean;
  readonly programmatic: boolean;
  readonly geometry: ScrollGeometry;
  readonly previous: ScrollGeometry | null;
  /** True while the user is actively dragging the scrollbar, touch-scrolling, or drag-selecting text. */
  readonly userScrollGestureActive?: boolean;
}

/**
 * Computes the next follow state on a container `scroll` event.
 * - Programmatic scrolls never alter follow state.
 * - Content growth or viewport reflow never detaches follow.
 * - Moving upward with content remaining below detaches follow.
 * - Re-arming requires moving downward into the `FOLLOW_REARM_PX` band; upward scrolling near the bottom never re-arms.
 */
export function nextFollowingOnScroll(intent: FollowScrollIntent): boolean {
  if (intent.programmatic) return intent.following;
  const { following, geometry, previous, userScrollGestureActive = false } = intent;
  const dist = distanceFromBottom(geometry);

  if (following) {
    if (previous) {
      const movedUp = geometry.scrollTop < previous.scrollTop - 0.5;
      const notShrinkClamp = geometry.scrollHeight >= previous.scrollHeight || userScrollGestureActive;
      if (movedUp && dist > CONTENT_BELOW_EPSILON_PX && notShrinkClamp) {
        return false;
      }
    } else if (userScrollGestureActive && dist > FOLLOW_REARM_PX) {
      return false;
    }
    return true;
  }

  if (!previous) return false;
  const prevDist = distanceFromBottom(previous);
  const movedUp = geometry.scrollTop < previous.scrollTop - 0.5;
  const movedFurtherFromBottom = dist > prevDist + 0.5;
  if (movedUp || movedFurtherFromBottom) return false;

  const movedDown = geometry.scrollTop > previous.scrollTop + 0.5;
  return movedDown && dist <= FOLLOW_REARM_PX;
}

export function isHorizontalWheel(deltaY: number, wheel?: Pick<WheelEvent, 'deltaX' | 'shiftKey'>): boolean {
  return Boolean(wheel?.shiftKey || Math.abs(wheel?.deltaX ?? 0) > Math.abs(deltaY));
}

function asElement(target: EventTarget | null): Element | null {
  if (!target) return null;
  if (typeof Element !== 'undefined' && target instanceof Element) return target;
  if (typeof Node !== 'undefined' && target instanceof Node) return target.parentElement;
  return null;
}

/**
 * Returns true if an inner scrollable descendant (such as a code block or nested panel)
 * will consume or contain a vertical scroll in `deltaY` direction instead of the outer timeline.
 */
export function isNestedScrollableTarget(target: EventTarget | null, container: HTMLElement, deltaY: number): boolean {
  const start = asElement(target);
  if (!start || !container.contains(start) || deltaY === 0) return false;

  for (let el: Element | null = start; el && el !== container; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue;

    const canScroll = deltaY < 0 ? el.scrollTop > 0 : el.scrollTop < el.scrollHeight - el.clientHeight - CONTENT_BELOW_EPSILON_PX;
    if (canScroll || style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') {
      return true;
    }
  }
  return false;
}

export function shouldDetachOnWheel(
  event: Pick<WheelEvent, 'deltaY' | 'deltaX' | 'ctrlKey' | 'shiftKey' | 'target'>,
  container: HTMLElement,
  geometry: ScrollGeometry,
): boolean {
  if (event.ctrlKey || event.deltaY >= 0) return false;
  if (isHorizontalWheel(event.deltaY, event)) return false;
  if (geometry.scrollTop <= 0) return false;
  if (isNestedScrollableTarget(event.target, container, event.deltaY)) return false;
  return true;
}

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  return Boolean(el.closest('[contenteditable="true"], [contenteditable=""]'));
}

export function shouldDetachOnKeyDown(
  event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'isComposing' | 'target'>,
  container: HTMLElement,
  geometry: ScrollGeometry,
): boolean {
  const shiftSpace = event.key === ' ' && event.shiftKey;
  if (!UPWARD_SCROLL_KEYS.has(event.key) && !shiftSpace) return false;
  if (event.isComposing || event.altKey || event.metaKey) return false;
  if (event.ctrlKey && event.key !== 'Home') return false;
  if (event.shiftKey && !shiftSpace) return false;
  if (geometry.scrollTop <= 0) return false;

  const doc = container.ownerDocument;
  const targetEl = asElement(event.target);
  if (isEditableElement(targetEl)) return false;

  const insideContainer = targetEl !== null && container.contains(targetEl);
  const onDocumentBody = targetEl === null || targetEl === doc.body || targetEl === doc.documentElement;
  if (!insideContainer && !onDocumentBody) return false;
  if (insideContainer && isNestedScrollableTarget(targetEl, container, -1)) return false;

  return true;
}

export function isScrollbarHit(event: Pick<PointerEvent, 'target' | 'clientX'>, container: HTMLElement): boolean {
  if (event.target !== container) return false;
  const rect = container.getBoundingClientRect();
  if (rect.width <= 0) return false;
  const scrollbarWidth = Math.max(SCROLLBAR_HIT_PX, container.offsetWidth - container.clientWidth);
  return rect.right - event.clientX <= scrollbarWidth;
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}
