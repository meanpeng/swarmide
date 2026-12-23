import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, SectionLabel } from '@/components/ui';
import { Command as CommandIcon } from 'lucide-react';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { COMMAND_DEFS, formatCombo } from '../lib/keybindings';
import { useBindings } from '../lib/useKeybindings';
import { useAppCommands } from '../lib/useAppCommands';
import { isMacPlatform } from './shared';
import { QuickModal } from './QuickModal';

export interface PaletteItem {
  key: string;
  group: '命令' | '任务' | '成员';
  title: string;
  hint?: string;
  run: () => void;
}

/** 子序列模糊匹配：全部字符按序出现即命中；连续/靠前命中得分更高，未命中返回 -1。 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const t = text.toLowerCase();
  const idx = t.indexOf(q);
  if (idx >= 0) return 1000 - idx;
  let ti = 0,
    score = 0,
    streak = 0;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found < 0) return -1;
    streak = found === ti ? streak + 1 : 0;
    score += 10 + streak * 5 - Math.min(found - ti, 10);
    ti = found + 1;
  }
  return score;
}

export function rankItems(items: PaletteItem[], query: string): PaletteItem[] {
  if (!query.trim()) return items;
  return items
    .map((it) => ({ it, score: Math.max(fuzzyScore(query, it.title), fuzzyScore(query, `${it.group}${it.hint ?? ''}`) - 500) }))
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.it);
}

export function CommandPalette() {
  const { setPaletteOpen, selectTask, setFocusSeatId, setDrawerSeatId, setPrimaryNav, setCenterTab } = useSwarmActions();
  const { paletteOpen, tasks, seats, activeTaskId } = useShallowSwarm((s) => ({
    paletteOpen: s.paletteOpen,
    tasks: s.tasks,
    seats: s.snapshot?.seats,
    activeTaskId: s.activeTaskId,
  }));
  const bindings = useBindings();
  const { run } = useAppCommands();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const isMac = isMacPlatform();

  useEffect(() => {
    if (!paletteOpen) {
      setQuery('');
      setActive(0);
    }
  }, [paletteOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => setPaletteOpen(false);
    return [
      ...COMMAND_DEFS.filter((d) => d.id !== 'palette.open').map((d): PaletteItem => ({
        key: `cmd:${d.id}`,
        group: '命令',
        title: d.title,
        hint: bindings[d.id] ? formatCombo(bindings[d.id], isMac) : undefined,
        run: () => {
          close();
          run(d.id);
        },
      })),
      ...(seats ?? [])
        .filter((s) => s.lifecycle === 'active')
        .map((s): PaletteItem => ({
          key: `seat:${s.id}`,
          group: '成员',
          title: `@${s.handle}`,
          hint: s.role === 'lead' ? '主控' : '成员',
          run: () => {
            close();
            setPrimaryNav('task');
            setCenterTab('chat');
            setFocusSeatId(s.id);
            setDrawerSeatId(s.id);
          },
        })),
      ...tasks
        .filter((t) => t.id !== activeTaskId)
        .map((t): PaletteItem => ({
          key: `task:${t.id}`,
          group: '任务',
          title: t.title || '未命名任务',
          hint: t.projectDir?.split('/').pop() ?? undefined,
          run: () => {
            close();
            setPrimaryNav('task');
            void selectTask(t.id);
          },
        })),
    ];
  }, [
    bindings,
    isMac,
    tasks,
    seats,
    activeTaskId,
    run,
    setPaletteOpen,
    setPrimaryNav,
    selectTask,
    setCenterTab,
    setFocusSeatId,
    setDrawerSeatId,
  ]);

  const visible = useMemo(() => rankItems(items, query).slice(0, 50), [items, query]);
  useEffect(() => {
    setActive(0);
  }, [query]);
  useEffect(() => {
    (listRef.current?.querySelector(`[data-index="${active}"]`) as HTMLElement | null)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  return (
    <QuickModal
      open={paletteOpen}
      onOpenChange={setPaletteOpen}
      title="命令面板"
      description="搜索并执行命令、切换任务、跳转成员"
      icon={<CommandIcon className="size-4 shrink-0 text-muted-foreground" />}
      query={query}
      onQueryChange={setQuery}
      placeholder="输入命令、任务名或成员名…"
      listId="command-palette-list"
      expanded
      activeDescendant={visible[active] ? `palette-item-${active}` : undefined}
      itemCount={visible.length}
      onStep={(d) => setActive((p) => (p + d + visible.length) % visible.length)}
      onConfirm={() => visible[active]?.run()}
    >
      <div ref={listRef} id="command-palette-list" role="listbox" className="max-h-[380px] overflow-y-auto p-2">
        {visible.length === 0 ? (
          <EmptyState>没有匹配「{query}」的命令、任务或成员</EmptyState>
        ) : (
          visible.map((it, i) => (
            <Fragment key={it.key}>
              {!query.trim() && it.group !== visible[i - 1]?.group && <SectionLabel className="px-3 pt-2 pb-1.5">{it.group}</SectionLabel>}
              <button
                id={`palette-item-${i}`}
                data-index={i}
                role="option"
                aria-selected={i === active}
                type="button"
                onMouseMove={() => setActive(i)}
                onClick={it.run}
                className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-ui ${i === active ? 'bg-accent text-accent-foreground' : 'text-foreground'}`}
              >
                {query.trim() && <span className="w-8 shrink-0 text-xs text-muted-foreground">{it.group}</span>}
                <span className="min-w-0 flex-1 truncate">{it.title}</span>
                {it.hint && <span className="shrink-0 text-xs text-muted-foreground">{it.hint}</span>}
              </button>
            </Fragment>
          ))
        )}
      </div>
    </QuickModal>
  );
}
