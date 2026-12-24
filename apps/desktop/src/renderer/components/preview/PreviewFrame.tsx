import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { AlertTriangle, X } from '@/lib/icons';
import { Button } from '@/components/ui';
import { PREVIEW_PARTITION, type PreviewBlockedEvent } from '../../../shared/preview';
import { openInBrowser, openInPreview } from '../../lib/webLinkOpener';

/** The part of Electron's `<webview>` element the preview uses. */
interface GuestElement extends HTMLElement {
  src: string;
  reload(): void;
  stop(): void;
  goBack(): void;
  goForward(): void;
  canGoBack(): boolean;
  canGoForward(): boolean;
  getWebContentsId(): number;
}

export interface PreviewNavState {
  url: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface PreviewControls {
  load(url: string): void;
  reload(): void;
  stop(): void;
  back(): void;
  forward(): void;
}

const ABORTED = -3;
const LOAD_ERRORS: Record<number, string> = {
  [-7]: '连接超时，服务没有响应',
  [-21]: '网络发生变化，请重试',
  [-100]: '连接被服务关闭',
  [-101]: '连接被重置',
  [-102]: '连接被拒绝。本机服务可能还没启动，或端口不对',
  [-105]: '找不到这个地址，请检查域名',
  [-106]: '当前没有网络连接',
  [-109]: '无法连接到这个地址',
  [-118]: '连接超时，服务没有响应',
  [-310]: '页面重定向次数过多',
  [-311]: '页面想跳转到受限地址，已停止加载',
  [-312]: '这个端口出于安全原因被禁用',
  [-324]: '服务没有返回任何内容',
};

function describeLoadError(code: number, description: string): string {
  if (LOAD_ERRORS[code]) return LOAD_ERRORS[code];
  if (code <= -200 && code > -300) return `证书不受信任，已停止加载（${description}）`;
  return `页面加载失败（${description || code}）`;
}

const BLOCKED_TEXT: Record<PreviewBlockedEvent['kind'], string> = {
  popup: '页面想打开新窗口',
  'external-page': '页面想跳转到外部网址',
  download: '已拦截页面发起的下载',
  protocol: '已拦截页面打开其他应用或受限地址',
};

/**
 * One sandboxed preview guest. Unmounting destroys the guest process, which is what stops its sound and frees it, so
 * callers only keep this mounted while the preview is on screen. `src` is the first address; later ones go through `controls`.
 */
export function PreviewFrame({
  src,
  controls,
  onState,
}: {
  src: string;
  controls: Ref<PreviewControls>;
  onState?: (s: PreviewNavState) => void;
}) {
  const ref = useRef<HTMLElement | null>(null);
  const [first] = useState(src);
  const [error, setError] = useState<{ url: string; text: string } | null>(null);
  const [blocked, setBlocked] = useState<PreviewBlockedEvent | null>(null);
  const report = useRef(onState);
  report.current = onState;
  const guest = () => ref.current as GuestElement | null;

  const load = (url: string) => {
    setError(null);
    setBlocked(null);
    const el = guest();
    if (el) el.src = url;
  };
  useImperativeHandle(controls, () => ({
    load,
    reload: () => (error ? load(error.url) : guest()?.reload()),
    stop: () => guest()?.stop(),
    back: () => guest()?.goBack(),
    forward: () => guest()?.goForward(),
  }));

  useEffect(() => {
    const el = guest();
    if (!el) return;
    let url = first;
    let loading = true;
    let ready = false;
    const publish = () => report.current?.({ url, loading, canGoBack: ready && el.canGoBack(), canGoForward: ready && el.canGoForward() });
    const on = (name: string, fn: (e: Event & Record<string, unknown>) => void) => {
      const listener = fn as unknown as EventListener;
      el.addEventListener(name, listener);
      return () => el.removeEventListener(name, listener);
    };
    const navigated = (e: Event & Record<string, unknown>) => {
      if (e.isMainFrame === false) return;
      url = String(e.url);
      publish();
    };
    const offs = [
      on('dom-ready', () => {
        ready = true;
        publish();
      }),
      on('did-start-loading', () => {
        loading = true;
        setError(null);
        publish();
      }),
      on('did-stop-loading', () => {
        loading = false;
        publish();
      }),
      on('did-navigate', navigated),
      on('did-navigate-in-page', navigated),
      on('did-fail-load', (e) => {
        if (!e.isMainFrame || e.errorCode === ABORTED) return;
        url = String(e.validatedURL || url);
        setError({ url, text: describeLoadError(Number(e.errorCode), String(e.errorDescription ?? '')) });
        publish();
      }),
      on('render-process-gone', () => {
        loading = false;
        setError({ url, text: '页面进程已崩溃或内存不足' });
        publish();
      }),
    ];
    const offBlocked = window.swarmDesktop?.onPreviewBlocked?.((event) => {
      if (ready && event.guestId === el.getWebContentsId()) setBlocked(event);
    });
    publish();
    return () => {
      offs.forEach((off) => off());
      offBlocked?.();
    };
  }, [first]);

  const canOpen = blocked && (blocked.kind === 'popup' || blocked.kind === 'external-page');
  return (
    <div className="relative flex h-full min-h-0 flex-1 flex-col" data-testid="preview-frame">
      {blocked && (
        <div role="status" className="flex shrink-0 items-center gap-2 border-b border-border bg-muted px-3 py-1.5 text-xs">
          <span className="shrink-0">{BLOCKED_TEXT[blocked.kind]}</span>
          <span className="min-w-0 flex-1 truncate text-muted-foreground" title={blocked.url}>
            {blocked.url}
          </span>
          {canOpen && (
            <>
              <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => openInPreview(blocked.url)}>
                在预览中打开
              </Button>
              <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => openInBrowser(blocked.url)}>
                用系统浏览器打开
              </Button>
            </>
          )}
          <Button variant="ghost" size="icon-sm" className="size-6" aria-label="关闭提示" onClick={() => setBlocked(null)}>
            <X className="size-3.5" />
          </Button>
        </div>
      )}
      <webview
        ref={ref}
        src={first}
        partition={PREVIEW_PARTITION}
        className="min-h-0 flex-1"
        // Pages without a background of their own expect a white canvas in either theme.
        style={{ backgroundColor: 'white' }}
        data-testid="preview-guest"
      />
      {error && (
        <div
          role="alert"
          className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background p-6 text-center text-ui"
        >
          <AlertTriangle className="size-5 text-warning-subtle-foreground" />
          <p>{error.text}</p>
          <p className="max-w-full truncate text-xs text-muted-foreground">{error.url}</p>
          <Button size="sm" variant="outline" onClick={() => load(error.url)}>
            重试
          </Button>
        </div>
      )}
    </div>
  );
}
