import { openLocalFile } from '../lib/localFileOpener';
import { useEffect, useState } from 'react';
import { FileCode2, FileText, Image as ImageIcon, X } from '@/lib/icons';
import type { DraftAttachment } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { openImageViewer } from '../lib/imageViewer';

const dataUrlCache = new Map<string, string>();
const CODE_EXT_RE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|css|html|json|md|yml|yaml|sh|sql)$/i;

export function cacheAttachmentPreview(filePath: string, dataUrl: string): void {
  dataUrlCache.set(filePath, dataUrl);
}

function ImageThumbChip({
  att,
  onRemove,
  onPreview,
  compact,
}: {
  att: DraftAttachment;
  onRemove?: (id: string) => void;
  onPreview: (url: string | null, att: DraftAttachment) => void;
  compact?: boolean;
}) {
  const [src, setSrc] = useState<string | null>(() => dataUrlCache.get(att.path) ?? null);
  useEffect(() => {
    const cached = dataUrlCache.get(att.path);
    if (cached) {
      setSrc(cached);
      return;
    }
    let cancelled = false;
    void window.swarmDesktop?.readImageDataUrl?.(att.path).then((res) => {
      if (!cancelled && res) {
        dataUrlCache.set(att.path, res);
        setSrc(res);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [att.path]);

  return (
    <div
      data-testid={`attachment-chip-${att.id}`}
      className={`group relative inline-flex items-center gap-1.5 overflow-hidden rounded-xl bg-muted transition-colors hover:border-input ${compact ? 'pr-2' : 'pr-2.5'}`}
    >
      <button
        type="button"
        onClick={() => onPreview(src, att)}
        className="flex cursor-pointer items-center gap-2 text-left"
        title={att.path}
      >
        <div className={`${compact ? 'size-9' : 'size-11'} flex shrink-0 items-center justify-center overflow-hidden bg-muted`}>
          {src ? (
            <img src={src} alt={att.name} className="h-full w-full object-cover" />
          ) : (
            <ImageIcon className="size-4 text-muted-foreground" />
          )}
        </div>
        <div className="min-w-0 max-w-[140px] py-1">
          <div className="truncate text-xs font-medium text-foreground">{att.name}</div>
          <div className="text-xs text-muted-foreground">
            {att.sizeBytes ? `${Math.max(1, Math.round(att.sizeBytes / 1024))} KB` : '图片'}
          </div>
        </div>
      </button>
      {onRemove && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          onClick={() => onRemove(att.id)}
          className="ml-0.5 size-5 rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
          aria-label={`移除 ${att.name}`}
        >
          <X className="size-3" />
        </Button>
      )}
    </div>
  );
}

export function AttachmentStrip({
  attachments,
  onRemove,
  compact = false,
  className = '',
}: {
  attachments: DraftAttachment[];
  onRemove?: (id: string) => void;
  compact?: boolean;
  className?: string;
}) {
  if (attachments.length === 0) return null;
  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`} data-testid="attachment-strip">
      {attachments.map((att) =>
        att.kind === 'image' ? (
          <ImageThumbChip
            key={att.id}
            att={att}
            compact={compact}
            onRemove={onRemove}
            onPreview={(url, item) => {
              const images = attachments.filter((a) => a.kind === 'image');
              openImageViewer({
                images: images.map((a) => ({
                  src: a.id === item.id ? url : (dataUrlCache.get(a.path) ?? null),
                  path: a.path,
                  name: a.name,
                })),
                index: images.findIndex((a) => a.id === item.id),
              });
            }}
          />
        ) : (
          <div
            key={att.id}
            data-testid={`attachment-chip-${att.id}`}
            className="inline-flex max-w-[260px] items-center gap-1.5 rounded-md bg-muted px-2.5 py-1 text-xs text-foreground"
            title={att.path}
          >
            <button type="button" className="flex items-center gap-1.5 min-w-0 hover:underline" onClick={() => openLocalFile(att.path)}>
              {CODE_EXT_RE.test(att.name) ? (
                <FileCode2 className="size-3.5 shrink-0 text-info-subtle-foreground" />
              ) : (
                <FileText className="size-3.5 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate font-mono text-xs">{att.relativePath ?? att.name}</span>
            </button>
            {onRemove && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                onClick={() => onRemove(att.id)}
                className="ml-0.5 size-5 rounded-full text-muted-foreground hover:bg-accent hover:text-foreground"
                aria-label={`移除 ${att.name}`}
              >
                <X className="size-3" />
              </Button>
            )}
          </div>
        ),
      )}
    </div>
  );
}
