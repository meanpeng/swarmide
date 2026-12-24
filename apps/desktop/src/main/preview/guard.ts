import type { ContextMenuParams, Session, WebContents, WebPreferences } from 'electron';
import { PREVIEW_PARTITION, PREVIEW_SCHEME, type PreviewBlockedEvent } from '../../shared/preview';

type Notify = (guest: WebContents, blocked: Omit<PreviewBlockedEvent, 'guestId'>) => void;

const LOCAL = `${PREVIEW_SCHEME}:`;
const NETWORK_PROTOCOLS = new Set(['http:', 'https:', 'ws:', 'wss:', LOCAL, 'data:', 'blob:', 'about:']);

const parse = (raw: string): URL | null => (URL.canParse(raw) ? new URL(raw) : null);
const isWeb = (url: URL | null): boolean => url?.protocol === 'http:' || url?.protocol === 'https:';

/**
 * Decides a `<webview>` attach request and overwrites its preferences. Whatever the element asked for, the guest gets
 * no preload, no Node, its own sandboxed context and the preview session.
 */
export function hardenGuest(prefs: WebPreferences, params: Record<string, string>): boolean {
  const src = parse(params.src ?? '');
  if (params.partition !== PREVIEW_PARTITION || !(isWeb(src) || src?.protocol === LOCAL)) return false;
  for (const key of Object.keys(prefs)) delete (prefs as Record<string, unknown>)[key];
  Object.assign(prefs, {
    partition: PREVIEW_PARTITION,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    navigateOnDragDrop: false,
    // Pages may show alert(), but cannot trap the user in a loop of them.
    safeDialogs: true,
    plugins: false,
  } satisfies WebPreferences);
  return true;
}

/** Pure navigation rule. A local file preview stays inside its own grant; a web page never reaches local files. */
function navigationVerdict(current: string, target: string, isMainFrame: boolean): 'allow' | PreviewBlockedEvent['kind'] {
  const from = parse(current);
  const to = parse(target);
  if (!to) return 'protocol';
  if (to.protocol === LOCAL) return from?.protocol === LOCAL && from.hostname === to.hostname ? 'allow' : 'protocol';
  if (isWeb(to)) return isMainFrame && from?.protocol === LOCAL ? 'external-page' : 'allow';
  if (!isMainFrame && (to.protocol === 'about:' || to.protocol === 'blob:' || to.protocol === 'data:')) return 'allow';
  return 'protocol';
}

/** Session-wide denials: permissions, devices, downloads and every request outside the web and granted files. */
export function configurePreviewSession(ses: Session, serve: (request: Request) => Promise<Response>, notify: Notify): void {
  // Pointer lock is the one exception: mouse-look games need it, it takes a click to start and Esc always ends it.
  ses.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === 'pointerLock'));
  ses.setPermissionCheckHandler((_wc, permission) => (permission as string) === 'pointerLock');
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event, item, guest) => {
    event.preventDefault();
    if (guest) notify(guest, { kind: 'download', url: item.getURL() });
  });
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = parse(details.url);
    callback({ cancel: !url || !NETWORK_PROTOCOLS.has(url.protocol) });
  });
  ses.protocol.handle(PREVIEW_SCHEME, serve);
}

/** Per-guest rules: navigation, popups and the shortcuts that would otherwise act on the main window. */
export function guardGuest(guest: WebContents, notify: Notify, showMenu: (params: ContextMenuParams) => void): void {
  const check = (event: { preventDefault(): void }, url: string, isMainFrame: boolean) => {
    const verdict = navigationVerdict(guest.getURL(), url, isMainFrame);
    if (verdict === 'allow') return;
    event.preventDefault();
    notify(guest, { kind: verdict, url });
  };
  guest.on('will-frame-navigate', (event) => check(event, event.url, event.isMainFrame));
  guest.on('will-redirect', (event) => check(event, event.url, event.isMainFrame));
  guest.setWindowOpenHandler(({ url }) => {
    // Links between the pages of one local site open in place; everything else is offered to the user.
    if (parse(url)?.protocol === LOCAL && navigationVerdict(guest.getURL(), url, true) === 'allow')
      void guest.loadURL(url).catch(() => undefined);
    else notify(guest, { kind: isWeb(parse(url)) ? 'popup' : 'protocol', url });
    return { action: 'deny' };
  });
  guest.on('will-attach-webview', (event) => event.preventDefault());
  guest.on('before-input-event', (event, input) => {
    // The app menu's reload would restart the whole window.
    if (input.type !== 'keyDown' || !input.meta || input.alt || input.key.toLowerCase() !== 'r') return;
    event.preventDefault();
    guest.reload();
  });
  guest.on('context-menu', (_event, params) => showMenu(params));
}
