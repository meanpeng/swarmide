import { useEffect, useRef, useState } from 'react';
import { Hash, Search } from 'lucide-react';
import type { SearchHit } from '@swarmide/shared';
import { Badge, EmptyState } from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { MarkdownContent } from './MarkdownContent';
import { QuickModal } from './QuickModal';

export function SearchModal() {
  const { setSearchOpen, jumpToSeq } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client, searchOpen } = useShallowSwarm((s) => ({ client: s.client, searchOpen: s.searchOpen }));
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    if (!searchOpen) {
      setQuery('');
      setHits([]);
      setActiveIndex(0);
    }
  }, [searchOpen]);

  useEffect(() => {
    if (!searchOpen || !client) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setHits([]);
      setActiveIndex(0);
      return;
    }
    let cancelled = false;
    setHits([]);
    setActiveIndex(0);
    setSearching(true);
    const timer = setTimeout(() => {
      void ctl.workspace
        .search({ query: trimmed, limit: 30 })
        .then((res) => {
          if (!cancelled) {
            setHits(res);
            setActiveIndex(0);
          }
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, ctl, query, searchOpen]);

  useEffect(() => {
    if (hits.length > 0) optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex, hits.length]);

  const selectHit = (hit: SearchHit) => {
    setSearchOpen(false);
    void jumpToSeq(hit.taskId, hit.seq, 'chat');
  };
  const visibleHits = !searching && query.trim().length > 0 ? hits : [];

  return (
    <QuickModal
      open={searchOpen}
      onOpenChange={setSearchOpen}
      title="全局搜索"
      description="搜索任务标题、对话消息或看板记录"
      icon={<Search className="size-4 shrink-0 text-muted-foreground" />}
      query={query}
      onQueryChange={setQuery}
      placeholder="搜索任务标题、对话消息或看板记录（支持中文全文检索）…"
      listId="search-results-listbox"
      expanded={visibleHits.length > 0}
      activeDescendant={visibleHits.length > 0 ? `search-hit-${activeIndex}` : undefined}
      itemCount={visibleHits.length}
      onStep={(d) => setActiveIndex((p) => (p + d + visibleHits.length) % visibleHits.length)}
      onConfirm={() => {
        if (visibleHits[activeIndex]) selectHit(visibleHits[activeIndex]!);
      }}
    >
      <div className="max-h-[380px] overflow-y-auto p-2">
        {!query.trim() ? (
          <EmptyState>输入关键词以检索任务与共享看板消息</EmptyState>
        ) : searching ? (
          <EmptyState>检索中…</EmptyState>
        ) : hits.length === 0 ? (
          <EmptyState>未找到包含「{query}」的记录</EmptyState>
        ) : (
          <div id="search-results-listbox" className="space-y-1" role="listbox" aria-label="搜索结果">
            {hits.map((hit, idx) => (
              <button
                key={`${hit.taskId}-${hit.seq ?? 'title'}-${idx}`}
                ref={(el) => {
                  optionRefs.current[idx] = el;
                }}
                id={`search-hit-${idx}`}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => selectHit(hit)}
                className={`w-full cursor-pointer space-y-0.5 rounded-xl px-3 py-2.5 text-left transition-colors ${idx === activeIndex ? 'bg-accent' : 'hover:bg-accent'}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-ui font-medium text-foreground">{hit.title}</span>
                  {hit.seq !== null && (
                    <Badge variant="info" className="shrink-0 rounded-sm font-mono">
                      <Hash className="size-2.5" />
                      {hit.seq}
                    </Badge>
                  )}
                </div>
                <div className="line-clamp-2 text-xs text-muted-foreground">
                  <MarkdownContent content={hit.snippet} inline interactiveLinks={false} />
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </QuickModal>
  );
}
