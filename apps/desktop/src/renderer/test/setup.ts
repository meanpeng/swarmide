import '@testing-library/jest-dom/vitest';

const zeroRect = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;
const emptyRectList = { length: 0, item: () => null, [Symbol.iterator]: function* () {} } as unknown as DOMRectList;
const noop = () => {};

function polyfill(target: unknown, props: Record<string, unknown>): void {
  if (!target) return;
  const obj = target as Record<string, unknown>;
  for (const [k, v] of Object.entries(props)) if (!obj[k]) obj[k] = v;
}

if (typeof Element !== 'undefined') {
  polyfill(Element.prototype, {
    scrollIntoView: noop,
    getClientRects: () => emptyRectList,
    hasPointerCapture: () => false,
    setPointerCapture: noop,
    releasePointerCapture: noop,
  });
}
if (typeof Range !== 'undefined') {
  polyfill(Range.prototype, { getClientRects: () => emptyRectList, getBoundingClientRect: () => zeroRect });
}
if (typeof Text !== 'undefined') polyfill(Text.prototype, { getClientRects: () => emptyRectList });
if (typeof document !== 'undefined') polyfill(document, { elementFromPoint: () => null });
if (typeof window !== 'undefined') {
  polyfill(window, {
    matchMedia: (query: string) =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: noop,
        removeListener: noop,
        addEventListener: noop,
        removeEventListener: noop,
        dispatchEvent: () => false,
      }) as MediaQueryList,
  });
}
if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
