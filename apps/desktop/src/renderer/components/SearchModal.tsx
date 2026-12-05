import { useEffect, useRef, useState } from 'react';
import { Hash, Search } from 'lucide-react';
import type { SearchHit } from '@swarmide/shared';
import { Badge, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input } from '@/components/ui';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { MarkdownContent } from './MarkdownContent';

export function SearchModal() {
  const { setSearchOpen, jumpToSeq } = useSwarmActions();
  const { client, searchOpen } = useShallowSwarm((s) => ({ client: s.client, searchOpen: s.searchOpen }));
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const composingRef = useRef(false);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!searchOpen) { setQuery(''); setHits([]); setActiveIndex(0); composingRef.current = false; }
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen || !client) return;
    const trimmed = query.trim();
    if (!trimmed) { setHits([]); setActiveIndex(0); return; }
    let cancelled = false;
    setHits([]); setActiveIndex(0); setSearching(true);
    const timer = setTimeout(() => {
      void client.call('search/query', { query: trimmed, limit: 30 })
        .then((res) => { if (!cancelled) { setHits(res); setActiveIndex(0); } })
        .finally(() => { if (!cancelled) setSearching(false); });
    }, 120);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [client, query, searchOpen]);

  useEffect(() => {
    if (hits.length > 0) optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, hits.length]);

  const selectHit = (hit: SearchHit) => { setSearchOpen(false); void jumpToSeq(hit.taskId, hit.seq, 'chat'); };
  const visibleHits = !searching && query.trim().length > 0 ? hits : [];

  return (
    <Dialog open={searchOpen} onOpenChange={setSearchOpen}>
      <DialogContent aria-label="全局搜索" aria-labelledby={undefined} className="top-[14vh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-[560px]">
        <DialogHeader className="sr-only">
          <DialogTitle>全局搜索</DialogTitle>
          <DialogDescription>搜索任务标题、对话消息或看板记录</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3 pr-11">
          <Search className="size-4 shrink-0 text-muted-foreground" />
          <Input
            autoFocus role="combobox" aria-expanded={visibleHits.length > 0} aria-controls="search-results-listbox"
            aria-activedescendant={visibleHits.length > 0 ? `search-hit-${activeIndex}` : undefined}
            value={query} onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={(e) => {
              if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229 || visibleHits.length === 0) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIndex((p) => (p + (e.key === 'ArrowDown' ? 1 : -1) + visibleHits.length) % visibleHits.length);
              } else if (e.key === 'Enter' && visibleHits[activeIndex]) {
                e.preventDefault(); selectHit(visibleHits[activeIndex]!);
              }
            }}
            placeholder="搜索任务标题、对话消息或看板记录（支持中文全文检索）…"
            className="h-auto border-0 bg-transparent px-0 py-0 text-sm shadow-none focus-visible:ring-0"
          />
        </div>

        <div className="max-h-[380px] overflow-y-auto p-2">
          {!query.trim() ? (
            <div className="py-10 text-center text-xs text-muted-foreground">输入关键词以检索任务与共享看板消息</div>
          ) : searching ? (
            <div className="py-10 text-center text-xs text-muted-foreground">检索中…</div>
          ) : hits.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">未找到包含「{query}」的记录</div>
          ) : (
            <div id="search-results-listbox" className="space-y-1" role="listbox" aria-label="搜索结果">
              {hits.map((hit, idx) => (
                <button
                  key={`${hit.taskId}-${hit.seq ?? 'title'}-${idx}`}
                  ref={(el) => { optionRefs.current[idx] = el; }}
                  id={`search-hit-${idx}`} type="button" role="option" aria-selected={idx === activeIndex}
                  onMouseEnter={() => setActiveIndex(idx)} onClick={() => selectHit(hit)}
                  className={`w-full cursor-pointer space-y-0.5 rounded-xl px-3 py-2.5 text-left transition-colors ${idx === activeIndex ? 'bg-accent' : 'hover:bg-accent/60'}`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-ui font-medium text-foreground">{hit.title}</span>
                    {hit.seq !== null && <Badge variant="info" className="shrink-0 rounded-sm font-mono"><Hash className="size-2.5" />{hit.seq}</Badge>}
                  </div>
                  <div className="line-clamp-2 text-xs text-muted-foreground">
                    <MarkdownContent content={hit.snippet} inline interactiveLinks={false} />
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
