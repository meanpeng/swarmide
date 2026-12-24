import { saveClipboardText } from './clipboardText';
import { captureLogs } from './kernelLogs';
import { claimInstance, contextItems, createActivity, restoreWindow, trackWindow } from './shell';
import {
  app,
  Menu,
  powerSaveBlocker,
  powerMonitor,
  screen,
  nativeImage,
  ClipboardItem,
  clipboard,
  BrowserWindow,
  dialog,
  ipcMain,
  MessageChannelMain,
  nativeTheme,
  Notification,
  shell,
  utilityProcess,
} from 'electron';
import type { IpcMainInvokeEvent, UtilityProcess } from 'electron';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AbsPath, DraftAttachment } from '@swarmide/shared';
import type { DesktopNotificationClick, DesktopNotificationOptions, DesktopRuntimeInfo } from '../shared/desktopApi';
import { isTrustedDevOrigin } from '../shared/originTrust';
import { KernelProcessController, type ManagedChildProcess } from './kernelProcessController';
import { openFileAtLine, validateFolderPath } from './openFileAt';
import { registerPreviewScheme, setupPreview } from './preview';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_VERSION = '0.1.0';
const RENDERER_DIST_DIR = path.resolve(__dirname, '../renderer');
const DEV_SERVER_URL = process.env.VITE_DEV_SERVER_URL ?? null;
const IMAGE_MIME_BY_EXT = new Map<string, string>([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
]);
const EXT_BY_IMAGE_MIME = new Map<string, string>([
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);
const INVALID_PATH = { ok: false, error: '路径无效' };
const makeAttId = () => `att_${crypto.randomBytes(6).toString('hex')}`;

// Pin packaged userData to "SwarmIDE" so the renamed "Tutti" app keeps existing SQLite/worktrees/Chromium state.
if (app.isPackaged && !app.commandLine.hasSwitch('user-data-dir')) {
  app.setPath('userData', path.join(app.getPath('appData'), 'SwarmIDE'));
}

registerPreviewScheme();

const primary = claimInstance(app, () => {
  if (app.isReady() && !app.isQuitting) focusOrCreateWindowForNotification(null);
});
const activity = createActivity(powerSaveBlocker, (text) => app.dock?.setBadge(text));
const logsDir = () => path.join(getSwarmDataDir(), 'logs');
let shutdown = false;
let mainWindow: BrowserWindow | null = null;
let hostPreviews: (win: BrowserWindow) => void = () => undefined;
let portSeq = 0;
const activeNotifications = new Map<Notification, ReturnType<typeof setTimeout>>();
let pendingNotificationClick: DesktopNotificationClick | null = null;
const MAX_ACTIVE_NOTIFICATIONS = 50;
const NOTIFICATION_RETENTION_MS = 10 * 60 * 1000;

function releaseNotification(n: Notification): void {
  const timer = activeNotifications.get(n);
  if (timer) clearTimeout(timer);
  activeNotifications.delete(n);
}

function retainNotification(n: Notification): void {
  if (activeNotifications.size >= MAX_ACTIVE_NOTIFICATIONS) {
    const oldest = activeNotifications.keys().next().value;
    if (oldest) releaseNotification(oldest);
  }
  const timer = setTimeout(() => releaseNotification(n), NOTIFICATION_RETENTION_MS);
  timer.unref?.();
  activeNotifications.set(n, timer);
}

function focusOrCreateWindowForNotification(clickTarget: DesktopNotificationClick | null): void {
  const existing =
    mainWindow && !mainWindow.isDestroyed() ? mainWindow : (BrowserWindow.getAllWindows().find((w) => !w.isDestroyed()) ?? null);
  if (existing) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    if (clickTarget) {
      if (!existing.webContents.isLoading() && isTrustedRendererUrl(existing.webContents.getURL())) {
        existing.webContents.send('swarmide:notification-click', clickTarget);
      } else {
        pendingNotificationClick = clickTarget;
      }
    }
  } else {
    if (clickTarget) pendingNotificationClick = clickTarget;
    mainWindow = createMainWindow();
  }
  if (process.platform === 'darwin') app.focus({ steal: true });
}

interface LiveUtilityHandle extends ManagedChildProcess {
  readonly proc: UtilityProcess;
}

export function isTrustedRendererUrl(urlStr: string): boolean {
  if (!urlStr) return false;
  try {
    if (DEV_SERVER_URL && isTrustedDevOrigin(urlStr, DEV_SERVER_URL)) return true;
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'file:') return false;
    const root = RENDERER_DIST_DIR.endsWith(path.sep) ? RENDERER_DIST_DIR : RENDERER_DIST_DIR + path.sep;
    return path.resolve(fileURLToPath(parsed)).startsWith(root);
  } catch {
    return false;
  }
}

