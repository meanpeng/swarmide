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

  private emit(): void {
    this.opts.onStatusChange(this.getRuntimeInfo());
  }

  private fail(msg: string): void {
    this.currentProc = null;
    this.kernelError = msg;
    this.emit();
  }

  start(): void {
    if (this.currentProc || this.quit || this.opts.isAppQuitting()) return;
    const entry = (this.resolvedEntry = this.opts.findEntry());
    if (!entry) {
      this.fail(
        '未找到内核入口文件 packages/kernel/dist/entry-electron.js。请先在仓库根目录运行 `npm run build --workspace=@swarmide/kernel`。',
      );
      return;
    }
    try {
      this.kernelError = null;
      const child = (this.currentProc = this.opts.spawn(entry));
      child.onExit((code) => {
        if (this.currentProc !== child) return;
        this.currentProc = null;
        if (!this.opts.isAppQuitting()) {
          this.fail(
            code === 0
              ? 'Tutti 内核进程已退出（code=0）。你可以点击重试重新拉起内核。'
              : `Tutti 内核进程异常退出（code=${code}）。你可以点击重试重新拉起内核。`,
          );
        }
      });
      this.emit();
    } catch (err) {
      this.fail(`拉起内核进程失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  retry(): DesktopRuntimeInfo {
    if (this.quit || this.opts.isAppQuitting()) return this.getRuntimeInfo();
    const prev = this.currentProc;
    this.currentProc = null;
    try {
      prev?.kill();
    } catch {
      /* ignore */
    }
    this.start();
    return this.getRuntimeInfo();
  }

  stopForQuit(): Promise<void> {
    if (this.quit) return this.quit;
    const child = this.currentProc;
    this.currentProc = null;
    this.quit = child
      ? new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {
              /* continue quitting */
            }
            resolve();
          }, KERNEL_QUIT_TIMEOUT_MS);
          child.onExit(() => {
            clearTimeout(timer);
            resolve();
          });
          try {
            child.requestShutdown();
          } catch {
            /* await exit or timeout */
          }
        })
      : Promise.resolve();
    return this.quit;
  }
}
