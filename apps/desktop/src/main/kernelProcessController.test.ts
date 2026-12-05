import { describe, expect, it, vi } from 'vitest';
import { KernelProcessController, type ManagedChildProcess } from './kernelProcessController';
import { isTrustedDevOrigin, isTrustedPreloadLocation } from '../shared/originTrust';

function createMockChild() {
  const listeners: ((code: number) => void)[] = [];
  const child = {
    killed: false,
    requestShutdown: vi.fn(),
    kill: () => { child.killed = true; return true; },
    onExit: (l: (code: number) => void) => { listeners.push(l); },
    triggerExit: (code: number) => { for (const l of listeners) l(code); },
  };
  return child;
}

function runningController(child: ManagedChildProcess) {
  const spawn = vi.fn(() => child);
  const ctrl = new KernelProcessController({
    appVersion: '0.1.0', platform: 'darwin', findEntry: () => '/fake/entry-electron.js',
    spawn, isAppQuitting: () => false, onStatusChange: vi.fn(),
  });
  ctrl.start();
  return { ctrl, spawn };
}

describe('Electron main & preload lifecycle and origin trust (B07, B08)', () => {
  it('B07: broadcasts status on exit(0) and ignores late non-zero exit from superseded child after retry', () => {
    const children: ReturnType<typeof createMockChild>[] = [];
    const broadcasts: ReturnType<KernelProcessController['getRuntimeInfo']>[] = [];
    const ctrl = new KernelProcessController({
      appVersion: '0.1.0', platform: 'darwin',
      findEntry: () => '/fake/packages/kernel/dist/entry-electron.js',
      spawn: () => { const c = createMockChild(); children.push(c); return c; },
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

  it('waits for the kernel to exit even when its graceful shutdown takes longer than two seconds', async () => {
    vi.useFakeTimers();
    try {
      const child = createMockChild();
      child.requestShutdown.mockImplementation(() => { setTimeout(() => child.triggerExit(0), 3000); });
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
    } finally { vi.useRealTimers(); }
  });

  it('falls back to killing an unresponsive kernel after the shutdown deadline', async () => {
    vi.useFakeTimers();
    try {
      const child = createMockChild();
      const { ctrl } = runningController(child);
      const quit = ctrl.stopForQuit();
      expect(child.requestShutdown).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(child.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await quit;
      expect(child.killed).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('B08: main and preload agree on https dev server origin while rejecting untrusted origins and subframes', () => {
    const devUrl = 'https://localhost:5179/';
    const customDev = 'https://dev.swarmide.local:5179/';
    expect(isTrustedDevOrigin('https://localhost:5179/index.html', devUrl)).toBe(true);
    expect(isTrustedPreloadLocation({ protocol: 'https:', hostname: 'localhost', href: devUrl }, true, devUrl)).toBe(true);
    expect(isTrustedDevOrigin('https://dev.swarmide.local:5179/app', customDev)).toBe(true);
    expect(isTrustedPreloadLocation({ protocol: 'https:', hostname: 'dev.swarmide.local', href: 'https://dev.swarmide.local:5179/app' }, true, customDev)).toBe(true);
    expect(isTrustedPreloadLocation({ protocol: 'file:', hostname: '' }, true, null)).toBe(true);
    expect(isTrustedPreloadLocation({ protocol: 'file:', hostname: '' }, false, null)).toBe(false);
    expect(isTrustedPreloadLocation({ protocol: 'https:', hostname: 'evil.example', href: 'https://evil.example/' }, true, devUrl)).toBe(false);
    expect(isTrustedPreloadLocation({ protocol: 'https:', hostname: 'localhost', href: devUrl }, false, devUrl)).toBe(false);
  });
});
