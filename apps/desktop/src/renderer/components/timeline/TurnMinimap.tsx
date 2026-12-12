import type { FlatTimelineRow } from './virtualRows';
import type { BoardEvent, SeatId } from '@swarmide/shared';
import { isDirectedSeatMessage } from './mainline';
import { useEffect, useRef, useState, type MouseEvent, type RefObject } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { cn } from '@/lib/utils';

export interface TurnMinimapItem {
  anchorId: string;
  seq?: number;
  userText: string;
  assistantText: string | null;
}

const topPct = (i: number, n: number) => (n <= 1 ? 0 : (Math.max(0, Math.min(i, n - 1)) / (n - 1)) * 100);
const markCountFor = (n: number, h: number) => (h <= 0 ? n : Math.min(n, Math.max(2, Math.floor(h / 5) + 1)));
const markIdxFor = (i: number, n: number, m: number) => (m >= n ? i : Math.round((i / (n - 1)) * (m - 1)));
const ptrIdx = (n: number, top: number, h: number, y: number) =>
  n <= 0 || h <= 0 ? null : n === 1 ? 0 : Math.round(Math.max(0, Math.min(1, (y - top) / h)) * (n - 1));

function useVisibleTurns(items: TurnMinimapItem[], scrollRef: RefObject<HTMLElement | null>) {
  const [view, setView] = useState<{ visible: Set<number>; current: number | null }>({ visible: new Set(), current: null });
  const ids = items.map((i) => i.anchorId).join('|');
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const box = scroller.getBoundingClientRect();
      const visible = new Set<number>();
      let current: number | null = null;
      const tops = items.map((item) => document.getElementById(item.anchorId)?.getBoundingClientRect().top ?? null);
      tops.forEach((top, i) => {
        if (top === null) return;
        const nextTop = tops.slice(i + 1).find((t) => t !== null) ?? Infinity;
        if (top < box.bottom && nextTop > box.top) visible.add(i);
        if (top <= box.top + 1) current = i;
      });
      if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 1) current = items.length - 1;
      if (current === null && visible.size > 0) current = Math.min(...visible);
      setView({ visible, current });
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    measure();
    scroller.addEventListener('scroll', schedule, { passive: true });
    const ro = new ResizeObserver(schedule);
    ro.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', schedule);
      ro.disconnect();
      if (frame) cancelAnimationFrame(frame);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, scrollRef]);
  return view;
}

