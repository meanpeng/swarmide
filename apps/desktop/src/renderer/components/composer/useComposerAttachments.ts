import { useCallback, useState } from 'react';
import type { AbsPath, DraftAttachment, TaskId } from '@swarmide/shared';
import { cacheAttachmentPreview } from '../AttachmentStrip';
import { IMAGE_EXT_RE, readFileAsBase64 } from './SeatMentionNode';

export interface UseComposerAttachmentsParams {
  draftVersionRef: React.MutableRefObject<number>;
  setSendError: (err: string | null) => void;
  setAddMenuOpen: (open: boolean) => void;
  effectiveProjectDir: string | null;
  activeTaskId: TaskId | null;
  pushNotice: (level: 'info' | 'warn' | 'error', message: string, taskId?: TaskId | null) => void;
}

async function saveImageFile(file: File, prefix: 'clip' | 'drop'): Promise<DraftAttachment | null> {
  try {
    const { base64, dataUrl } = await readFileAsBase64(file);
    if (!base64) return null;
    const mimeType = file.type || 'image/png';
    const saved = window.swarmDesktop?.saveClipboardImage
      ? await window.swarmDesktop.saveClipboardImage({ base64, mimeType, name: file.name || undefined })
      : ({
          id: `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: 'image',
          name: file.name || `screenshot-${Date.now()}.png`,
          path: `/tmp/${prefix === 'clip' ? `clipboard-${Date.now()}.png` : file.name}` as AbsPath,
          mimeType,
          sizeBytes: file.size,
        } as DraftAttachment);
    if (saved) cacheAttachmentPreview(saved.path, dataUrl);
    return saved ?? null;
  } catch {
    return null;
  }
}

export function useComposerAttachments({
  draftVersionRef,
  setSendError,
  setAddMenuOpen,
  effectiveProjectDir,
  activeTaskId,
  pushNotice,
}: UseComposerAttachmentsParams) {
  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [dragOver, setDragOver] = useState(false);

  const appendAttachments = useCallback(
    (incoming: DraftAttachment[]) => {
      if (incoming.length === 0) return;
      draftVersionRef.current++;
      setSendError(null);
      setAttachments((prev) => {
        const seen = new Set(prev.map((a) => a.path));
        const next = [...prev];
        for (const item of incoming)
          if (!seen.has(item.path)) {
            seen.add(item.path);
            next.push(item);
          }
        return next;
      });
    },
    [draftVersionRef, setSendError],
  );

  const removeAttachment = useCallback(
    (id: string) => {
      draftVersionRef.current++;
      setAttachments((prev) => prev.filter((a) => a.id !== id));
    },
    [draftVersionRef],
  );

  const handlePaste = useCallback(
    async (e: React.ClipboardEvent<HTMLDivElement>) => {
      const imageItems = Array.from(e.clipboardData?.items ?? []).filter((it) => it.kind === 'file' && it.type.startsWith('image/'));
      if (imageItems.length === 0) return;
      e.preventDefault();
      const added: DraftAttachment[] = [];
      for (const item of imageItems) {
        const file = item.getAsFile();
        const saved = file ? await saveImageFile(file, 'clip') : null;
        if (saved) added.push(saved);
      }
      appendAttachments(added);
    },
    [appendAttachments],
  );

  const handleDrop = useCallback(
    async (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      setDragOver(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      const added: DraftAttachment[] = [];
      for (const file of files) {
        const nativePath = window.swarmDesktop?.getPathForFile?.(file) ?? null;
        const isImg = file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name);
        if (nativePath) {
          added.push({
            id: `drop_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            kind: isImg ? 'image' : 'file',
            name: file.name,
            path: nativePath as AbsPath,
            mimeType: file.type || undefined,
            sizeBytes: file.size || undefined,
          });
        } else if (isImg) {
          const saved = await saveImageFile(file, 'drop');
          if (saved) added.push(saved);
        }
      }
      appendAttachments(added);
    },
    [appendAttachments],
  );

  const handlePickNativeFiles = useCallback(
    async (imagesOnly: boolean) => {
      setAddMenuOpen(false);
      if (!window.swarmDesktop?.pickFiles) {
        pushNotice('info', '原生文件选择器仅在桌面应用模式下可用（也可以直接拖拽或粘贴截图）', activeTaskId);
        return;
      }
      appendAttachments(await window.swarmDesktop.pickFiles({ imagesOnly, defaultPath: effectiveProjectDir ?? undefined }));
    },
    [activeTaskId, appendAttachments, effectiveProjectDir, pushNotice, setAddMenuOpen],
  );

  return {
    attachments,
    setAttachments,
    dragOver,
    setDragOver,
    appendAttachments,
    removeAttachment,
    handlePaste,
    handleDrop,
    handlePickNativeFiles,
  };
}
