// @vitest-environment node
import { EventEmitter } from 'node:events';
import type { Session, WebContents, WebPreferences } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { PREVIEW_PARTITION } from '../../shared/preview';
import { configurePreviewSession, guardGuest, hardenGuest } from './guard';

const LOCAL = 'swarm-preview://aaaa/index.html';

describe('preview guest isolation', () => {
  it('strips whatever the element asked for: no preload, no Node, sandboxed, preview session only', () => {
    const prefs: WebPreferences = {
      preload: '/evil.js',
      nodeIntegration: true,
      sandbox: false,
      contextIsolation: false,
      webSecurity: false,
    };
    expect(hardenGuest(prefs, { partition: PREVIEW_PARTITION, src: LOCAL })).toBe(true);
    expect(prefs).not.toHaveProperty('preload');
    expect(prefs).toMatchObject({
      partition: PREVIEW_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      webviewTag: false,
      plugins: false,
    });
  });

  it('refuses to attach outside the preview session or to other schemes', () => {
    expect(PREVIEW_PARTITION).not.toMatch(/^persist:/);
    for (const params of [
      { partition: '', src: 'https://a.com' },
      { partition: 'persist:other', src: 'https://a.com' },
      { partition: PREVIEW_PARTITION, src: 'file:///etc/hosts' },
      { partition: PREVIEW_PARTITION, src: 'javascript:alert(1)' },
      { partition: PREVIEW_PARTITION, src: '' },
    ])
      expect(hardenGuest({}, params), JSON.stringify(params)).toBe(false);
  });
});

describe('preview session', () => {
  function setup() {
    const h: Record<string, (...args: unknown[]) => unknown> = {};
    const keep = (name: string) => (fn: (...args: unknown[]) => unknown) => void (h[name] = fn);
    const ses = {
      setPermissionRequestHandler: keep('request'),
      setPermissionCheckHandler: keep('check'),
      setDevicePermissionHandler: keep('device'),
      on: (name: string, fn: (...args: unknown[]) => unknown) => keep(name)(fn),
      webRequest: { onBeforeRequest: keep('before') },
      protocol: { handle: vi.fn() },
    };
    const notify = vi.fn();
    configurePreviewSession(ses as unknown as Session, vi.fn(), notify);
    return { h, notify };
  }

  it('denies permissions and devices; only pointer lock for mouse games is allowed', () => {
    const { h } = setup();
    for (const p of ['media', 'geolocation', 'notifications', 'openExternal', 'fullscreen', 'clipboard-read', 'display-capture', 'midi']) {
      const cb = vi.fn();
      h.request!(null, p, cb);
      expect(cb, p).toHaveBeenCalledWith(false);
      expect(h.check!(null, p), p).toBe(false);
    }
    expect(h.check!(null, 'pointerLock')).toBe(true);
    expect(h.device!({})).toBe(false);
  });

  it('cancels downloads and tells the user', () => {
    const { h, notify } = setup();
    const event = { preventDefault: vi.fn() };
    const guest = {};
    h['will-download']!(event, { getURL: () => 'https://a.com/x.dmg' }, guest);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(guest, { kind: 'download', url: 'https://a.com/x.dmg' });
  });

  it('blocks requests to disk and app-internal schemes', () => {
    const { h } = setup();
    const cancelled = (url: string) => {
      const cb = vi.fn();
      h.before!({ url }, cb);
      return cb.mock.calls[0]![0].cancel;
    };
    for (const url of [
      'file:///etc/hosts',
      'chrome://gpu',
      'devtools://x/',
      'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html',
      'nonsense',
    ])
      expect(cancelled(url), url).toBe(true);
    for (const url of ['http://localhost:3000/', 'https://cdn.com/a.js', 'ws://localhost:3000', LOCAL, 'data:text/plain,a'])
      expect(cancelled(url), url).toBe(false);
  });
});

describe('preview navigation', () => {
  function setup(current: string) {
    const guest = Object.assign(new EventEmitter(), {
      getURL: () => current,
      loadURL: vi.fn().mockResolvedValue(undefined),
      reload: vi.fn(),
      setWindowOpenHandler: vi.fn(),
    });
    const notify = vi.fn();
    guardGuest(guest as unknown as WebContents, notify, vi.fn());
    const go = (url: string, isMainFrame = true, name = 'will-frame-navigate') => {
      const event = { url, isMainFrame, preventDefault: vi.fn() };
      guest.emit(name, event);
      return event.preventDefault.mock.calls.length ? notify.mock.lastCall![1].kind : 'allow';
    };
    const popup = (url: string) => guest.setWindowOpenHandler.mock.calls[0]![0]({ url });
    return { guest, notify, go, popup };
  }

  it('keeps a local page inside its own folder grant', () => {
    const { go } = setup(LOCAL);
    expect(go('swarm-preview://aaaa/level2.html')).toBe('allow');
    expect(go('swarm-preview://bbbb/index.html')).toBe('protocol');
    expect(go('https://phishing.example/')).toBe('external-page');
    expect(go('https://player.example/embed', false)).toBe('allow');
    expect(go('about:srcdoc', false)).toBe('allow');
  });

  it('never lets a web page reach local files or launch other apps, including through redirects and frames', () => {
    const { go } = setup('http://localhost:3000/');
    expect(go('https://example.com/')).toBe('allow');
    for (const url of [LOCAL, 'file:///etc/hosts', 'mailto:a@b.c', 'vscode://open', 'javascript:alert(1)', 'data:text/html,x'])
      for (const name of ['will-frame-navigate', 'will-redirect']) expect(go(url, true, name), url).toBe('protocol');
    expect(go(LOCAL, false)).toBe('protocol');
  });

  it('denies every popup; pages of the same local site open in place', () => {
    const local = setup(LOCAL);
    expect(local.popup('swarm-preview://aaaa/b.html')).toEqual({ action: 'deny' });
    expect(local.guest.loadURL).toHaveBeenCalledWith('swarm-preview://aaaa/b.html');
    const web = setup('http://localhost:3000/');
    expect(web.popup('https://ads.example/')).toEqual({ action: 'deny' });
    expect(web.popup(LOCAL)).toEqual({ action: 'deny' });
    expect(web.guest.loadURL).not.toHaveBeenCalled();
    expect(web.notify.mock.calls.map((c) => c[1].kind)).toEqual(['popup', 'protocol']);
  });

  it('⌘R reloads the preview instead of the whole app window', () => {
    const { guest } = setup(LOCAL);
    const event = { preventDefault: vi.fn() };
    guest.emit('before-input-event', event, { type: 'keyDown', meta: true, alt: false, key: 'r' });
    guest.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', meta: false, alt: false, key: 'r' });
    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(guest.reload).toHaveBeenCalledOnce();
  });
});