function assertTrustedIpcSender(event: IpcMainInvokeEvent): BrowserWindow {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) throw new Error('Untrusted IPC sender: window not found');
  const frame = event.senderFrame;
  if (!frame || frame !== win.webContents.mainFrame || !isTrustedRendererUrl(frame.url)) {
    throw new Error('Untrusted IPC sender: blocked non-main or untrusted origin');
  }
  return win;
}

function getSwarmDataDir(): string {
  const userDataDir = app.getPath('userData');
  return path.basename(userDataDir) === 'SwarmIDE' ? userDataDir : path.join(userDataDir, 'SwarmIDE');
}

function findKernelEntry(): string | null {
  const resEntry = process.resourcesPath ? path.join(process.resourcesPath, 'kernel/entry-electron.js') : null;
  const candidates = [
    process.env.SWARMIDE_KERNEL_ENTRY,
    app.isPackaged ? resEntry : null,
    path.resolve(__dirname, '../../../../packages/kernel/dist/entry-electron.js'),
    path.resolve(process.cwd(), '../../packages/kernel/dist/entry-electron.js'),
    path.resolve(process.cwd(), 'packages/kernel/dist/entry-electron.js'),
    !app.isPackaged ? resEntry : null,
  ];
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // keep searching
    }
  }
  return null;
}

function broadcastRuntimeInfo(info: DesktopRuntimeInfo): void {
  if (!info.kernelReady) activity.reset();
  if (mainWindow && !mainWindow.isDestroyed() && isTrustedRendererUrl(mainWindow.webContents.getURL())) {
    mainWindow.webContents.send('swarmide:kernel-status', info);
  }
}

const kernelController = new KernelProcessController({
  appVersion: APP_VERSION,
  platform: process.platform,
  findEntry: findKernelEntry,
  isAppQuitting: () => Boolean(app.isQuitting),
  onStatusChange: broadcastRuntimeInfo,
  spawn: (entry): LiveUtilityHandle => {
    const cleanEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/.test(k)),
    );
    const child = utilityProcess.fork(entry, [], {
      serviceName: 'swarmide-kernel',
      stdio: 'pipe',
      env: { ...cleanEnv, SWARMIDE_DATA_DIR: getSwarmDataDir() },
    });
    if (child.stdout) captureLogs(logsDir(), child.stdout, 'stdout');
    if (child.stderr) captureLogs(logsDir(), child.stderr, 'stderr');
    return {
      proc: child,
      requestShutdown: () => child.postMessage({ type: 'shutdown' }),
      kill: () => child.kill(),
      onExit: (l) => {
        child.once('exit', l);
      },
    };
  },
});

function attachPortToWindow(win: BrowserWindow): { ok: boolean; error?: string; portToken?: number } {
  if (!isTrustedRendererUrl(win.webContents.getURL())) {
    return { ok: false, error: 'Refused to attach kernel port to untrusted URL' };
  }
  if (!kernelController.getCurrentProcess()) kernelController.start();
  const current = kernelController.getCurrentProcess() as LiveUtilityHandle | null;
  if (!current) {
    return { ok: false, error: kernelController.getRuntimeInfo().kernelError ?? '内核尚未就绪' };
  }
  const portToken = ++portSeq;
  const { port1, port2 } = new MessageChannelMain();
  current.proc.postMessage({ type: 'ui-port' }, [port1]);
  win.webContents.postMessage('swarmide:kernel-port', { portToken }, [port2]);
  return { ok: true, portToken };
}

/** Window fill before the page paints; matches `--background` in styles.css for each theme. */
const windowBackground = (): string => (nativeTheme.shouldUseDarkColors ? '#161618' : '#FFFFFF');

function createMainWindow(): BrowserWindow {
  const file = path.join(app.getPath('userData'), 'window.json');
  const saved = restoreWindow(file, [screen.getPrimaryDisplay().workArea, ...screen.getAllDisplays().map((d) => d.workArea)]);
  const win = new BrowserWindow({
    ...saved.options,
    backgroundColor: windowBackground(),
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 15, y: 15 },
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Preview guests only: every attach is checked and stripped by hostPreviews.
      webviewTag: true,
    },
  });
  hostPreviews(win);

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl)) event.preventDefault();
  });
  trackWindow(win, file);
  win.once('ready-to-show', () => {
    if (saved.maximized) win.maximize();
    win.show();
  });
  // Keep task reports live while the Mac window is closed.
  win.on('close', (e) => {
    if (process.platform === 'darwin' && !app.isQuitting && !shutdown && !win.webContents.isCrashed()) {
      e.preventDefault();
      win.hide();
    }
  });
  win.webContents.on('context-menu', (_, p) => {
    const items = contextItems(p, () => win.webContents.copyImageAt(p.x, p.y));
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
  });

  win.webContents.on('did-finish-load', () => {
    if (isTrustedRendererUrl(win.webContents.getURL())) broadcastRuntimeInfo(kernelController.getRuntimeInfo());
  });

  if (DEV_SERVER_URL) void win.loadURL(DEV_SERVER_URL);
  else void win.loadFile(path.join(RENDERER_DIST_DIR, 'index.html'));
  return win;
}

