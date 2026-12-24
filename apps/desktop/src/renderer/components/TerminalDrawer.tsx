import { useAppliedTheme } from '../lib/theme';
import { useDraftBook } from './composer/drafts';
import { transferFiles } from './composer/clipboard';
import { safeLocalStorage } from '../lib/utils';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Plus, SquareTerminal, X } from '@/lib/icons';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import '@xterm/xterm/css/xterm.css';
import type { TerminalSession } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { cn } from '@/lib/utils';
import { useSwarmActions, useSwarmControllers } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { terminalDrawer, unseenTerminalChunk, useTerminalDrawerOpen, type TerminalChunk } from '../lib/terminalDrawer';
import { showFileContextMenu } from '../lib/localFileOpener';
import { openWebLink } from '../lib/webLinkOpener';
import { liveIntegrationWorktree } from '../lib/workspaceRoots';
import { errorMessage } from './shared';

/** Exited tabs kept per task; mirrors the kernel's retention so the two lists stay in step. */
const MAX_EXITED_TABS = 4;
const CHAR_W = 7.8;
const LINE_H = 17;

/** The link under the pointer in any terminal, for its context menu. */
let hoveredLink: string | null = null;
const hoverLink = (_event: MouseEvent, uri: string) => {
  hoveredLink = uri;
};
const leaveLink = () => {
  hoveredLink = null;
};

interface TermView {
  session: TerminalSession;
  term: Terminal;
  fit: FitAddon;
  /** Output (and local notices, `raw`) that arrived while the replay history was still loading. */
  queue: QueuedChunk[] | null;
  /** Kernel character offset already written to xterm (null until a history snapshot with offsets landed). */
  cursor: number | null;
  opened: boolean;
  disposed: boolean;
}

type QueuedChunk = TerminalChunk & { raw?: boolean };

