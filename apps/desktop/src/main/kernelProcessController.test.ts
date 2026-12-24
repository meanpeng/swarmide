import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { KernelProcessController, type ManagedChildProcess } from './kernelProcessController';
import { isTrustedDevOrigin, isTrustedPreloadLocation } from '../shared/originTrust';

function createMockChild() {
  const listeners: ((code: number) => void)[] = [];
  const child = {
    killed: false,
    requestShutdown: vi.fn(),
    kill: () => ((child.killed = true), true),
    onExit: (l: (code: number) => void) => {
      listeners.push(l);
    },
    triggerExit: (code: number) => {
      for (const l of listeners) l(code);
    },
  };
  return child;
}

function runningController(child: ManagedChildProcess) {
  const spawn = vi.fn(() => child);
  const ctrl = new KernelProcessController({
    appVersion: '0.1.0',
    platform: 'darwin',
    findEntry: () => '/fake/entry-electron.js',
    spawn,
    isAppQuitting: () => false,
    onStatusChange: vi.fn(),
  });
  ctrl.start();
  return { ctrl, spawn };
}

async function withFakeTimers(fn: () => Promise<void>) {
  vi.useFakeTimers();
  try {
    await fn();
  } finally {
    vi.useRealTimers();
  }
}

describe('Electron main & preload lifecycle and origin trust (B07, B08)', () => {
  it('B07: broadcasts status on exit(0) and ignores late non-zero exit from superseded child after retry', () => {
    const children: ReturnType<typeof createMockChild>[] = [];
    const broadcasts: ReturnType<KernelProcessController['getRuntimeInfo']>[] = [];
    const ctrl = new KernelProcessController({
      appVersion: '0.1.0',
      platform: 'darwin',
      findEntry: () => '/fake/packages/kernel/dist/entry-electron.js',
      spawn: () => {
        const c = createMockChild();
        children.push(c);
        return c;
      },
      isAppQuitting: () => false,
      onStatusChange: vi.fn((info) => broadcasts.push(info)),
    });

    ctrl.start();
    expect(children).toHaveLength(1);
    expect(ctrl.getRuntimeInfo().kernelReady).toBe(true);
    broadcasts.length = 0;

    children[0]!.triggerExit(0);
    expect(ctrl.getRuntimeInfo()).toMatchObject({ kernelReady: false });
    expect(ctrl.getRuntimeInfo().kernelError).toContain('code=0');
    expect(broadcasts).toHaveLength(1);

    ctrl.start();
    const child2 = children[1]!;
    ctrl.retry();
    expect(children).toHaveLength(3);
    expect(child2.killed).toBe(true);
    expect(ctrl.getRuntimeInfo()).toMatchObject({ kernelReady: true, kernelError: null });
    broadcasts.length = 0;

    child2.triggerExit(1);
    expect(broadcasts).toHaveLength(0);
    expect(ctrl.getRuntimeInfo()).toMatchObject({ kernelReady: true, kernelError: null });
  });

  it('waits for the kernel to exit even when its graceful shutdown takes longer than two seconds', () =>
    withFakeTimers(async () => {
      const child = createMockChild();
      child.requestShutdown.mockImplementation(() => {
        setTimeout(() => child.triggerExit(0), 3000);
      });
      const { ctrl, spawn } = runningController(child);
      const finished = vi.fn();
      const quit = ctrl.stopForQuit();
      void quit.then(finished);
      expect(ctrl.stopForQuit()).toBe(quit);
      ctrl.retry();
      expect(spawn).toHaveBeenCalledOnce();
      expect(child.requestShutdown).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(2000);
      expect(finished).not.toHaveBeenCalled();
      expect(child.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1000);
      await quit;
      expect(finished).toHaveBeenCalledOnce();
      expect(child.killed).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    }));

  it('falls back to killing an unresponsive kernel after the shutdown deadline', () =>
    withFakeTimers(async () => {
      const child = createMockChild();
      const { ctrl } = runningController(child);
      const quit = ctrl.stopForQuit();
      expect(child.requestShutdown).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(child.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await quit;
      expect(child.killed).toBe(true);
    }));

  it('B08: main and preload agree on https dev server origin while rejecting untrusted origins and subframes', () => {
    const devUrl = 'https://localhost:5179/',
      customDev = 'https://dev.swarmide.local:5179/';
    expect(isTrustedDevOrigin('https://localhost:5179/index.html', devUrl)).toBe(true);
    expect(isTrustedDevOrigin('https://dev.swarmide.local:5179/app', customDev)).toBe(true);

    const cases: [Parameters<typeof isTrustedPreloadLocation>, boolean][] = [
      [[{ protocol: 'https:', hostname: 'localhost', href: devUrl }, true, devUrl], true],
      [[{ protocol: 'https:', hostname: 'dev.swarmide.local', href: 'https://dev.swarmide.local:5179/app' }, true, customDev], true],
      [[{ protocol: 'file:', hostname: '' }, true, null], true],
      [[{ protocol: 'file:', hostname: '' }, false, null], false],
      [[{ protocol: 'https:', hostname: 'evil.example', href: 'https://evil.example/' }, true, devUrl], false],
      [[{ protocol: 'https:', hostname: 'localhost', href: devUrl }, false, devUrl], false],
    ];
    for (const [args, expected] of cases) expect(isTrustedPreloadLocation(...args)).toBe(expected);
  });

  it('saveClipboardImage falls back to .png for prototype keys like constructor and preserves .jpg for JPEG', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-clip-test-'));
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    const rendererUrl = pathToFileURL(path.resolve(__dirname, '../renderer/index.html')).href;
    const mainFrame = { url: rendererUrl };
    const fakeWin = {
      isDestroyed: () => false,
      webContents: { mainFrame, getURL: () => rendererUrl, send: vi.fn(), setWindowOpenHandler: vi.fn(), on: vi.fn() },
      on: vi.fn().mockReturnThis(),
      once: vi.fn(),
      loadFile: vi.fn(),
      loadURL: vi.fn(),
      setBackgroundColor: vi.fn(),
    };
    const nativeTheme = { themeSource: 'system' as 'system' | 'light' | 'dark', shouldUseDarkColors: false };
    vi.resetModules();
    vi.doMock('electron', () => ({
      app: {
        requestSingleInstanceLock: () => true,
        isPackaged: false,
        commandLine: { hasSwitch: () => false },
        getPath: () => tmpDir,
        whenReady: () => Promise.resolve(),
        on: vi.fn(),
      },
      powerMonitor: { on: vi.fn() },
      powerSaveBlocker: { start: vi.fn(), stop: vi.fn() },
      screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1400, height: 900 } }), getAllDisplays: () => [] },
      BrowserWindow: Object.assign(
        vi.fn(() => fakeWin),
        { fromWebContents: () => fakeWin, getAllWindows: () => [fakeWin] },
      ),
      dialog: { showOpenDialog: vi.fn() },
      ipcMain: { handle: (ch: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(ch, fn) },
      MessageChannelMain: vi.fn(),
      protocol: { registerSchemesAsPrivileged: vi.fn() },
      session: {
        fromPartition: () => ({
          setPermissionRequestHandler: vi.fn(),
          setPermissionCheckHandler: vi.fn(),
          setDevicePermissionHandler: vi.fn(),
          on: vi.fn(),
          webRequest: { onBeforeRequest: vi.fn() },
          protocol: { handle: vi.fn() },
        }),
      },
      nativeTheme,
      Notification: { isSupported: () => false },
      shell: { openExternal: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn() },
      utilityProcess: { fork: vi.fn() },
    }));
    try {
      await import('./index');
      await new Promise((r) => setTimeout(r, 0));
      const save = handlers.get('desktop:saveClipboardImage')!;
      const read = handlers.get('desktop:readImageDataUrl')!;
      const evt = { sender: {}, senderFrame: mainFrame };
      const saveText = handlers.get('desktop:saveClipboardText')!;
      const text = '中文\r\n\t**原文**\n'.repeat(4096);
      const attachment = await saveText(evt, text);
      expect(attachment).toMatchObject({
        kind: 'file',
        mimeType: 'text/plain',
        sizeBytes: Buffer.byteLength(text),
        name: expect.stringMatching(/\.txt$/),
      });
      const [file] = fs.readdirSync(path.join(tmpDir, 'SwarmIDE', 'attachments'));
      const diskPath = path.join(tmpDir, 'SwarmIDE', 'attachments', file!);
      expect(attachment).toMatchObject({ path: diskPath });
      expect(fs.readFileSync(diskPath, 'utf8')).toBe(text);
      expect(fs.statSync(diskPath).mode & 0o777).toBe(0o600);
      await expect(saveText(evt, { path: tmpDir })).rejects.toThrow('粘贴文本无效');
      await expect(saveText(evt, '中'.repeat(7 * 1024 * 1024))).rejects.toThrow('超过');
      expect(() => saveText({ ...evt, senderFrame: { url: rendererUrl } }, text)).toThrow('Untrusted IPC sender');
      // A preview guest resolves to the same window, but its frame is not the window's own main frame.
      for (const [channel, handler] of handlers)
        for (const url of [rendererUrl, 'swarm-preview://token/index.html', 'http://localhost:5173/'])
          expect(() => handler({ sender: {}, senderFrame: { url } }), channel).toThrow('Untrusted IPC sender');
      const b64 = Buffer.from([1]).toString('base64');

      const ctorAtt = (await save(evt, { base64: b64, mimeType: 'constructor' })) as { path: string };
      expect(ctorAtt.path.endsWith('.png')).toBe(true);
      expect(await read(evt, ctorAtt.path)).toMatch(/^data:image\/png;base64,/);

      const jpgAtt = (await save(evt, { base64: b64, mimeType: 'image/jpeg' })) as { path: string };
      expect(jpgAtt.path.endsWith('.jpg')).toBe(true);

      const unkAtt = (await save(evt, { base64: b64, mimeType: 'image/x-unknown' })) as { path: string };
      expect(unkAtt.path.endsWith('.png')).toBe(true);

      const setTheme = handlers.get('desktop:setThemeSource')!;
      await setTheme(evt, 'dark');
      expect(nativeTheme.themeSource).toBe('dark');
      expect(fakeWin.setBackgroundColor).toHaveBeenCalledOnce();
      await setTheme(evt, 'sepia');
      expect(nativeTheme.themeSource).toBe('dark');
    } finally {
      vi.doUnmock('electron');
      vi.resetModules();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