function handleTrusted<Args extends unknown[], R>(channel: string, fn: (win: BrowserWindow, ...args: Args) => R): void {
  ipcMain.handle(channel, (event, ...args) => fn(assertTrustedIpcSender(event), ...(args as Args)));
}

function registerIpcHandlers(): void {
  handleTrusted('desktop:activity', (_, running: unknown, todo: unknown) => {
    if (kernelController.getCurrentProcess()) activity.report(running, todo);
  });
  handleTrusted('desktop:openLogs', async () => {
    await fs.promises.mkdir(logsDir(), { recursive: true });
    return shell.openPath(logsDir());
  });
  handleTrusted('desktop:image', async (win, action: unknown, data: unknown) => {
    if (
      (action !== 'copy' && action !== 'save') ||
      typeof data !== 'string' ||
      data.length > 64 * 1024 * 1024 ||
      !data.startsWith('data:image/png;base64,')
    )
      throw new Error('图片无效或过大');
    const image = nativeImage.createFromDataURL(data);
    if (image.isEmpty()) throw new Error('无法读取图片');
    if (action === 'copy') {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
      return true;
    }
    const result = await dialog.showSaveDialog(win, { defaultPath: '图片.png', filters: [{ name: 'PNG 图片', extensions: ['png'] }] });
    if (result.canceled || !result.filePath) return false;
    await fs.promises.writeFile(result.filePath, image.toPNG());
    return true;
  });
  handleTrusted('desktop:getRuntimeInfo', () => kernelController.getRuntimeInfo());
  handleTrusted('desktop:retryKernel', () => kernelController.retry());
  handleTrusted('desktop:requestKernelPort', (win) => attachPortToWindow(win));

  handleTrusted('desktop:selectDirectory', async (win, defaultPath?: string) => {
    const res = await dialog.showOpenDialog(win, {
      title: '选择项目目录',
      defaultPath: defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled ? null : (res.filePaths[0] ?? null);
  });

  handleTrusted('desktop:openInFinder', async (_win, targetPath: unknown) => {
    const v = validateFolderPath(targetPath);
    if (!v.ok) return v;
    const err = await shell.openPath(v.path);
    return err ? { ok: false, error: err } : { ok: true };
  });

  handleTrusted('desktop:revealInFolder', async (_win, targetPath: unknown) => {
    if (typeof targetPath !== 'string' || !path.isAbsolute(targetPath) || targetPath.includes('\0')) return INVALID_PATH;
    if (!fs.existsSync(targetPath)) return { ok: false, error: '路径不存在' };
    shell.showItemInFolder(targetPath);
    return { ok: true };
  });

  handleTrusted('desktop:openFileAt', (_win, targetPath: unknown, line?: unknown) => openFileAtLine(targetPath, line));

  handleTrusted('desktop:openInTerminal', async (_win, targetPath: unknown) => {
    const v = validateFolderPath(targetPath);
    if (!v.ok) return v;
    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      execFile('open', ['-a', 'Terminal', v.path], (error) => resolve(error ? { ok: false, error: error.message } : { ok: true }));
    });
  });

  handleTrusted('desktop:setThemeSource', (win, source: unknown) => {
    if (source !== 'system' && source !== 'light' && source !== 'dark') return;
    nativeTheme.themeSource = source;
    win.setBackgroundColor(windowBackground());
  });

  handleTrusted('desktop:notify', (_win, opts: DesktopNotificationOptions): boolean => {
    if (!Notification.isSupported()) return false;
    if (!opts || typeof opts.title !== 'string' || typeof opts.body !== 'string') return false;
    const title = opts.title.trim();
    const body = opts.body.trim();
    if (!title && !body) return false;

    const clickTarget: DesktopNotificationClick | null =
      opts.click && typeof opts.click === 'object'
        ? {
            ...(typeof opts.click.taskId === 'string' && opts.click.taskId ? { taskId: opts.click.taskId } : {}),
            ...(opts.click.tab === 'chat' || opts.click.tab === 'diff' ? { tab: opts.click.tab } : {}),
          }
        : null;

    const notification = new Notification({ title, body, silent: Boolean(opts.silent) });
    retainNotification(notification);
    notification.once('close', () => releaseNotification(notification));
    notification.once('failed', () => releaseNotification(notification));
    notification.once('click', () => {
      releaseNotification(notification);
      focusOrCreateWindowForNotification(clickTarget);
    });
    notification.show();
    return true;
  });

  handleTrusted('desktop:consumePendingNotificationClick', (): DesktopNotificationClick | null => {
    const next = pendingNotificationClick;
    pendingNotificationClick = null;
    return next;
  });

  handleTrusted('desktop:saveClipboardText', (_win, text: unknown) => saveClipboardText(getSwarmDataDir(), makeAttId(), text));
  handleTrusted('desktop:pickFiles', async (win, opts?: { imagesOnly?: boolean; defaultPath?: string }): Promise<DraftAttachment[]> => {
    const res = await dialog.showOpenDialog(win, {
      title: opts?.imagesOnly ? '选择图片' : '添加文件或图片',
      defaultPath: opts?.defaultPath || undefined,
      properties: ['openFile', 'multiSelections'],
      filters: opts?.imagesOnly ? [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }] : undefined,
    });
    if (res.canceled || res.filePaths.length === 0) return [];
    return res.filePaths.map((filePath) => {
      const mimeType = IMAGE_MIME_BY_EXT.get(path.extname(filePath).toLowerCase());
      let sizeBytes: number | undefined;
      try {
        sizeBytes = fs.statSync(filePath).size;
      } catch {
        /* ignore */
      }
      return {
        id: makeAttId(),
        kind: mimeType ? 'image' : 'file',
        name: path.basename(filePath),
        path: filePath as AbsPath,
        mimeType,
        sizeBytes,
      };
    });
  });

  handleTrusted(
    'desktop:saveClipboardImage',
    async (_win, opts: { base64: string; mimeType: string; name?: string }): Promise<DraftAttachment | null> => {
      if (!opts?.base64 || typeof opts.base64 !== 'string') return null;
      const ext = EXT_BY_IMAGE_MIME.get(opts.mimeType) ?? '.png';
      const attDir = path.join(getSwarmDataDir(), 'attachments');
      fs.mkdirSync(attDir, { recursive: true });
      const id = makeAttId();
      const diskPath = path.join(attDir, `${id}${ext}`) as AbsPath;
      const buf = Buffer.from(opts.base64, 'base64');
      if (buf.length === 0 || buf.length > 20 * 1024 * 1024) return null;
      fs.writeFileSync(diskPath, buf);
      return {
        id,
        kind: 'image',
        name: opts.name?.trim() || `paste-${Date.now()}${ext}`,
        path: diskPath,
        mimeType: opts.mimeType || 'image/png',
        sizeBytes: buf.length,
      };
    },
  );

  handleTrusted('desktop:readImageDataUrl', async (_win, filePath: string): Promise<string | null> => {
    if (!filePath || typeof filePath !== 'string') return null;
    const mimeType = IMAGE_MIME_BY_EXT.get(path.extname(filePath).toLowerCase());
    if (!mimeType) return null;
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile() || stat.size > 15 * 1024 * 1024) return null;
      return `data:${mimeType};base64,${fs.readFileSync(filePath).toString('base64')}`;
    } catch {
      return null;
    }
  });
}

