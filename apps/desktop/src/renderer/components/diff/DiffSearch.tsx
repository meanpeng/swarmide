import { useEffect, useRef, useState } from 'react';

export function DiffSearch({ onOpen, version }: { onOpen: (open: boolean) => void; version: string }) {
  const [query, setQuery] = useState<string | null>(null);
  const [index, setIndex] = useState(0);
  const [count, setCount] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') {
        if ((e.target instanceof Element && e.target.closest('.xterm')) || document.activeElement?.closest('.xterm')) return;
        e.preventDefault();
        e.stopPropagation();
        setQuery((q) => q ?? '');
        onOpen(true);
        input.current?.select();
      } else if (query !== null && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setQuery(null);
        onOpen(false);
      }
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [query, onOpen]);
  useEffect(() => {
    const hits: { el: HTMLElement; offset: number }[] = [];
    if (query) {
      const needle = query.toLowerCase();
      input.current
        ?.closest('[data-patch]')
        ?.querySelectorAll<HTMLElement>('[data-diff-text]')
        .forEach((el) => {
          const text = el.textContent?.toLowerCase() ?? '';
          for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + needle.length)) hits.push({ el, offset: i });
        });
    }
    setCount(hits.length);
    const active = hits[index % hits.length];
    if (!active || !query) return;
    const { el, offset } = active;
    el.scrollIntoView?.({ block: 'center' });
    if (typeof Highlight === 'undefined') return;
    // A match may cross several syntax highlighting spans.
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    const range = new Range();
    let pos = 0;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const end = pos + (node.textContent?.length ?? 0);
      if (pos <= offset && offset < end) range.setStart(node, offset - pos);
      if (end >= offset + query.length) {
        range.setEnd(node, offset + query.length - pos);
        CSS.highlights.set('diff-match', new Highlight(range));
        break;
      }
      pos = end;
    }
    return () => {
      CSS.highlights.delete('diff-match');
    };
  }, [query, index, version]);
  const step = (d: number) => setIndex((i) => (count ? (i + count + d) % count : 0));
  if (query === null) return null;
  return (
    <div className="flex items-center gap-2 px-3 py-1 text-xs">
      <style>{'::highlight(diff-match){background:var(--warning);color:var(--warning-foreground)}'}</style>
      <input
        ref={input}
        autoFocus
        aria-label="查找差异"
        className="rounded border px-2 py-1"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) step(e.shiftKey ? -1 : 1);
        }}
      />
      <span>
        {count ? (index % count) + 1 : 0}/{count}
      </span>
      <button onClick={() => step(-1)}>上一个</button>
      <button onClick={() => step(1)}>下一个</button>
      <button
        onClick={() => {
          setQuery(null);
          onOpen(false);
        }}
      >
        关闭
      </button>
    </div>
  );
}
