import { useLayoutEffect, useRef, type RefObject } from 'react';
import { FOLLOW_REARM_PX, distanceFromBottom, geometryOf } from '../components/timeline/timelineFollow';

interface Position {
  top: number;
  key?: string;
  offset: number;
}
const positions = new Map<string, Position>();

export function hasSavedReadingPosition(id: string | undefined | null): boolean {
  return Boolean(id && positions.has(id));
}

export function clearReadingPosition(id: string | undefined | null): void {
  if (id) positions.delete(id);
}

function remember(id: string, el: HTMLElement) {
  if (!el.clientHeight) return;
  if (distanceFromBottom(geometryOf(el)) <= FOLLOW_REARM_PX) {
    positions.delete(id);
    return;
  }
  const edge = el.getBoundingClientRect().top;
  const row = Array.from(el.querySelectorAll<HTMLElement>('[data-virtual-key]:not([hidden])')).find(
    (node) => node.getBoundingClientRect().bottom > edge,
  );
  positions.set(id, { top: el.scrollTop, key: row?.dataset.virtualKey, offset: row ? row.getBoundingClientRect().top - edge : 0 });
}

export function useReadingPosition(
  id: string | undefined,
  scroll: RefObject<HTMLElement | null>,
  keys: string[],
  jump: number | null,
  stop: () => void,
  virtualized: boolean,
  seek: (i: number, align: 'start') => void,
  runProgrammaticScroll?: (fn: () => void) => void,
) {
  const restored = useRef<string | null>(null);
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!id || !el || !keys.length || restored.current === id) return;
    restored.current = id;
    const pos = positions.get(id);
    if (!pos || jump !== null) return;
    stop();
    const index = pos.key ? keys.indexOf(pos.key) : -1;
    const apply = () => {
      if (virtualized && index >= 0) seek(index, 'start');
      else el.scrollTop = pos.top;
    };
    if (runProgrammaticScroll) runProgrammaticScroll(apply);
    else apply();
  }, [id, scroll, keys, jump, stop, virtualized, seek, runProgrammaticScroll]);

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!id || !el) return;
    const pos = positions.get(id);
    let frame = 0;
    if (pos && jump === null) {
      const align = () => {
        const row = Array.from(el.querySelectorAll<HTMLElement>('[data-virtual-key]')).find((n) => n.dataset.virtualKey === pos.key);
        if (row) {
          const adjust = () => {
            el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - pos.offset;
          };
          if (runProgrammaticScroll) runProgrammaticScroll(adjust);
          else adjust();
        }
      };
      frame = requestAnimationFrame(align);
    }
    return () => {
      cancelAnimationFrame(frame);
      remember(id, el);
    };
  }, [id, scroll, jump, runProgrammaticScroll]);
}
