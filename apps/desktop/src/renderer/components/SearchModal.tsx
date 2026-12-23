import { useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { SearchHit, TaskSummary } from '@swarmide/shared';
import { EmptyState, SectionLabel } from '@/components/ui';
import { cn } from '@/lib/utils';
import { formatRelativeTime } from '../lib/metricsFormat';
import { useSwarmActions, useSwarmControllers } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { MarkdownContent } from './MarkdownContent';
import { QuickModal } from './QuickModal';

const MAX_RECENT = 6;
type Item = { kind: 'hit'; hit: SearchHit } | { kind: 'task'; task: TaskSummary };

/** Hits of one task belong together, in the order the search ranked them. */
function groupByTask(hits: readonly SearchHit[]) {
  const map = new Map<string, { taskId: string; title: string; hits: SearchHit[] }>();
  for (const hit of hits) {
    const group = map.get(hit.taskId) ?? { taskId: hit.taskId, title: hit.title, hits: [] };
    group.hits.push(hit);
    map.set(hit.taskId, group);
  }
  return [...map.values()];
}

export function SearchModal() {
  const { setSearchOpen, jumpToSeq, selectTask, setPrimaryNav } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client, searchOpen, tasks } = useShallowSwarm((s) => ({ client: s.client, searchOpen: s.searchOpen, tasks: s.tasks }));
  const recent = useMemo(() => [...tasks].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_RECENT), [tasks]);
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
    optionRefs.current[activeIndex]?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);

  const searchedFor = query.trim();
  const groups = useMemo(() => groupByTask(hits), [hits]);
  // One flat list drives the keyboard: hits in the order they are drawn, or recent tasks before anything is typed.
  const items: Item[] = searchedFor
    ? searching
      ? []
      : groups.flatMap((g) => g.hits.map((hit) => ({ kind: 'hit' as const, hit })))
    : recent.map((task) => ({ kind: 'task' as const, task }));

  const choose = (item: Item | undefined) => {
    if (!item) return;
    setSearchOpen(false);
    if (item.kind === 'hit') void jumpToSeq(item.hit.taskId, item.hit.seq, 'chat');
    else {
      setPrimaryNav('task');
      void selectTask(item.task.id);
    }
  };
  const optionProps = (idx: number) => ({
    ref: (el: HTMLButtonElement | null) => {
      optionRefs.current[idx] = el;
    },
    id: `search-hit-${idx}`,
    type: 'button' as const,
    role: 'option',
    'aria-selected': idx === activeIndex,
    onMouseMove: () => setActiveIndex(idx),
    onClick: () => choose(items[idx]),
    className: cn('w-full cursor-pointer rounded-lg px-3 py-2 text-left text-ui transition-colors', idx === activeIndex && 'bg-accent'),
  });
  let next = 0;

  return (
    <QuickModal
      open={searchOpen}
      onOpenChange={setSearchOpen}
      title="全局搜索"
      description="搜索任务标题、对话消息或看板记录"
      icon={<Search className="size-4 shrink-0 text-muted-foreground" />}
      query={query}
      onQueryChange={setQuery}
      placeholder="搜索任务标题和消息"
      listId="search-results-listbox"
      expanded={items.length > 0}
      activeDescendant={items.length > 0 ? `search-hit-${activeIndex}` : undefined}
      itemCount={items.length}
      onStep={(d) => setActiveIndex((p) => (p + d + items.length) % items.length)}
      onConfirm={() => choose(items[activeIndex])}
    >
      <div className="max-h-[420px] overflow-y-auto p-2">
        {searchedFor && searching ? (
          <EmptyState>检索中…</EmptyState>
        ) : searchedFor && hits.length === 0 ? (
          <EmptyState>未找到包含「{query}」的记录</EmptyState>
        ) : items.length === 0 ? (
          <EmptyState>还没有任务</EmptyState>
        ) : !searchedFor ? (
          <div id="search-results-listbox" role="listbox" aria-label="最近的任务">
            <SectionLabel className="px-3 py-1.5">最近的任务</SectionLabel>
            {recent.map((task, idx) => (
              <button key={task.id} {...optionProps(idx)}>
                <span className="flex items-center gap-3">
                  <span className="min-w-0 flex-1 truncate">{task.title}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{formatRelativeTime(task.updatedAt)}</span>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div id="search-results-listbox" className="space-y-2" role="listbox" aria-label="搜索结果">
            {groups.map((g) => (
              <div key={g.taskId} role="group" aria-label={g.title}>
                <SectionLabel className="truncate px-3 py-1.5">{g.title}</SectionLabel>
                {g.hits.map((hit) => {
                  const idx = next++;
                  return (
                    <button key={`${hit.seq ?? 'title'}-${idx}`} {...optionProps(idx)}>
                      <span className="line-clamp-2">
                        {hit.seq === null ? '打开任务' : <MarkdownContent content={hit.snippet} inline interactiveLinks={false} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </div>
    </QuickModal>
  );
}
