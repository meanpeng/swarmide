/** Shared origin/URL trust helpers used by Electron main and preload (B08). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isTrustedDevOrigin(urlStr: string, devServerUrl: string | null | undefined): boolean {
  if (!urlStr || !devServerUrl) return false;
  try {
    return new URL(urlStr).origin === new URL(devServerUrl).origin;
  } catch {
    return false;
  }
}

export function isTrustedPreloadLocation(
  loc: { protocol: string; hostname: string; origin?: string; href?: string },
  isMainFrame: boolean,
  devServerUrl?: string | null,
): boolean {
  if (!isMainFrame) return false;
  if (loc.protocol === 'file:') return true;
  if (loc.protocol !== 'http:' && loc.protocol !== 'https:') return false;
  return Boolean((devServerUrl && loc.href && isTrustedDevOrigin(loc.href, devServerUrl)) || LOCAL_HOSTS.has(loc.hostname));
}
