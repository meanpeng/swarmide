import { useEffect, useState, type Ref } from 'react';
import { EmptyState } from '@/components/ui';
import { PreviewFrame, type PreviewControls } from '../preview/PreviewFrame';
import { errorMessage } from '../shared';

/** Shows a finished file (page, video, audio) live. The file grant lasts exactly as long as this is mounted. */
export function ArtifactPreview({ root, path, controls }: { root: string; path: string; controls: Ref<PreviewControls> }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const desktop = window.swarmDesktop;
    if (!desktop?.previewOpen) {
      setError('当前环境不支持成品预览');
      return;
    }
    let closed = false;
    let granted: string | null = null;
    const release = () => {
      if (granted) void desktop.previewRelease?.(granted);
    };
    desktop.previewOpen(root, path).then(
      (r) => {
        if (r.ok) granted = r.url;
        if (closed) release();
        else if (r.ok) setUrl(r.url);
        else setError(r.error);
      },
      (e) => {
        if (!closed) setError(errorMessage(e));
      },
    );
    return () => {
      closed = true;
      release();
    };
  }, [root, path]);
  if (error)
    return (
      <div role="alert" className="p-6 text-center text-ui text-destructive-subtle-foreground">
        {error}
      </div>
    );
  return url ? <PreviewFrame src={url} controls={controls} /> : <EmptyState>正在打开预览…</EmptyState>;
}
