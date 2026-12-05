import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, SquareTerminal, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import type { TerminalSession } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { terminalDrawer, useTerminalDrawerOpen } from '../lib/terminalDrawer';

/** Exited tabs kept per task; mirrors the kernel's retention so the two lists stay in step. */
const MAX_EXITED_TABS = 4;
const CHAR_W = 7.8;
const LINE_H = 17;

interface TermView {
  session: TerminalSession;
  term: Terminal;
  fit: FitAddon;
  /** Output that arrived while the replay history was still loading. */
  queue: string[] | null;
  opened: boolean;
  disposed: boolean;
}

/** Bottom drawer with one xterm.js tab per terminal of the active task. Sessions live in the kernel, so they survive hiding the drawer. */
export function TerminalDrawer() {
  const open = useTerminalDrawerOpen();
  const { pushNotice } = useSwarmActions();
  const { client, snapshot } = useShallowSwarm((s) => ({ client: s.client, snapshot: s.snapshot }));
  const taskId = snapshot?.task.id ?? null;
  const hasProject = Boolean(snapshot?.task.projectDir);

  const views = useRef(new Map<string, TermView>());
  const hosts = useRef(new Map<string, HTMLDivElement>());
  const areaRef = useRef<HTMLDivElement>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [, bump] = useState(0);
  const [seatChoice, setSeatChoice] = useState('');

  const dispose = useCallback((id: string) => {
    const v = views.current.get(id);
    if (!v) return;
    v.disposed = true;
    v.term.dispose();
    views.current.delete(id);
    hosts.current.delete(id);
  }, []);

  const adopt = useCallback((session: TerminalSession): TermView => {
    const term = new Terminal({
      cursorBlink: true, scrollback: 5000, fontSize: 12.5, lineHeight: 1.15,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: { background: '#0b0b0c', foreground: '#e5e5e5' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    const view: TermView = { session, term, fit, queue: null, opened: false, disposed: false };
    views.current.set(session.id, view);
    return view;
  }, []);

  // Wire user input / size changes of a terminal to the kernel. Created once per view.
  const bind = useCallback((view: TermView) => {
    if (!client) return;
    const id = view.session.id;
    view.term.onData((data) => { void client.call('terminal/write', { terminalId: id, data }).catch(() => undefined); });
    view.term.onResize(({ cols, rows }) => { void client.call('terminal/resize', { terminalId: id, cols, rows }).catch(() => undefined); });
  }, [client]);

  useEffect(() => {
    if (!client || !taskId) return;
    const offOut = client.on('terminal/output', ({ terminalId, data }) => {
      const v = views.current.get(terminalId);
      if (!v) return;
      if (v.queue) v.queue.push(data); else v.term.write(data);
    });
    const offExit = client.on('terminal/exit', ({ terminalId, exitCode }) => {
      const v = views.current.get(terminalId);
      if (!v) return;
      v.session = { ...v.session, exited: true, exitCode };
      v.term.write(`\r\n\x1b[2m[进程已退出${exitCode === null ? '' : `，退出码 ${exitCode}`}]\x1b[0m\r\n`);
      setOrder((o) => {
        const dead = o.filter((id) => views.current.get(id)?.session.exited);
        const drop = new Set(dead.slice(0, Math.max(0, dead.length - MAX_EXITED_TABS)));
        drop.forEach(dispose);
        return drop.size ? o.filter((id) => !drop.has(id)) : o;
      });
      bump((n) => n + 1);
    });
    let cancelled = false;
    for (const id of [...views.current.keys()]) dispose(id);
    setOrder([]); setActiveId(null);
    void (async () => {
      try {
        const sessions = await client.call('terminal/list', { taskId });
        for (const s of sessions) {
          if (cancelled) return;
          const v = adopt(s);
          bind(v);
          v.queue = [];
          const { data } = await client.call('terminal/history', { terminalId: s.id });
          if (v.disposed) continue;
          if (data) v.term.write(data);
          for (const q of v.queue) v.term.write(q);
          v.queue = null;
        }
        if (cancelled) return;
        setOrder(sessions.map((s) => s.id));
        setActiveId(sessions[0]?.id ?? null);
      } catch { /* kernel without terminal support: drawer just stays empty */ }
    })();
    return () => { cancelled = true; offOut(); offExit(); };
  }, [client, taskId, adopt, bind, dispose]);

  useEffect(() => () => { for (const id of [...views.current.keys()]) dispose(id); }, [dispose]);

  const estimateSize = () => {
    const el = areaRef.current;
    if (!el || !el.clientWidth) return { cols: 100, rows: 14 };
    return { cols: Math.max(20, Math.floor(el.clientWidth / CHAR_W) - 1), rows: Math.max(5, Math.floor(el.clientHeight / LINE_H)) };
  };

  const create = async () => {
    if (!client || !taskId) return;
    try {
      const session = await client.call('terminal/open', { taskId, seatId: (seatChoice || null) as never, ...estimateSize() });
      bind(adopt(session));
      setOrder((o) => [...o, session.id]);
      setActiveId(session.id);
    } catch (err) {
      pushNotice('error', `打开终端失败：${err instanceof Error ? err.message : String(err)}`, taskId);
    }
  };

  const close = async (id: string) => {
    if (!client) return;
    try { await client.call('terminal/close', { terminalId: id }); } catch { /* already gone */ }
    dispose(id);
    setOrder((o) => o.filter((x) => x !== id));
    setActiveId((cur) => (cur === id ? order.find((x) => x !== id) ?? null : cur));
  };

  // Mount xterm into its host once the host exists, and keep the active terminal fitted + focused.
  useEffect(() => {
    if (!open) return;
    for (const id of order) {
      const v = views.current.get(id);
      const host = hosts.current.get(id);
      if (v && host && !v.opened) { v.term.open(host); v.opened = true; }
    }
    const active = activeId ? views.current.get(activeId) : null;
    if (active?.opened) { try { active.fit.fit(); } catch { /* host not laid out yet */ } active.term.focus(); }
  }, [open, order, activeId]);

  useEffect(() => {
    const el = areaRef.current;
    if (!open || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const v = activeId ? views.current.get(activeId) : null;
      if (v?.opened) { try { v.fit.fit(); } catch { /* hidden */ } }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, activeId]);

  const seatOptions = useMemo(
    () => (snapshot?.seats ?? []).filter((s) => s.role === 'member' && s.lifecycle === 'active' && snapshot?.worktrees.some((w) => w.seatId === s.id)),
    [snapshot],
  );

  // Collapsing only hides the drawer: unmounting would orphan the xterm instances' DOM hosts while the views stay alive.
  if (!taskId) return null;
  return (
    <section data-testid="terminal-drawer" aria-label="内置终端" hidden={!open} className={cn('h-[300px] shrink-0 flex-col border-t border-border bg-background', open && 'flex')}>
      <div className="flex items-center gap-1 border-b border-border px-2 py-1 text-xs">
        <SquareTerminal className="size-3.5 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {order.map((id, i) => {
            const t = views.current.get(id);
            if (!t) return null;
            const seat = snapshot?.seats.find((s) => s.id === t.session.seatId);
            return (
              <span key={id} className={cn('inline-flex items-center gap-1 rounded-md px-2 py-0.5', id === activeId ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent/60')}>
                <button type="button" data-testid={`terminal-tab-${id}`} onClick={() => setActiveId(id)} title={t.session.cwd} className="cursor-pointer">
                  {seat ? `${seat.handle}` : '主工作区'} #{i + 1}{t.session.exited ? '（已退出）' : ''}
                </button>
                <button type="button" aria-label="关闭终端" data-testid={`terminal-close-${id}`} onClick={() => void close(id)} className="cursor-pointer opacity-70 hover:opacity-100"><X className="size-3" /></button>
              </span>
            );
          })}
        </div>
        {seatOptions.length > 0 && (
          <select aria-label="终端工作树" data-testid="terminal-cwd-select" value={seatChoice} onChange={(e) => setSeatChoice(e.target.value)} className="h-6 rounded-md border border-border bg-background px-1 text-xs">
            <option value="">主工作区</option>
            {seatOptions.map((s) => <option key={s.id} value={s.id}>{s.handle} 的工作树</option>)}
          </select>
        )}
        <Button type="button" variant="ghost" size="sm" data-testid="terminal-new-btn" disabled={!hasProject} title={hasProject ? '新建终端' : '纯对话任务没有项目目录'} onClick={() => void create()} className="h-6 px-2 text-xs"><Plus className="size-3" />新建</Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="收起终端" onClick={() => terminalDrawer.set(false)} className="size-6"><X className="size-3.5" /></Button>
      </div>
      <div ref={areaRef} className="relative min-h-0 flex-1 bg-[#0b0b0c] p-1.5">
        {order.map((id) => (
          <div
            key={id}
            data-testid={id === activeId ? 'terminal-output' : undefined}
            ref={(el) => { if (el) hosts.current.set(id, el); else hosts.current.delete(id); }}
            className={cn('h-full w-full', id === activeId ? 'block' : 'hidden')}
          />
        ))}
        {order.length === 0 && (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {hasProject ? '点击右上角“新建”打开终端；终端由内核管理，收起抽屉不会中断进程。' : '这是纯对话任务，没有项目目录可开终端。'}
          </div>
        )}
      </div>
    </section>
  );
}
