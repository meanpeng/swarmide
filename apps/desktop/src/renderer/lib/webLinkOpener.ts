import { isLoopbackUrl, normalizeAddress } from '../../shared/preview';

type InAppPreview = (url: string) => boolean;
let inApp: InAppPreview | null = null;

export function registerInAppPreview(fn: InAppPreview): () => void {
  inApp = fn;
  return () => {
    if (inApp === fn) inApp = null;
  };
}

/** The main process hands http(s) windows to the system browser and denies everything else. */
export const openInBrowser = (url: string): void => void window.open(url, '_blank', 'noreferrer');

export function openInPreview(url: string): void {
  const target = normalizeAddress(url);
  if (!target || !inApp?.(target)) openInBrowser(url);
}

/** Default action of a web link: servers on this machine open in the app, the rest of the web in the system browser. */
export const openWebLink = (url: string): void => (isLoopbackUrl(url) ? openInPreview(url) : openInBrowser(url));
