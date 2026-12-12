import { useEffect, useState } from 'react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { ChevronLeft, ChevronRight, ImageOff, Loader2, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { closeImageViewer, stepImageViewer, useImageViewerState, useResolvedImage, type ViewerImage } from '../lib/imageViewer';

export function ImageViewer() {
  const state = useImageViewerState();
  const image = state ? (state.images[state.index] ?? null) : null;
  const count = state?.images.length ?? 0;

  return (
    <DialogPrimitive.Root open={state !== null} onOpenChange={(next) => !next && closeImageViewer()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content
          data-testid="image-viewer"
          aria-describedby={undefined}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') {
              e.preventDefault();
              stepImageViewer(1);
            } else if (e.key === 'ArrowLeft') {
              e.preventDefault();
              stepImageViewer(-1);
            }
          }}
          className="fixed inset-0 z-50 flex flex-col outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0"
        >
          <div className="flex h-12 shrink-0 items-center justify-between gap-3 pl-24 pr-4 text-white/85">
            <DialogPrimitive.Title className="min-w-0 truncate text-ui font-medium">
              {image?.name ?? '图片'}
              {count > 1 && (
                <span className="ml-2 text-xs font-normal tabular-nums text-white/55">
                  {(state?.index ?? 0) + 1} / {count}
                </span>
              )}
            </DialogPrimitive.Title>
            <DialogPrimitive.Close
              aria-label="关闭图片预览"
              className="inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-white/75 transition-colors hover:bg-white/10 hover:text-white outline-none focus-visible:ring-2 focus-visible:ring-white/50"
            >
              <X className="size-4" />
            </DialogPrimitive.Close>
          </div>
          <div
            className="relative flex min-h-0 flex-1 items-center justify-center px-14 pb-10"
            onClick={(e) => {
              if (e.target === e.currentTarget) closeImageViewer();
            }}
          >
            {image && <ViewerStage key={`${state?.index}-${image.path ?? image.src}`} image={image} />}
            {count > 1 &&
              ([-1, 1] as const).map((delta) => (
                <button
                  key={delta}
                  type="button"
                  onClick={() => stepImageViewer(delta)}
                  aria-label={delta < 0 ? '上一张' : '下一张'}
                  className={cn(
                    'absolute top-1/2 inline-flex size-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full bg-white/10 text-white/85 transition-colors hover:bg-white/20 outline-none focus-visible:ring-2 focus-visible:ring-white/50',
                    delta < 0 ? 'left-3' : 'right-3',
                  )}
                >
                  {delta < 0 ? <ChevronLeft className="size-5" /> : <ChevronRight className="size-5" />}
                </button>
              ))}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

function ViewerStage({ image }: { image: ViewerImage }) {
  const resolved = useResolvedImage(image.src, image.path ?? null);
  const [actualSize, setActualSize] = useState(false);
  useEffect(() => setActualSize(false), [image]);

  if (resolved.status === 'loading') return <Loader2 className="size-6 animate-spin text-white/60" aria-label="正在载入图片" />;
  if (resolved.status === 'failed') {
    return (
      <div className="flex flex-col items-center gap-2 text-ui text-white/70">
        <ImageOff className="size-6" />
        <span>无法载入这张图片</span>
        {image.path && <span className="max-w-[60vw] truncate font-mono text-xs text-white/45">{image.path}</span>}
      </div>
    );
  }
  return (
    <div className={cn('max-h-full max-w-full', actualSize ? 'overflow-auto' : 'flex items-center justify-center')}>
      <img
        src={resolved.src}
        alt={image.name}
        draggable={false}
        onClick={() => setActualSize((v) => !v)}
        title={actualSize ? '点击适应窗口' : '点击查看原始尺寸'}
        className={cn(
          'select-none rounded-md shadow-2xl',
          actualSize ? 'max-w-none cursor-zoom-out' : 'max-h-[calc(100vh-7rem)] max-w-full cursor-zoom-in object-contain',
        )}
      />
    </div>
  );
}
