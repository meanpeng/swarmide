import { useEffect, useRef } from 'react';
import { useSwarmActions } from '../store/SwarmContext';
import { openInBrowser, openInPreview } from '../lib/webLinkOpener';
import { hideFileContextMenu, openExternally, useFileContextMenu, type FileMenuTarget } from '../lib/localFileOpener';

/** 本地文件与网址的右键菜单：会话链接、时间线变更文件、文件树节点、终端链接共用。 */
export function FileContextMenu() {
  const menu = useFileContextMenu();
  const { pushNotice } = useSwarmActions();
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) hideFileContextMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hideFileContextMenu();
    };
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', hideFileContextMenu);
    window.addEventListener('resize', hideFileContextMenu);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', hideFileContextMenu);
      window.removeEventListener('resize', hideFileContextMenu);
    };
  }, [menu]);

  if (!menu) return null;
  const fail = (what: string, error?: string) => pushNotice('warn', `${what}失败${error ? `：${error}` : ''}`, null);
  const run = (fn: () => Promise<unknown> | void) => {
    hideFileContextMenu();
    void fn();
  };
  const copy = (text: string, what: string) =>
    run(async () => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        fail(what);
      }
    });
  const canReveal = Boolean(window.swarmDesktop?.revealInFolder);
  const canEditor = Boolean(window.swarmDesktop?.openFileAt);
  type Item = { id: string; label: string; disabled?: boolean; onSelect: () => void };
  const urlItems = (url: string): Item[] => [
    { id: 'open-preview', label: '在应用内预览', onSelect: () => run(() => openInPreview(url)) },
    { id: 'open-browser', label: '用系统浏览器打开', onSelect: () => run(() => openInBrowser(url)) },
    { id: 'copy-url', label: '复制网址', onSelect: () => copy(url, '复制网址') },
  ];
  const fileItems = (menu: FileMenuTarget): Item[] => [
    ...(menu.isDir
      ? []
      : [
          {
            id: 'open-editor',
            label: '用编辑器打开',
            disabled: !canEditor,
            onSelect: () =>
              run(async () => {
                const r = await openExternally(menu.path, menu.line);
                if (!r.ok) fail('用编辑器打开', r.error);
              }),
          },
        ]),
    {
      id: 'reveal',
      label: '在访达中显示',
      disabled: !canReveal,
      onSelect: () =>
        run(async () => {
          const r = await window.swarmDesktop?.revealInFolder?.(menu.path);
          if (r && !r.ok) fail('在访达中显示', r.error);
        }),
    },
    {
      id: 'copy-path',
      label: '复制路径',
      onSelect: () => copy(menu.path, '复制路径'),
    },
  ];
  const items = 'url' in menu ? urlItems(menu.url) : fileItems(menu);
  const left = Math.min(menu.x, window.innerWidth - 180);
  const top = Math.min(menu.y, window.innerHeight - items.length * 32 - 12);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label={'url' in menu ? '链接操作' : '文件操作'}
      data-testid="file-context-menu"
      style={{ left, top }}
      className="fixed z-[100] min-w-[160px] rounded-xl border border-border bg-popover p-1 text-ui text-popover-foreground shadow-lg"
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          role="menuitem"
          disabled={it.disabled}
          data-testid={`file-menu-${it.id}`}
          onClick={it.onSelect}
          className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left hover:bg-accent disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent"
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}
