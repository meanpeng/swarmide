import { createContext, useContext, type MouseEvent } from 'react';
import { ImageOff } from 'lucide-react';
import { cn } from '@/lib/utils';
import { openImageViewer, useResolvedImage, type ViewerImage } from '../lib/imageViewer';

/** 为 true 时，渲染内容里引用的本机绝对路径/file: 图片一律不加载（用于项目文件预览，守住项目目录边界）。 */
export const BlockLocalImagesContext = createContext(false);

/**
 * Image inside an agent reply. Sizing follows T3 Code's ChatMarkdownImage (MIT,
 * github.com/pingdotgg/t3code): bounded (23rem × 18rem here, so two landscape shots fit side by side), thin border, inline so consecutive images sit
 * side by side. Clicking opens every image of the same message as a gallery.
 */
export function MarkdownImage({ src, alt, localPath }: { src: string | null; alt: string; localPath: string | null }) {
  const blocked = useContext(BlockLocalImagesContext) && Boolean(localPath);
  const resolved = useResolvedImage(localPath ? null : src, blocked ? null : localPath);
  const name = alt.trim() || (localPath ?? src ?? '').split('/').pop() || '图片';

  const open = (e: MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const root = e.currentTarget.closest('[data-testid="swarm-markdown"]') ?? e.currentTarget.parentElement;
    const nodes = Array.from(root?.querySelectorAll<HTMLElement>('[data-viewer-image]') ?? []);
    const images: ViewerImage[] = nodes.map((n) => ({
      src: n.dataset.viewerSrc || null,
      path: n.dataset.viewerPath || undefined,
      name: n.dataset.viewerName || '图片',
    }));
    const index = Math.max(0, nodes.indexOf(e.currentTarget));
    openImageViewer(images.length > 0 ? { images, index } : { images: [{ src, path: localPath ?? undefined, name }], index: 0 });
  };

  if (blocked || resolved.status === 'failed') {
    return (
      <span
        data-testid="markdown-image-failed"
        title={localPath ?? src ?? undefined}
        className="mr-2 mb-2 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border bg-muted/50 px-2 py-1 align-top text-xs text-muted-foreground"
      >
        <ImageOff className="size-3.5 shrink-0" />
        <span className="truncate">图片无法载入 · {name}</span>
      </span>
    );
  }

  return (
    <button
      type="button"
      data-testid="markdown-image"
      data-viewer-image=""
      data-viewer-src={localPath ? '' : src ?? ''}
      data-viewer-path={localPath ?? ''}
      data-viewer-name={name}
      onClick={open}
      title={name}
      aria-label={`查看图片：${name}`}
      className="mr-2 mb-2 inline-block max-w-[min(100%,23rem)] cursor-zoom-in overflow-hidden rounded-lg border border-border/70 bg-muted/60 align-top outline-none transition-[border-color,box-shadow] hover:border-input hover:shadow-sm focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      {resolved.status === 'ready' ? (
        <img
          src={resolved.src}
          alt={alt}
          draggable={false}
          decoding="async"
          loading="lazy"
          className="block h-auto max-h-[18rem] w-auto max-w-full object-contain"
        />
      ) : (
        <span aria-label="正在载入图片" className={cn('block aspect-video w-56 animate-pulse bg-muted')} />
      )}
    </button>
  );
}
