import type { DraftAttachment, RpcFrame } from '@swarmide/shared';

export interface DesktopRuntimeInfo {
  isElectron: boolean;
  kernelReady: boolean;
  kernelError: string | null;
  kernelEntryPath: string | null;
  appVersion: string;
  platform: string;
}

export interface DesktopNotificationClick {
  taskId?: string;
  tab?: 'chat' | 'diff';
}

export interface DesktopNotificationOptions {
  title: string;
  body: string;
  silent?: boolean;
  /** Optional navigation target when the user clicks the OS notification. */
  click?: DesktopNotificationClick;
}

export interface SwarmDesktopApi {
  reportActivity?(running: number, todo: number): Promise<void>;
  openLogs?(): Promise<string>;
  imageAction?(action: 'copy' | 'save', data: string): Promise<boolean>;
  getRuntimeInfo(): Promise<DesktopRuntimeInfo>;
  retryKernel(): Promise<DesktopRuntimeInfo>;
  requestKernelPort(): Promise<{ ok: boolean; error?: string }>;
  sendKernelFrame(frame: RpcFrame): void;
  onKernelFrame(listener: (frame: RpcFrame) => void): () => void;
  onKernelStatus(listener: (info: DesktopRuntimeInfo) => void): () => void;
  onNotificationClick?(listener: (target: DesktopNotificationClick) => void): () => void;
  consumePendingNotificationClick?(): Promise<DesktopNotificationClick | null>;
  selectDirectory(defaultPath?: string): Promise<string | null>;
  openInFinder(targetPath: string): Promise<{ ok: boolean; error?: string }>;
  openInTerminal(targetPath: string): Promise<{ ok: boolean; error?: string }>;
  /** Open a local file (optionally at a line) in an installed editor, else reveal it in Finder. */
  /** 在访达/资源管理器中定位（选中）该文件或目录。 */
  revealInFolder?(targetPath: string): Promise<{ ok: boolean; error?: string }>;
  openFileAt?(path: string, line?: number): Promise<{ ok: boolean; error?: string }>;
  notify(opts: DesktopNotificationOptions): Promise<boolean | void>;
  /** V1.2 harness attachment helpers (optional for backwards-compatible test stubs). */
  pickFiles?(opts?: { imagesOnly?: boolean; defaultPath?: string }): Promise<DraftAttachment[]>;
  saveClipboardText?(text: string): Promise<DraftAttachment>;
  saveClipboardImage?(opts: { base64: string; mimeType: string; name?: string }): Promise<DraftAttachment | null>;
  readImageDataUrl?(filePath: string): Promise<string | null>;
  getPathForFile?(file: File): string | null;
  /** Mirrors the appearance setting to Electron's `nativeTheme.themeSource`. */
  setThemeSource?(source: 'system' | 'light' | 'dark'): Promise<void>;
}

declare global {
  interface Window {
    swarmDesktop?: SwarmDesktopApi;
  }
}
