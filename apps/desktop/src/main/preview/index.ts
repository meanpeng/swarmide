import { app, Menu, protocol, session, shell } from 'electron';
import type { BrowserWindow, WebContents } from 'electron';
import { PREVIEW_PARTITION, PREVIEW_SCHEME, type PreviewBlockedEvent } from '../../shared/preview';
import { contextItems } from '../shell';
import { PreviewFiles } from './files';
import { configurePreviewSession, guardGuest, hardenGuest } from './guard';

type HandleTrusted = <Args extends unknown[], R>(channel: string, fn: (win: BrowserWindow, ...args: Args) => R) => void;

/** Must run before the app is ready: Chromium freezes scheme privileges then. */
export function registerPreviewScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: PREVIEW_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
  ]);
}

/** Sets up the preview session and its IPC; returns the function that lets one window host preview guests. */
export function setupPreview(handleTrusted: HandleTrusted, dataDir: string): (win: BrowserWindow) => void {
  const files = new PreviewFiles({ home: app.getPath('home'), dataDir });
  const hosts = new Map<WebContents, BrowserWindow>();
  const notify = (guest: WebContents, blocked: Omit<PreviewBlockedEvent, 'guestId'>) => {
    const win = hosts.get(guest);
    if (!win || win.isDestroyed()) return;
    win.webContents.send('swarmide:preview-blocked', { ...blocked, url: blocked.url.slice(0, 2048), guestId: guest.id });
  };
  configurePreviewSession(session.fromPartition(PREVIEW_PARTITION), (request) => files.handle(request), notify);

  handleTrusted('desktop:previewOpen', (_win, root: unknown, file: unknown) => files.open(root, file));
  handleTrusted('desktop:previewRelease', (_win, url: unknown) => files.release(url));
  handleTrusted('desktop:previewOpenDefault', async (_win, root: unknown, file: unknown) => {
    try {
      const error = await shell.openPath((await files.locate(root, file)).file);
      return error ? { ok: false, error } : { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  return (win) => {
    const contents = win.webContents;
    contents.on('will-attach-webview', (event, prefs, params) => {
      if (!hardenGuest(prefs, params)) event.preventDefault();
    });
    contents.on('did-attach-webview', (_event, guest) => {
      hosts.set(guest, win);
      guest.once('destroyed', () => hosts.delete(guest));
      guardGuest(guest, notify, (params) => {
        const items = contextItems(params, () => guest.copyImageAt(params.x, params.y));
        if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
      });
    });
    // A reloaded renderer starts with no open previews, so what the old one held is void.
    contents.on('did-navigate', () => files.clear());
    // Closing the Mac window only hides it; its previews must not keep playing sound.
    const mute = (muted: boolean) => {
      for (const [guest, host] of hosts) if (host === win && !guest.isDestroyed()) guest.setAudioMuted(muted);
    };
    win.on('hide', () => mute(true));
    win.on('show', () => mute(false));
  };
}