export function TurnMinimap({
  items,
  scrollRef,
  onJumpItem,
  currentHint,
}: {
  items: TurnMinimapItem[];
  scrollRef: RefObject<HTMLElement | null>;
  onJumpItem?: (item: TurnMinimapItem, index: number) => void;
  currentHint?: number | null;
}) {
  const railRef = useRef<HTMLDivElement>(null);
  const [railHeight, setRailHeight] = useState(0);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const { visible, current: domCurrent } = useVisibleTurns(items, scrollRef);
  const current = currentHint !== undefined && currentHint !== null ? currentHint : domCurrent;

  useEffect(() => {
    const node = railRef.current;
    if (!node) return;
    setRailHeight(node.getBoundingClientRect().height);
    const ro = new ResizeObserver(([e]) => e && setRailHeight(e.contentRect.height));
    ro.observe(node);
    return () => ro.disconnect();
  }, [items.length]);

  if (items.length < 2) return null;
  const jump = (i: number) => {
    const item = items[i];
    if (!item) return;
    if (onJumpItem) {
      onJumpItem(item, i);
      return;
    }
    document.getElementById(item.anchorId)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const markCount = markCountFor(items.length, railHeight);
  const marks: number[][] = Array.from({ length: markCount }, () => []);
  items.forEach((_, i) => marks[markIdxFor(i, items.length, markCount)]?.push(i));
  const activeMark = activeIndex === null ? null : markIdxFor(activeIndex, items.length, markCount);
  const active = activeIndex === null ? null : (items[activeIndex] ?? null);
  const prevIdx = current !== null && current > 0 ? current - 1 : null;
  const nextIdx = current !== null && current < items.length - 1 ? current + 1 : null;
  const getPtr = (e: MouseEvent<HTMLElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const hit = ptrIdx(items.length, r.top, r.height, e.clientY);
    return hit ?? activeIndex ?? Math.floor((items.length - 1) / 2);
  };

  const navBtn = (prev: boolean, disabled: boolean, onClick: () => void) => (
    <button
      type="button"
      aria-label={prev ? '上一个回合' : '下一个回合'}
      title={prev ? '上一个回合' : '下一个回合'}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'absolute left-0 inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-muted-foreground opacity-0 transition-opacity hover:bg-accent hover:text-foreground group-hover/minimap:opacity-100 focus-visible:opacity-100 disabled:pointer-events-none disabled:opacity-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
        prev ? 'bottom-[calc(100%+6px)]' : 'top-[calc(100%+6px)]',
      )}
    >
      {prev ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
    </button>
  );

  return (
    <div data-testid="turn-minimap" className="group/minimap pointer-events-none absolute inset-y-0 left-0 z-20 w-10 select-none">
      <div
        ref={railRef}
        className="pointer-events-auto absolute left-2 top-1/2 w-7 -translate-y-1/2"
        style={{ height: `min(${Math.max(1, (items.length - 1) * 8)}px, max(4rem, calc(100% - 10rem)))` }}
      >
        {navBtn(true, prevIdx === null, () => prevIdx !== null && jump(prevIdx))}
        <button
          type="button"
          aria-label={active ? `跳到：${active.userText}` : '按回合跳转'}
          className="absolute inset-y-0 left-0 w-full cursor-pointer bg-transparent before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-[''] outline-none focus-visible:ring-2 focus-visible:ring-ring/60 rounded-sm"
          onMouseMove={(e) => setActiveIndex(getPtr(e))}
          onMouseLeave={() => setActiveIndex(null)}
          onFocus={() => setActiveIndex((i) => i ?? current ?? 0)}
          onBlur={() => setActiveIndex(null)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setActiveIndex((i) => Math.max(0, Math.min(items.length - 1, (i ?? current ?? 0) + (e.key === 'ArrowDown' ? 1 : -1))));
            } else if ((e.key === 'Enter' || e.key === ' ') && activeIndex !== null) {
              e.preventDefault();
              jump(activeIndex);
            }
          }}
          onClick={(e) => {
            const i = getPtr(e);
            if (i !== null) jump(i);
          }}
        >
          {marks.map((members, m) => {
            const dist = activeMark === null ? null : Math.abs(m - activeMark);
            const inView = members.some((i) => visible.has(i));
            return (
              <span
                key={m}
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute left-0 h-0.5 w-5 origin-left -translate-y-1/2 rounded-full transition-[transform,background-color] duration-150',
                  dist === 0 ? 'bg-foreground-secondary' : inView ? 'bg-muted-foreground' : 'bg-faint-foreground',
                  dist === null || dist === 0
                    ? 'scale-x-100'
                    : dist === 1
                      ? 'scale-x-[0.7]'
                      : dist === 2
                        ? 'scale-x-[0.45]'
                        : 'scale-x-[0.35]',
                  activeMark === null && !inView && 'scale-x-[0.6]',
                )}
                style={{ top: `${topPct(m, markCount)}%` }}
              />
            );
          })}
          {active && (
            <span
              className="pointer-events-none absolute left-8 z-30 w-80 -translate-y-1/2"
              style={{ top: `${topPct(activeIndex ?? 0, items.length)}%` }}
            >
              <span className="block rounded-xl border border-border bg-popover/95 p-3 text-left shadow-lg backdrop-blur">
                <span className="block truncate text-ui font-medium text-foreground">{active.userText || '（图片或附件）'}</span>
                {active.assistantText && (
                  <span className="mt-1 line-clamp-3 text-xs leading-5 text-muted-foreground">{active.assistantText}</span>
                )}
              </span>
            </span>
          )}
        </button>
        {navBtn(false, nextIdx === null, () => nextIdx !== null && jump(nextIdx))}
      </div>
    </div>
  );
}

export const previewText = (markdown: string, max = 220): string =>
  markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_#>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

export function minimapEntries(visibleEvents: BoardEvent[], replySeatId: SeatId) {
  const minimapItems: TurnMinimapItem[] = [];
  for (const ev of visibleEvents) {
    if (ev.kind === 'user_message')
      minimapItems.push({ anchorId: `board-seq-${ev.seq}`, seq: ev.seq, userText: previewText(ev.body, 120), assistantText: null });
    else if (
      minimapItems.length > 0 &&
      ev.kind === 'agent_message' &&
      ev.from.kind === 'seat' &&
      ev.from.seatId === replySeatId &&
      !isDirectedSeatMessage(ev) &&
      ev.body.trim()
    ) {
      minimapItems[minimapItems.length - 1]!.assistantText = previewText(ev.body);
    }
  }
  return minimapItems;
}

// Expanded disclosure headers have no jump targets. Read the first child at that position.
export function currentRequest(items: TurnMinimapItem[], rows: FlatTimelineRow[], index: number) {
  let seq = rows[index]?.seqs[0];
  while (seq === undefined && ++index < rows.length) seq = rows[index]?.seqs[0];
  if (seq === undefined || !items.length) return null;
  const at = seq;
  return Math.max(
    0,
    items.findLastIndex((item) => (item.seq ?? 0) <= at),
  );
}