declare global {
  namespace Electron {
    interface App {
      isQuitting?: boolean;
    }
  }
}

if (primary)
  app.whenReady().then(() => {
    powerMonitor.on('shutdown', () => {
      shutdown = true;
      app.quit();
    });
    registerIpcHandlers();
    hostPreviews = setupPreview(handleTrusted, getSwarmDataDir());
    kernelController.start();
    mainWindow = createMainWindow();
    app.on('activate', () => {
      if (!app.isQuitting) focusOrCreateWindowForNotification(null);
    });
  });

let kernelStoppedForQuit = false;
if (primary)
  app.on('before-quit', (event) => {
    if (kernelStoppedForQuit) return;
    event.preventDefault();
    if (app.isQuitting) return;
    activity.requestQuit(
      shutdown,
      async (count, signal) => {
        const options: Electron.MessageBoxOptions = {
          type: 'warning',
          message: '退出会中断 ' + count + ' 个正在运行的任务',
          buttons: ['取消', '退出'],
          cancelId: 0,
          defaultId: 0,
          signal,
        };
        const win = mainWindow;
        if (!win || win.isDestroyed()) return dialog.showMessageBoxSync(options) === 1;
        if (win.isMinimized()) win.restore();
        win.show();
        return (await dialog.showMessageBox(win, options)).response === 1;
      },
      () => {
        app.isQuitting = true;
        activity.reset();
        void kernelController.stopForQuit().finally(() => {
          kernelStoppedForQuit = true;
          app.quit();
        });
      },
    );
  });

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
