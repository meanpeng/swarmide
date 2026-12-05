import { useEffect, useState, useSyncExternalStore } from 'react';
import { parseLocalFileLink } from './localFileLink';

export interface ViewerImage {
  src: string | null;
  path?: string;
  name: string;
}

export interface ViewerState {
  images: ViewerImage[];
  index: number;
}

let state: ViewerState | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

export function openImageViewer(next: ViewerState): void {
  if (next.images.length === 0) return;
  state = { images: next.images, index: Math.max(0, Math.min(next.index, next.images.length - 1)) };
  emit();
}

export function closeImageViewer(): void {
  state = null;
  emit();
}

export function stepImageViewer(delta: number): void {
  if (!state || state.images.length < 2) return;
  const n = state.images.length;
  state = { ...state, index: (state.index + delta + n) % n };
  emit();
}

export function useImageViewerState(): ViewerState | null {
  return useSyncExternalStore(
    (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
    () => state,
  );
}

const dataUrlCache = new Map<string, string>();
const failedPaths = new Set<string>();

export const cacheImageDataUrl = (filePath: string, dataUrl: string): void => { dataUrlCache.set(filePath, dataUrl); };
export const localImagePath = (src: string | undefined | null): string | null => (src ? parseLocalFileLink(src)?.path ?? null : null);

export type ImageLoadState = { status: 'loading' } | { status: 'ready'; src: string } | { status: 'failed' };

function resolveSync(src: string | null, path: string | null): ImageLoadState {
  if (src) return { status: 'ready', src };
  if (!path) return { status: 'failed' };
  const cached = dataUrlCache.get(path);
  if (cached) return { status: 'ready', src: cached };
  return failedPaths.has(path) ? { status: 'failed' } : { status: 'loading' };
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
    void read(path)
      .then((url) => {
        if (cancelled) return;
        if (url) {
          dataUrlCache.set(path, url);
          setResult({ status: 'ready', src: url });
        } else {
          failedPaths.add(path);
          setResult({ status: 'failed' });
        }
      })
      .catch(() => { if (!cancelled) setResult({ status: 'failed' }); });
    return () => { cancelled = true; };
  }, [src, path]);

  return result;
}
