/**
 * Pure variable-height virtual window math for long timelines.
 * Zero external dependencies; designed to stay completely transparent when row count <= threshold.
 */

export const VIRTUALIZE_THRESHOLD = 300;
export const DEFAULT_ROW_HEIGHT = 88;
export const DEFAULT_OVERSCAN = 8;
export const DEFAULT_VIEWPORT_HEIGHT = 800;

export interface VirtualWindowSlice {
  virtualized: boolean;
  startIndex: number;
  endIndex: number;
  topSpacer: number;
  bottomSpacer: number;
  totalHeight: number;
  /** Indices to mount (contiguous `[startIndex..endIndex]` union any `pinnedIndices`, sorted ascending). */
  indices: number[];
}

/** Builds a prefix-sum array of length `keys.length + 1` where `offsets[i]` is the top offset of row `i`. */
export function buildHeightOffsets(
  keys: readonly string[],
  measured: ReadonlyMap<string, number>,
  defaultHeight = DEFAULT_ROW_HEIGHT,
): Float64Array {
  const n = keys.length;
  const offsets = new Float64Array(n + 1);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    offsets[i] = sum;
    const h = measured.get(keys[i]!);
    sum += h !== undefined && h > 0 ? h : defaultHeight;
  }
  offsets[n] = sum;
  return offsets;
}

/** Binary-searches the first row whose bottom edge (`offsets[i + 1]`) exceeds `offsetY`. */
export function findOffsetIndex(offsets: Float64Array, offsetY: number): number {
  const n = offsets.length - 1;
  if (n <= 0) return 0;
  if (offsetY <= 0) return 0;
  const total = offsets[n]!;
  if (offsetY >= total) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1]! <= offsetY) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Computes a centered `scrollTop` that brings row `index` into the middle of `viewportHeight`. */
export function computeScrollTopForIndex(offsets: Float64Array, index: number, viewportHeight: number): number {
  const n = offsets.length - 1;
  if (n <= 0) return 0;
  const clamped = Math.max(0, Math.min(n - 1, index));
  const top = offsets[clamped]!;
  const rowHeight = offsets[clamped + 1]! - top;
  const total = offsets[n]!;
  const maxScroll = Math.max(0, total - viewportHeight);
  return Math.max(0, Math.min(maxScroll, top - Math.max(0, (viewportHeight - rowHeight) / 2)));
}

/**
 * Computes the `scrollTop` delta needed to keep `prevFirstKey` visually anchored after prepending older items.
 * Returns `0` if `prevFirstKey` is missing or still at index 0.
 */
export function computePrependScrollDelta(
  prevFirstKey: string | null,
  nextKeys: readonly string[],
  measured: ReadonlyMap<string, number>,
  defaultHeight = DEFAULT_ROW_HEIGHT,
): number {
  if (!prevFirstKey || nextKeys.length === 0 || nextKeys[0] === prevFirstKey) return 0;
  const shiftedIndex = nextKeys.indexOf(prevFirstKey);
  if (shiftedIndex <= 0) return 0;
  let delta = 0;
  for (let i = 0; i < shiftedIndex; i++) {
    const h = measured.get(nextKeys[i]!);
    delta += h !== undefined && h > 0 ? h : defaultHeight;
  }
  return delta;
}

/** Computes the active virtual window slice for the current scroll position and viewport height. */
export function computeVirtualWindow(params: {
  count: number;
  offsets: Float64Array;
  scrollTop: number;
  viewportHeight: number;
  overscan?: number;
  threshold?: number;
  pinnedIndex?: number | null;
  pinnedIndices?: ReadonlySet<number>;
}): VirtualWindowSlice {
  const {
    count,
    offsets,
    scrollTop,
    viewportHeight,
    overscan = DEFAULT_OVERSCAN,
    threshold = VIRTUALIZE_THRESHOLD,
    pinnedIndex = null,
    pinnedIndices,
  } = params;
  const totalHeight = offsets[count] ?? 0;

  if (count <= threshold) {
    const indices = new Array<number>(count);
    for (let i = 0; i < count; i++) indices[i] = i;
    return {
      virtualized: false,
      startIndex: 0,
      endIndex: Math.max(0, count - 1),
      topSpacer: 0,
      bottomSpacer: 0,
      totalHeight,
      indices,
    };
  }

  const effectiveViewport = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
  const clampedScrollTop = Math.max(0, Math.min(scrollTop, Math.max(0, totalHeight - effectiveViewport)));
  const rawStart = findOffsetIndex(offsets, clampedScrollTop);
  const rawEnd = findOffsetIndex(offsets, clampedScrollTop + effectiveViewport);
  const startIndex = Math.max(0, rawStart - overscan);
  const endIndex = Math.min(count - 1, rawEnd + overscan);

  const beforeWindow: number[] = [];
  const afterWindow: number[] = [];
  const addPinned = (idx: number) => {
    if (idx < 0 || idx >= count) return;
    if (idx < startIndex) beforeWindow.push(idx);
    else if (idx > endIndex) afterWindow.push(idx);
  };
  if (pinnedIndex !== null) addPinned(pinnedIndex);
  if (pinnedIndices) {
    for (const idx of pinnedIndices) {
      if (idx !== pinnedIndex) addPinned(idx);
    }
  }
  if (beforeWindow.length > 1) beforeWindow.sort((a, b) => a - b);
  if (afterWindow.length > 1) afterWindow.sort((a, b) => a - b);

  const indices: number[] = [...beforeWindow];
  for (let i = startIndex; i <= endIndex; i++) indices.push(i);
  for (const idx of afterWindow) indices.push(idx);

  return {
    virtualized: true,
    startIndex,
    endIndex,
    topSpacer: offsets[startIndex] ?? 0,
    bottomSpacer: Math.max(0, totalHeight - (offsets[endIndex + 1] ?? totalHeight)),
    totalHeight,
    indices,
  };
}
