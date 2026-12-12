import { useEffect, useRef } from 'react';
import { useSwarmActions } from '../store/SwarmContext';
import { hideFileContextMenu, openExternally, useFileContextMenu } from '../lib/localFileOpener';

/** 本地文件右键菜单：会话链接、时间线变更文件、文件树节点共用。 */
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
  const canReveal = Boolean(window.swarmDesktop?.revealInFolder);
  const canEditor = !menu.isDir && Boolean(window.swarmDesktop?.openFileAt);
  const items: { id: string; label: string; disabled?: boolean; onSelect: () => void }[] = [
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
      onSelect: () =>
        run(async () => {
          try {
            await navigator.clipboard.writeText(menu.path);
          } catch {
            fail('复制路径');
          }
        }),
    },
  ];
  const left = Math.min(menu.x, window.innerWidth - 180);
  const top = Math.min(menu.y, window.innerHeight - items.length * 32 - 12);
  return (
    <div
      ref={ref}
      role="menu"
      aria-label="文件操作"
      data-testid="file-context-menu"
      style={{ left, top }}
      className="fixed z-[100] min-w-[160px] rounded-lg border border-border bg-popover p-1 text-ui text-popover-foreground shadow-lg"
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
