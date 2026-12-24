import { createExternalStore } from './utils';

export interface FileMenuTarget {
  path: string;
  line?: number;
  isDir?: boolean;
}
type LinkMenuState = (FileMenuTarget | { url: string }) & { x: number; y: number };

type InAppOpener = (target: { path: string; line?: number }) => boolean;
let inApp: InAppOpener | null = null;
const menuStore = createExternalStore<LinkMenuState | null>(null);

export function registerInAppFileOpener(fn: InAppOpener | null): () => void {
  inApp = fn;
  return () => {
    if (inApp === fn) inApp = null;
  };
}

export const openExternally = (path: string, line?: number): Promise<{ ok: boolean; error?: string }> =>
  window.swarmDesktop?.openFileAt?.(path, line) ?? Promise.resolve({ ok: false, error: '当前环境不支持外部打开' });

export function openLocalFile(path: string, line?: number): void {
  if (!inApp?.({ path, line })) void openExternally(path, line);
}

export function showFileContextMenu(
  e: { preventDefault(): void; stopPropagation(): void; clientX: number; clientY: number },
  target: FileMenuTarget | { url: string },
): void {
  e.preventDefault();
  e.stopPropagation();
  menuStore.set({ ...target, x: e.clientX, y: e.clientY });
}

export const hideFileContextMenu = (): void => menuStore.set(null);
export const useFileContextMenu = menuStore.use;