/** Bottom drawer with one xterm.js tab per terminal of the active task. Sessions live in the kernel, so they survive hiding the drawer. */
export function TerminalDrawer() {
  const open = useTerminalDrawerOpen();
  const book = useDraftBook();
  const theme = useAppliedTheme();
  const [height, setHeight] = useState(() => Number(safeLocalStorage()?.getItem('terminal.height')) || 300);
  const drag = useRef<{ y: number; h: number } | null>(null);
  const { pushNotice } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client, snapshot } = useShallowSwarm((s) => ({ client: s.client, snapshot: s.snapshot }));
  const taskId = snapshot?.task.id ?? null;
  const hasProject = Boolean(snapshot?.task.projectDir);
  const liveIntegration = useMemo(() => liveIntegrationWorktree(snapshot), [snapshot]);
  const isIsolatedMissing = Boolean(snapshot?.task.isolatedWorktree && !liveIntegration && snapshot.task.status !== 'completed');
  const defaultTerminalLabel = snapshot?.task.isolatedWorktree && liveIntegration ? '独立工作树' : '主工作区';

  const views = useRef(new Map<string, TermView>());
  const hosts = useRef(new Map<string, HTMLDivElement>());
  const areaRef = useRef<HTMLDivElement>(null);
  const [order, setOrder] = useState<string[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [, bump] = useState(0);
  const [seatChoice, setSeatChoice] = useState('');
  /** Bumped whenever the (client, task) scope changes or the drawer unmounts, so late `terminal/list`/`terminal/open` replies are dropped. */
  const scopeEpoch = useRef(0);
  /** Bumped when the drawer is collapsed: an `open` reply landing while hidden is dropped and re-attached by the resync on reopen. */
  const shownEpoch = useRef(0);

  const active = activeId ? views.current.get(activeId)?.term : null;
  useEffect(() => {
    for (const v of views.current.values())
      v.term.options.theme =
        theme === 'dark'
          ? { background: '#0b0b0c', foreground: '#e5e5e5' }
          : { background: '#ffffff', foreground: '#222222', cursor: '#222222', selectionBackground: '#c7defa' };
  }, [theme, order]);
  const dispose = useCallback((id: string) => {
    const v = views.current.get(id);
    if (!v) return;
    v.disposed = true;
    leaveLink();
    v.term.dispose();
    views.current.delete(id);
    hosts.current.delete(id);
  }, []);

  const adopt = useCallback((session: TerminalSession): TermView => {
    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontSize: 12.5,
      lineHeight: 1.15,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      theme: { background: '#0b0b0c', foreground: '#e5e5e5' },
      // Links a program marks explicitly (OSC 8); xterm only passes http(s) here.
      linkHandler: { activate: (_event, uri) => openWebLink(uri), hover: hoverLink, leave: leaveLink },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon((_event, uri) => openWebLink(uri), { hover: hoverLink, leave: leaveLink }));
    const view: TermView = { session, term, fit, queue: [], cursor: null, opened: false, disposed: false };
    views.current.set(session.id, view);
    return view;
  }, []);

  const feed = useCallback((v: TermView, chunk: QueuedChunk) => {
    if (v.queue) {
      v.queue.push(chunk);
      return;
    }
    if (chunk.raw) {
      v.term.write(chunk.data);
      return;
    }
    const next = unseenTerminalChunk(v.cursor, chunk);
    v.cursor = next.cursor;
    if (next.data) v.term.write(next.data);
  }, []);

  // Wire user input / size changes of a terminal to the kernel. Created once per view.
  const bind = useCallback(
    (view: TermView) => {
      if (!client) return;
      const id = view.session.id;
      view.term.onSelectionChange(() => bump((i) => i + 1));
      view.term.onData((data) => {
        void ctl.terminal.write({ terminalId: id, data }).catch(() => undefined);
      });
      view.term.onResize(({ cols, rows }) => {
        void ctl.terminal.resize({ terminalId: id, cols, rows }).catch(() => undefined);
      });
    },
    [client, ctl],
  );

  /**
   * One snapshot path for new and re-attached terminals: live output queues (adopt starts with a queue)
   * until the history snapshot is written, then the cursor drops already-replayed characters.
   */
  const loadHistory = useCallback(
    async (v: TermView) => {
      if (!client) return;
      let history: { data: string; endOffset?: number } = { data: '' };
      try {
        history = await ctl.terminal.history({ terminalId: v.session.id });
      } catch {
        /* replay what streams live */
      }
      if (v.disposed) return;
      if (history.data) v.term.write(history.data);
      v.cursor = history.endOffset ?? null;
      const queued = v.queue ?? [];
      v.queue = null;
      for (const chunk of queued) feed(v, chunk);
    },
    [client, ctl, feed],
  );

  /** Attaches every kernel session of the task that is not shown yet (initial load and reopen resync). */
  const syncSessions = async () => {
    if (!client || !taskId) return;
    const epoch = scopeEpoch.current;
    try {
      const sessions = await ctl.terminal.list({ taskId });
      if (epoch !== scopeEpoch.current) return;
      const fresh = sessions
        .filter((s) => !views.current.has(s.id))
        .map((s) => {
          const v = adopt(s);
          bind(v);
          return v;
        });
      if (fresh.length === 0) return;
      setOrder((o) => [...o, ...fresh.map((v) => v.session.id).filter((id) => !o.includes(id))]);
      setActiveId((cur) => cur ?? fresh[0]!.session.id);
      await Promise.all(fresh.map(loadHistory));
    } catch {
      /* kernel without terminal support: drawer just stays empty */
    }
  };
  const syncRef = useRef(syncSessions);
  syncRef.current = syncSessions;

  useEffect(() => {
    if (!client || !taskId) return;
    const offOut = ctl.terminal.onOutput(({ terminalId, data, offset, endOffset }) => {
      const v = views.current.get(terminalId);
      if (v) feed(v, { data, offset, endOffset });
    });
    const offExit = ctl.terminal.onExit(({ terminalId, exitCode }) => {
      const v = views.current.get(terminalId);
      if (!v) return;
      v.session = { ...v.session, exited: true, exitCode };
      // Queued behind any output still waiting on the history snapshot, so the notice lands last.
      feed(v, { data: `\r\n\x1b[2m[进程已退出${exitCode === null ? '' : `，退出码 ${exitCode}`}]\x1b[0m\r\n`, raw: true });
      setOrder((o) => {
        const dead = o.filter((id) => views.current.get(id)?.session.exited);
        const drop = new Set(dead.slice(0, Math.max(0, dead.length - MAX_EXITED_TABS)));
        drop.forEach(dispose);
        return drop.size ? o.filter((id) => !drop.has(id)) : o;
      });
      bump((n) => n + 1);
    });
    for (const id of [...views.current.keys()]) dispose(id);
    setOrder([]);
    setActiveId(null);
    void syncRef.current();
    return () => {
      scopeEpoch.current++;
      offOut();
      offExit();
    };
  }, [client, ctl, taskId, dispose, feed]);

  // Collapsing invalidates in-flight `terminal/open` replies; reopening re-lists so such sessions are attached here.
  const wasOpen = useRef(open);
  useEffect(() => {
    if (open && !wasOpen.current) void syncRef.current();
    wasOpen.current = open;
    if (open)
      return () => {
        shownEpoch.current++;
      };
  }, [open]);

  useEffect(
    () => () => {
      scopeEpoch.current++;
      for (const id of [...views.current.keys()]) dispose(id);
    },
    [dispose],
  );

  const estimateSize = () => {
    const el = areaRef.current;
    if (!el || !el.clientWidth) return { cols: 100, rows: 14 };
    return { cols: Math.max(20, Math.floor(el.clientWidth / CHAR_W) - 1), rows: Math.max(5, Math.floor(el.clientHeight / LINE_H)) };
  };

  const create = async () => {
    if (!client || !taskId) return;
    const epoch = scopeEpoch.current;
    const shown = shownEpoch.current;
    try {
      const session = await ctl.terminal.open({ taskId, seatId: (seatChoice || null) as never, ...estimateSize() });
      // Task switched, drawer collapsed or unmounted meanwhile: the kernel keeps the session under its own task
      // and the next `terminal/list` (task re-entry or drawer reopen) attaches it; mounting it now could leak it into another task.
      if (epoch !== scopeEpoch.current || shown !== shownEpoch.current || views.current.has(session.id)) return;
      const v = adopt(session);
      bind(v);
      setOrder((o) => [...o, session.id]);
      setActiveId(session.id);
      await loadHistory(v);
    } catch (err) {
      if (epoch === scopeEpoch.current) pushNotice('error', `打开终端失败：${errorMessage(err)}`, taskId);
    }
  };

  const close = async (id: string) => {
    if (!client) return;
    try {
      await ctl.terminal.close({ terminalId: id });
    } catch {
      /* already gone */
    }
    dispose(id);
    setOrder((o) => o.filter((x) => x !== id));
    setActiveId((cur) => (cur === id ? (order.find((x) => x !== id) ?? null) : cur));
  };

  const fitActive = useCallback(
    (focus = false) => {
      const v = activeId ? views.current.get(activeId) : null;
      if (!v?.opened) return;
      try {
        v.fit.fit();
      } catch {
        /* hidden or not laid out yet */
      }
      if (focus) v.term.focus();
    },
    [activeId],
  );

  // Mount xterm into its host once the host exists, and keep the active terminal fitted + focused.
  useEffect(() => {
    if (!open) return;
    for (const id of order) {
      const v = views.current.get(id);
      const host = hosts.current.get(id);
      if (v && host && !v.opened) {
        v.term.open(host);
        v.opened = true;
      }
    }
    fitActive(true);
  }, [open, order, fitActive]);

  useEffect(() => {
    const el = areaRef.current;
    if (!open || !el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => fitActive());
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, fitActive]);

  const seatOptions = useMemo(
    () =>
      (snapshot?.seats ?? []).filter(
        (s) => s.role === 'member' && s.lifecycle === 'active' && snapshot?.worktrees.some((w) => w.seatId === s.id),
      ),
    [snapshot],
  );

  // Collapsing only hides the drawer: unmounting would orphan the xterm instances' DOM hosts while the views stay alive.
  if (!taskId) return null;
  return (
    <section
      data-testid="terminal-drawer"
      aria-label="内置终端"
      hidden={!open}
      style={{ height, maxHeight: '75vh' }}
      className={cn('relative shrink-0 flex-col border-t border-border bg-background', open && 'flex')}
    >
      <div
        role="separator"
        aria-label="调整终端高度"
        className="absolute inset-x-0 -top-1 z-10 h-2 cursor-row-resize touch-none"
        onPointerDown={(e) => {
          drag.current = { h: e.currentTarget.parentElement?.offsetHeight || height, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          if (drag.current)
            setHeight(Math.round(Math.max(140, Math.min(window.innerHeight * 0.75, drag.current.h + drag.current.y - e.clientY))));
        }}
        onLostPointerCapture={() => {
          drag.current = null;
          safeLocalStorage()?.setItem('terminal.height', String(height));
        }}
      />
      <div className="flex h-10 items-center gap-1 px-2.5 text-ui">
        <SquareTerminal className="size-3.5 text-muted-foreground" />
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
          {order.map((id, i) => {
            const t = views.current.get(id);
            if (!t) return null;
            const seat = snapshot?.seats.find((s) => s.id === t.session.seatId);
            return (
              <span
                key={id}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md px-2 py-0.5',
                  id === activeId ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-accent',
                )}
              >
                <button
                  type="button"
                  data-testid={`terminal-tab-${id}`}
                  onClick={() => setActiveId(id)}
                  title={t.session.cwd}
                  className="cursor-pointer"
                >
                  {seat
                    ? `${seat.handle}`
                    : liveIntegration && t.session.cwd === liveIntegration.path && snapshot?.task.isolatedWorktree
                      ? '独立工作树'
                      : '主工作区'}{' '}
                  #{i + 1}
                  {t.session.exited ? '（已退出）' : ''}
                </button>
                <button
                  type="button"
                  aria-label="关闭终端"
                  data-testid={`terminal-close-${id}`}
                  onClick={() => void close(id)}
                  className="cursor-pointer opacity-70 hover:opacity-100"
                >
                  <X className="size-3" />
                </button>
              </span>
            );
          })}
        </div>
        {active?.hasSelection() && (
          <Button
            size="sm"
            variant="ghost"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              const text = active.getSelection();
              if (text) {
                book.append(taskId, { text });
                pushNotice('info', '已加入输入框', taskId);
              }
            }}
          >
            加入输入框
          </Button>
        )}
        {seatOptions.length > 0 && (
          <select
            aria-label="终端工作树"
            data-testid="terminal-cwd-select"
            value={seatChoice}
            onChange={(e) => setSeatChoice(e.target.value)}
            className="h-7 cursor-pointer rounded-md border-0 bg-transparent px-1.5 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <option value="">{defaultTerminalLabel}</option>
            {seatOptions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.handle} 的工作树
              </option>
            ))}
          </select>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="terminal-new-btn"
          disabled={!hasProject || (!seatChoice && isIsolatedMissing)}
          title={!hasProject ? '纯对话任务没有项目目录' : !seatChoice && isIsolatedMissing ? '独立工作树当前不可用' : '新建终端'}
          onClick={() => void create()}
          className="h-7 px-2 text-xs"
        >
          <Plus className="size-3" />
          新建
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="收起终端"
          onClick={() => terminalDrawer.set(false)}
          className="size-6"
        >
          <X className="size-3.5" />
        </Button>
      </div>
      <div
        ref={areaRef}
        onContextMenuCapture={(e) => hoveredLink && showFileContextMenu(e, { url: hoveredLink })}
        onKeyDownCapture={(e) => {
          if (active && e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.key.toLowerCase() === 'k' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            active.clear();
          }
        }}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const files = transferFiles(e.dataTransfer);
          if (!active || !files.length) return;
          if (files.some((f) => !f.path)) {
            pushNotice('warn', '无法获取文件路径', taskId);
            return;
          }
          active.paste(files.map((f) => shellPath(f.path!)).join(' '));
          active.focus();
        }}
        className="relative mx-2 mb-2 min-h-0 flex-1 overflow-hidden rounded-xl bg-white dark:bg-[#0b0b0c] p-2"
      >
        {order.map((id) => (
          <div
            key={id}
            data-testid={id === activeId ? 'terminal-output' : undefined}
            ref={(el) => {
              if (el) hosts.current.set(id, el);
              else hosts.current.delete(id);
            }}
            className={cn('h-full w-full', id === activeId ? 'block' : 'hidden')}
          />
        ))}
        {order.length === 0 && (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {hasProject ? '还没有终端，点右上角「新建」。收起后命令会继续运行。' : '这是纯对话任务，没有项目目录可开终端。'}
          </div>
        )}
      </div>
    </section>
  );
}

// ANSI-C quoting keeps control characters (especially newline) out of terminal input.
function shellPath(path: string) {
  return (
    "$'" +
    path.replace(/[\\'\x00-\x1f\x7f]/g, (c) =>
      c === "'" || c === '\\' ? '\\' + c : '\\x' + c.charCodeAt(0).toString(16).padStart(2, '0'),
    ) +
    "'"
  );
}
