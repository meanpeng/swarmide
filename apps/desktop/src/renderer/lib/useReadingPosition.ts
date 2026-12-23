import { useLayoutEffect, useRef, type RefObject } from 'react';

interface Position {
  top: number;
  key?: string;
  offset: number;
}
const positions = new Map<string, Position>();

function remember(id: string, el: HTMLElement) {
  if (!el.clientHeight) return;
  if (el.scrollHeight - el.clientHeight - el.scrollTop <= 32) {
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
    if (virtualized && index >= 0) seek(index, 'start');
    else el.scrollTop = pos.top;
  }, [id, scroll, keys, jump, stop, virtualized, seek]);

  useLayoutEffect(() => {
    const el = scroll.current;
    if (!id || !el) return;
    const pos = positions.get(id);
    let frame = 0;
    if (pos && jump === null) {
      const align = () => {
        const row = Array.from(el.querySelectorAll<HTMLElement>('[data-virtual-key]')).find((n) => n.dataset.virtualKey === pos.key);
        if (row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - pos.offset;
      };
      frame = requestAnimationFrame(align);
    }
    return () => {
      cancelAnimationFrame(frame);
      remember(id, el);
    };
  }, [id, scroll, jump]);
}
