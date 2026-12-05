import { useSyncExternalStore } from 'react';

export interface FileMenuTarget { path: string; line?: number; isDir?: boolean }
export interface FileMenuState extends FileMenuTarget { x: number; y: number }

type InAppOpener = (target: { path: string; line?: number }) => boolean;
let inApp: InAppOpener | null = null;

/** 由 App 外壳注册：能在内置文件面板打开（路径在当前任务项目目录内）则返回 true。 */
export function registerInAppFileOpener(fn: InAppOpener | null): () => void {
  inApp = fn;
  return () => { if (inApp === fn) inApp = null; };
}

export function openExternally(path: string, line?: number): Promise<{ ok: boolean; error?: string }> {
  return window.swarmDesktop?.openFileAt?.(path, line) ?? Promise.resolve({ ok: false, error: '当前环境不支持外部打开' });
}

/** 会话里点本地文件链接的统一入口：项目内 → 内置面板；否则（或未注册）→ 外部编辑器。 */
export function openLocalFile(path: string, line?: number): void {
  if (inApp?.({ path, line })) return;
  void openExternally(path, line);
}

// ---- 右键菜单（单例） ----
let menu: FileMenuState | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function showFileContextMenu(e: { preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number }, target: FileMenuTarget): void {
  e.preventDefault(); e.stopPropagation();
  menu = { ...target, x: e.clientX, y: e.clientY };
  emit();
}
export function hideFileContextMenu(): void { if (menu) { menu = null; emit(); } }
export function useFileContextMenu(): FileMenuState | null {
  return useSyncExternalStore((cb) => { listeners.add(cb); return () => { listeners.delete(cb); }; }, () => menu, () => menu);
}
