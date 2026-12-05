import { useEffect, useMemo, useRef, useState } from 'react';
import { Command as CommandIcon } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input } from '@/components/ui';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { COMMAND_DEFS, formatCombo } from '../lib/keybindings';
import { useBindings } from '../lib/useKeybindings';
import { useAppCommands } from '../lib/useAppCommands';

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
  let ti = 0, score = 0, streak = 0;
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
  const { paletteOpen, tasks, snapshot, activeTaskId } = useShallowSwarm((s) => ({
    paletteOpen: s.paletteOpen, tasks: s.tasks, snapshot: s.snapshot, activeTaskId: s.activeTaskId,
  }));
  const bindings = useBindings();
  const { run } = useAppCommands();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const composingRef = useRef(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  useEffect(() => { if (!paletteOpen) { setQuery(''); setActive(0); composingRef.current = false; } }, [paletteOpen]);

  const items = useMemo<PaletteItem[]>(() => {
    const close = () => setPaletteOpen(false);
    const cmds: PaletteItem[] = COMMAND_DEFS.filter((d) => d.id !== 'palette.open').map((d) => ({
      key: `cmd:${d.id}`, group: '命令', title: d.title, hint: bindings[d.id] ? formatCombo(bindings[d.id], isMac) : undefined,
      run: () => { close(); run(d.id); },
    }));
    const taskItems: PaletteItem[] = tasks.filter((t) => t.id !== activeTaskId).map((t) => ({
      key: `task:${t.id}`, group: '任务', title: t.title || '未命名任务', hint: t.projectDir?.split('/').pop() ?? undefined,
      run: () => { close(); setPrimaryNav('task'); void selectTask(t.id); },
    }));
    const seatItems: PaletteItem[] = (snapshot?.seats ?? []).filter((s) => s.lifecycle === 'active').map((s) => ({
      key: `seat:${s.id}`, group: '成员', title: `@${s.handle}`, hint: s.role === 'lead' ? '主控' : '成员',
      run: () => { close(); setPrimaryNav('task'); setCenterTab('chat'); setFocusSeatId(s.id); setDrawerSeatId(s.id); },
    }));
    return [...cmds, ...seatItems, ...taskItems];
  }, [bindings, isMac, tasks, snapshot, activeTaskId, run, setPaletteOpen, setPrimaryNav, selectTask, setCenterTab, setFocusSeatId, setDrawerSeatId]);

  const visible = useMemo(() => rankItems(items, query).slice(0, 50), [items, query]);
  useEffect(() => { setActive(0); }, [query]);
  useEffect(() => {
    (listRef.current?.querySelector(`[data-index="${active}"]`) as HTMLElement | null)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  return (
    <Dialog open={paletteOpen} onOpenChange={setPaletteOpen}>
      <DialogContent aria-label="命令面板" aria-labelledby={undefined} className="top-[14vh] translate-y-0 gap-0 overflow-hidden p-0 sm:max-w-[560px]">
        <DialogHeader className="sr-only">
          <DialogTitle>命令面板</DialogTitle>
          <DialogDescription>搜索并执行命令、切换任务、跳转成员</DialogDescription>
        </DialogHeader>
        <div className="flex items-center gap-2.5 border-b border-border px-4 py-3 pr-11">
          <CommandIcon className="size-4 shrink-0 text-muted-foreground" />
          <Input
            autoFocus role="combobox" aria-expanded aria-controls="command-palette-list"
            aria-activedescendant={visible[active] ? `palette-item-${active}` : undefined}
            value={query} onChange={(e) => setQuery(e.target.value)}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }}
            onKeyDown={(e) => {
              if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (visible.length > 0) setActive((p) => (p + (e.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length);
              } else if (e.key === 'Enter' && visible[active]) { e.preventDefault(); visible[active]!.run(); }
            }}
            placeholder="输入命令、任务名或成员名…"
            className="h-auto border-0 bg-transparent px-0 py-0 text-sm shadow-none focus-visible:ring-0"
          />
        </div>
        <div ref={listRef} id="command-palette-list" role="listbox" className="max-h-[380px] overflow-y-auto p-2">
          {visible.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted-foreground">没有匹配「{query}」的命令、任务或成员</div>
          ) : visible.map((it, i) => (
            <button
              key={it.key} id={`palette-item-${i}`} data-index={i} role="option" aria-selected={i === active} type="button"
              onMouseMove={() => setActive(i)} onClick={it.run}
              className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-ui ${i === active ? 'bg-accent text-accent-foreground' : 'text-foreground'}`}
            >
              <span className="w-8 shrink-0 text-2xs text-muted-foreground">{it.group}</span>
              <span className="min-w-0 flex-1 truncate">{it.title}</span>
              {it.hint && <span className="shrink-0 font-mono text-2xs text-muted-foreground">{it.hint}</span>}
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
