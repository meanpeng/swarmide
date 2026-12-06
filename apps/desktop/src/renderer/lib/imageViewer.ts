import { useEffect, useState } from 'react';
import { parseLocalFileLink } from './localFileLink';
import { createExternalStore } from './utils';

export interface ViewerImage {
  src: string | null;
  path?: string;
  name: string;
}

export interface ViewerState {
  images: ViewerImage[];
  index: number;
}

export type ImageLoadState = { status: 'loading' } | { status: 'ready'; src: string } | { status: 'failed' };

const viewerStore = createExternalStore<ViewerState | null>(null);

export function openImageViewer(next: ViewerState): void {
  if (!next.images.length) return;
  viewerStore.set({
    images: next.images,
    index: Math.max(0, Math.min(next.index, next.images.length - 1)),
  });
}

export const closeImageViewer = (): void => viewerStore.set(null);

export function stepImageViewer(delta: number): void {
  const cur = viewerStore.get();
  if (!cur || cur.images.length < 2) return;
  const n = cur.images.length;
  viewerStore.set({ ...cur, index: (cur.index + delta + n) % n });
}

export const useImageViewerState = viewerStore.use;

const dataUrlCache = new Map<string, string>();
const failedPaths = new Set<string>();

export const cacheImageDataUrl = (filePath: string, dataUrl: string): void => {
  dataUrlCache.set(filePath, dataUrl);
};

export const localImagePath = (src: string | undefined | null): string | null =>
  (src ? parseLocalFileLink(src)?.path ?? null : null);

function resolveSync(src: string | null, path: string | null): ImageLoadState {
  if (src) return { status: 'ready', src };
  if (!path) return { status: 'failed' };
  const cached = dataUrlCache.get(path);
  return cached ? { status: 'ready', src: cached } : failedPaths.has(path) ? { status: 'failed' } : { status: 'loading' };
}

export function useResolvedImage(src: string | null, path: string | null): ImageLoadState {
  const [result, setResult] = useState<ImageLoadState>(() => resolveSync(src, path));

  useEffect(() => {
    const now = resolveSync(src, path);
    setResult(now);
    if (now.status !== 'loading' || !path) return;
    const read = window.swarmDesktop?.readImageDataUrl;
    if (!read) {
      setResult({ status: 'failed' });
      return;
    }
    let cancelled = false;
    void read(path).then(
      (url) => {
        if (cancelled) return;
        if (url) {
          dataUrlCache.set(path, url);
          setResult({ status: 'ready', src: url });
        } else {
          failedPaths.add(path);
          setResult({ status: 'failed' });
        }
      },
      () => {
        if (!cancelled) setResult({ status: 'failed' });
      },
    );
    return () => { cancelled = true; };
  }, [src, path]);

  return result;
}
