import type { DesktopRuntimeInfo } from '../shared/desktopApi';

const KERNEL_QUIT_TIMEOUT_MS = 30_000;

export interface ManagedChildProcess {
  requestShutdown(): void;
  kill(): boolean | void;
  onExit(listener: (code: number) => void): void;
}

export interface KernelProcessControllerOptions {
  appVersion: string;
  platform: string;
  findEntry: () => string | null;
  spawn: (entry: string) => ManagedChildProcess;
  isAppQuitting: () => boolean;
  onStatusChange: (info: DesktopRuntimeInfo) => void;
}

export class KernelProcessController {
  private currentProc: ManagedChildProcess | null = null;
  private kernelError: string | null = null;
  private resolvedEntry: string | null = null;
  private quit: Promise<void> | null = null;

  constructor(private readonly opts: KernelProcessControllerOptions) {}

  getCurrentProcess(): ManagedChildProcess | null {
    return this.currentProc;
  }

  getRuntimeInfo(): DesktopRuntimeInfo {
    return {
      isElectron: true,
      kernelReady: this.currentProc !== null,
      kernelError: this.kernelError,
      kernelEntryPath: this.resolvedEntry,
      appVersion: this.opts.appVersion,
      platform: this.opts.platform,
    };
  }

  start(): void {
    if (this.currentProc || this.quit || this.opts.isAppQuitting()) return;
    const entry = this.opts.findEntry();
    this.resolvedEntry = entry;
    if (!entry) {
      this.kernelError =
        '未找到内核入口文件 packages/kernel/dist/entry-electron.js。请先在仓库根目录运行 `npm run build --workspace=@swarmide/kernel`。';
      this.opts.onStatusChange(this.getRuntimeInfo());
      return;
    }

    try {
      this.kernelError = null;
      const child = this.opts.spawn(entry);
      this.currentProc = child;
      child.onExit((code) => {
        if (this.currentProc !== child) return;
        this.currentProc = null;
        if (!this.opts.isAppQuitting()) {
          this.kernelError =
            code === 0
              ? 'Tutti 内核进程已退出（code=0）。你可以点击重试重新拉起内核。'
              : `Tutti 内核进程异常退出（code=${code}）。你可以点击重试重新拉起内核。`;
          this.opts.onStatusChange(this.getRuntimeInfo());
        }
      });
      this.opts.onStatusChange(this.getRuntimeInfo());
    } catch (err) {
      this.currentProc = null;
      this.kernelError = `拉起内核进程失败：${err instanceof Error ? err.message : String(err)}`;
      this.opts.onStatusChange(this.getRuntimeInfo());
    }
  }

  private detachAndKill(): void {
    const prev = this.currentProc;
    this.currentProc = null;
    try { prev?.kill(); } catch { /* ignore */ }
  }

  retry(): DesktopRuntimeInfo {
    if (this.quit || this.opts.isAppQuitting()) return this.getRuntimeInfo();
    this.detachAndKill();
    this.start();
    return this.getRuntimeInfo();
  }

  stopForQuit(): Promise<void> {
    if (this.quit) return this.quit;
    const child = this.currentProc;
    this.currentProc = null;
    this.quit = child ? new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* continue quitting */ }
        resolve();
      }, KERNEL_QUIT_TIMEOUT_MS);
      child.onExit(() => { clearTimeout(timer); resolve(); });
      try { child.requestShutdown(); } catch { /* await exit or timeout */ }
    }) : Promise.resolve();
    return this.quit;
  }
}
