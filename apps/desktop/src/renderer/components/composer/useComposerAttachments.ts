import { errorMessage } from '../shared';
import { useDraftBook } from './drafts';
import { useCallback, useState, useEffect, useRef } from 'react';
import { transferFiles, clipboardContent } from './clipboard';
import type { AbsPath, DraftAttachment, TaskId } from '@swarmide/shared';
import { cacheAttachmentPreview } from '../AttachmentStrip';
import { IMAGE_EXT_RE, readFileAsBase64 } from './SeatMentionNode';

export interface UseComposerAttachmentsParams {
  setAddMenuOpen: (open: boolean) => void;
  effectiveProjectDir: string | null;
  activeTaskId: TaskId | null;
  pushNotice: (level: 'info' | 'warn' | 'error', message: string, taskId?: TaskId | null) => void;
}

export function useComposerAttachments({ setAddMenuOpen, effectiveProjectDir, activeTaskId, pushNotice }: UseComposerAttachmentsParams) {
  const book = useDraftBook();
  const [dragOver, setDragOver] = useState(false);
  const appendAttachments = useCallback(
    (incoming: DraftAttachment[]) => {
      if (!incoming.length) return;
      book.updateStatus(activeTaskId, { error: null });
      book.append(activeTaskId, { attachments: incoming });
    },
    [activeTaskId, book],
  );
  const removeAttachment = (id: string) => {
    const draft = book.get(activeTaskId);
    book.write(activeTaskId, { ...draft, attachments: draft.attachments.filter((a) => a.id !== id) });
  };

  const attachFiles = useCallback(
    async (files: ReturnType<typeof transferFiles>) => {
      const added: DraftAttachment[] = [];
      for (const { file, path } of files) {
        const image = file.type.startsWith('image/') || IMAGE_EXT_RE.test(file.name);
        if (path) {
          added.push({
            id: crypto.randomUUID(),
            kind: image ? 'image' : 'file',
            name: file.name,
            path: path as AbsPath,
            mimeType: file.type || undefined,
            sizeBytes: file.size,
          });
        } else if (!image) {
          pushNotice('warn', '无法获取 ' + file.name + ' 的路径，请拖入或选择本地文件', activeTaskId);
        } else if (file.size > 20 * 1024 * 1024) {
          pushNotice('warn', '图片超过 20 MB，请压缩后再试', activeTaskId);
        } else {
          try {
            const { base64, dataUrl } = await readFileAsBase64(file);
            const saved =
              base64 &&
              (await window.swarmDesktop?.saveClipboardImage?.({
                base64,
                mimeType: file.type || 'image/png',
                name: file.name || undefined,
              }));
            if (!saved) throw new Error('请检查图片和磁盘空间');
            cacheAttachmentPreview(saved.path, dataUrl);
            added.push(saved);
          } catch (err) {
            pushNotice('error', '保存图片失败：' + errorMessage(err), activeTaskId);
          }
        }
      }
      appendAttachments(added);
    },
    [appendAttachments, pushNotice, activeTaskId],
  );

  const plainPaste = useRef(false);
  const saveText = async (text: string) => {
    try {
      const desktop: undefined | (typeof window.swarmDesktop & { saveClipboardText?(text: string): Promise<DraftAttachment> }) =
        window.swarmDesktop;
      if (!desktop?.saveClipboardText) throw new Error('当前环境无法保存文本');
      appendAttachments([await desktop.saveClipboardText(text)]);
      pushNotice('info', '粘贴内容超过 32 KB，已转为文本附件。按 ⌘⇧V 可原样粘贴', activeTaskId);
    } catch (err) {
      pushNotice('error', '保存文本失败：' + errorMessage(err) + '。按 ⌘⇧V 可原样粘贴', activeTaskId);
    }
  };
  const handlePaste = (e: React.ClipboardEvent, insert: (text: string) => void) => {
    const { files, text } = clipboardContent(e.clipboardData);
    e.preventDefault();
    e.stopPropagation();
    const plain = plainPaste.current;
    plainPaste.current = false;
    if (files.length) void attachFiles(files);
    else if (!plain && new TextEncoder().encode(text).length > 32 * 1024) void saveText(text);
    else if (text) insert(text);
  };

  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const panel = rootRef.current?.closest<HTMLElement>('[role="tabpanel"]') ?? rootRef.current;
    if (!panel) return;
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const reset = () => {
      clearTimeout(expiry);
      setDragOver(false);
    };
    const over = (e: DragEvent) => {
      if (!e.dataTransfer || (!Array.from(e.dataTransfer.types ?? []).includes('Files') && !e.dataTransfer.files?.length)) return;
      e.preventDefault();
      clearTimeout(expiry);
      expiry = setTimeout(reset, 1500);
      setDragOver(!(e.target instanceof Element && e.target.closest('[data-testid="ask-user-custom-input"]')));
    };
    const leave = (e: DragEvent) => {
      if (!(e.relatedTarget instanceof Node && panel.contains(e.relatedTarget))) reset();
    };
    const drop = (e: DragEvent) => {
      reset();
      if (!e.dataTransfer || (e.target instanceof Element && e.target.closest('[data-testid="ask-user-custom-input"]'))) return;
      const files = transferFiles(e.dataTransfer);
      if (!files.length) return;
      e.preventDefault();
      e.stopPropagation();
      void attachFiles(files);
    };
    panel.addEventListener('dragover', over, true);
    panel.addEventListener('dragleave', leave, true);
    panel.addEventListener('drop', drop, true);
    window.addEventListener('dragend', reset, true);
    window.addEventListener('drop', reset, true);
    window.addEventListener('blur', reset);
    return () => {
      clearTimeout(expiry);
      panel.removeEventListener('dragover', over, true);
      panel.removeEventListener('dragleave', leave, true);
      panel.removeEventListener('drop', drop, true);
      window.removeEventListener('dragend', reset, true);
      window.removeEventListener('drop', reset, true);
      window.removeEventListener('blur', reset);
    };
  }, [attachFiles]);

  const handlePickNativeFiles = useCallback(
    async (imagesOnly: boolean) => {
      setAddMenuOpen(false);
      if (!window.swarmDesktop?.pickFiles) {
        pushNotice('info', '原生文件选择器仅在桌面应用模式下可用（也可以直接拖拽或粘贴截图）', activeTaskId);
        return;
      }
      try {
        appendAttachments(await window.swarmDesktop.pickFiles({ imagesOnly, defaultPath: effectiveProjectDir ?? undefined }));
      } catch (err) {
        pushNotice('error', '选择文件失败：' + errorMessage(err), activeTaskId);
      }
    },
    [activeTaskId, appendAttachments, effectiveProjectDir, pushNotice, setAddMenuOpen],
  );

  return {
    attachments: book.get(activeTaskId).attachments,
    dragOver,

    appendAttachments,
    removeAttachment,
    plainPaste,
    handlePaste,
    rootRef,
    handlePickNativeFiles,
  };
}
