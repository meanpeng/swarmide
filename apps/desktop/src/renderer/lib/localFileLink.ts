export interface LocalFileLink {
  path: string;
  line?: number;
}

export function parseLineAnchor(hash: string): number | undefined {
  const m = /^#?L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i.exec(hash.trim());
  const n = m ? Number(m[1]) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** A link written relative to a directory (`./dist/a.html`, `docs/a.md`): no scheme, host, root or bare anchor. */
export const isRelativeFileHref = (href: string): boolean => /^[^/\\#?]/.test(href) && !/^[a-z][a-z0-9+.-]*:/i.test(href);

/** Joins `rel` onto `baseDir`, resolving `.` and `..` segments. */
function resolveFrom(baseDir: string, rel: string): string {
  const out: string[] = [];
  for (const part of `${baseDir}/${rel}`.split('/')) {
    if (part === '..') out.pop();
    else if (part && part !== '.') out.push(part);
  }
  return `/${out.join('/')}`;
}

/** Relative links resolve against `baseDir`; without one they are not local files. */
export function parseLocalFileLink(href: string | undefined | null, baseDir: string | null = null): LocalFileLink | null {
  if (!href) return null;
  const hashIdx = href.indexOf('#');
  const base = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const hash = hashIdx >= 0 ? href.slice(hashIdx) : '';
  let filePath: string;
  try {
    if (/^file:/i.test(base)) {
      const url = new URL(base);
      if (url.host && url.host !== 'localhost') return null;
      filePath = decodeURIComponent(url.pathname).replace(/^\/([A-Za-z]:[\\/])/, '$1');
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(base) && !/^[A-Za-z]:[\\/]/.test(base)) {
      return null;
    } else {
      filePath = decodeURIComponent(base);
      if (baseDir && isRelativeFileHref(base)) filePath = resolveFrom(baseDir, filePath);
    }
  } catch {
    return null;
  }
  const isAbs = (filePath.startsWith('/') && !filePath.startsWith('//')) || /^[A-Za-z]:[\\/]/.test(filePath);
  if (!isAbs || filePath.includes('\0')) return null;
  const line = parseLineAnchor(hash);
  return line === undefined ? { path: filePath } : { path: filePath, line };
}

export const formatLocalFileTitle = (link: LocalFileLink): string => (link.line ? `${link.path}:${link.line}` : link.path);
