/**
 * Shared origin/URL trust helpers used by Electron main and preload (B08)
 * so both sides enforce the exact same trusted development and production origins.
 */

export function isTrustedDevOrigin(urlStr: string, devServerUrl: string | null | undefined): boolean {
  if (!urlStr || !devServerUrl) return false;
  try {
    return new URL(urlStr).origin === new URL(devServerUrl).origin;
  } catch {
    return false;
  }
}

export function isTrustedPreloadLocation(
  locationLike: { protocol: string; hostname: string; origin?: string; href?: string },
  isMainFrame: boolean,
  devServerUrl?: string | null,
): boolean {
  if (!isMainFrame) {
    return false;
  }
  if (locationLike.protocol === 'file:') {
    return true;
  }
  if (locationLike.protocol === 'http:' || locationLike.protocol === 'https:') {
    if (devServerUrl && locationLike.href && isTrustedDevOrigin(locationLike.href, devServerUrl)) {
      return true;
    }
    if (
      locationLike.hostname === 'localhost' ||
      locationLike.hostname === '127.0.0.1' ||
      locationLike.hostname === '[::1]'
    ) {
      return true;
    }
  }
  return false;
}
