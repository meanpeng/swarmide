import { useEffect, useMemo, useRef } from 'react';
import type { WorkspaceFilePreview } from '@swarmide/shared';
import { artifactKind } from '../../../shared/preview';
import { EmptyState } from '@/components/ui';
import { LinkBaseDirContext, MarkdownContent } from '../MarkdownContent';
import { BlockLocalImagesContext } from '../MarkdownImage';
import { highlightCode, useHighlightLanguage } from '../highlight';

export const isMarkdown = (p: string) => /\.(md|markdown|mdx)$/i.test(p);
const LINE_HEIGHT = 20;
const CODE_PAD_Y = 12;

function CodePreview({ path, content, line }: { path: string; content: string; line?: number }) {
  const lang = useHighlightLanguage(path);
  const html = useMemo(() => (lang ? highlightCode(content, lang) : null), [lang, content]);
  const lineCount = useMemo(() => {
    const n = content.split('\n').length;
    return content.endsWith('\n') ? n - 1 : n;
  }, [content]);
  const ref = useRef<HTMLDivElement | null>(null);
  const target = line && line >= 1 && line <= lineCount ? line : undefined;
  useEffect(() => {
    const el = ref.current;
    if (el && target) el.scrollTop = Math.max(0, CODE_PAD_Y + (target - 1) * LINE_HEIGHT - el.clientHeight / 2);
  }, [target, path]);
  const style = { lineHeight: `${LINE_HEIGHT}px` };
  return (
    <div ref={ref} className="h-full overflow-auto font-mono text-xs" data-testid="file-preview-code">
      <div className="relative flex min-w-max" style={{ paddingTop: CODE_PAD_Y, paddingBottom: CODE_PAD_Y }}>
        {target && (
          <div
            data-testid="file-preview-line-highlight"
            data-line={target}
            className="pointer-events-none absolute inset-x-0 bg-warning-subtle"
            style={{ top: CODE_PAD_Y + (target - 1) * LINE_HEIGHT, height: LINE_HEIGHT }}
          />
        )}
        <pre aria-hidden className="select-none px-3 text-right text-muted-foreground" style={style}>
          {Array.from({ length: lineCount }, (_, i) => i + 1).join('\n')}
        </pre>
        <pre className="pr-4" style={style}>
          {html ? <code dangerouslySetInnerHTML={{ __html: html }} /> : <code>{content}</code>}
        </pre>
      </div>
    </div>
  );
}

/** Text, Markdown and still images as the kernel read them; live artifacts go through ArtifactPreview. */
export function PreviewBody({
  preview,
  absPath,
  showSource,
  line,
}: {
  preview: WorkspaceFilePreview;
  absPath: string;
  showSource: boolean;
  line?: number;
}) {
  if (preview.kind === 'image' && preview.dataUrl) {
    return (
      <div className="flex justify-center p-4">
        <img src={preview.dataUrl} alt={preview.path} data-testid="file-preview-image" className="max-h-full max-w-full object-contain" />
      </div>
    );
  }
  if (artifactKind(preview.path) === 'pdf' && preview.kind !== 'text')
    return <EmptyState>PDF 暂不支持在面板内预览，请点右上角「用默认应用打开」</EmptyState>;
  if (preview.kind === 'binary') return <EmptyState>二进制文件，不支持预览（{preview.sizeBytes} 字节）</EmptyState>;
  if (preview.kind === 'too_large')
    return <EmptyState>文件过大（{(preview.sizeBytes / 1024 / 1024).toFixed(1)} MB），不支持预览</EmptyState>;
  const content = preview.content ?? '';
  if (isMarkdown(preview.path) && !showSource) {
    return (
      <BlockLocalImagesContext.Provider value>
        <div className="overflow-auto p-4" data-testid="file-preview-markdown">
          <LinkBaseDirContext.Provider value={absPath.slice(0, absPath.lastIndexOf('/'))}>
            <MarkdownContent content={content} />
          </LinkBaseDirContext.Provider>
        </div>
      </BlockLocalImagesContext.Provider>
    );
  }
  return <CodePreview path={preview.path} content={content} line={line} />;
}
