import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, ExternalLink, RefreshCw, X } from '@/lib/icons';
import { Button, EmptyState, Input } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { useShallowSwarm } from '../useShallowSelector';
import { useWorkspaceValue } from '../diff/workspaceMemory';
import { normalizeAddress } from '../../../shared/preview';
import { openInBrowser } from '../../lib/webLinkOpener';
import { PreviewFrame, type PreviewControls, type PreviewNavState } from './PreviewFrame';

/** 「预览」 tab. Each task remembers its last address; the page itself only lives while the tab is on screen. */
export function WebPreviewView() {
  const taskId = useShallowSwarm((s) => ({ id: s.activeTaskId })).id;
  if (!taskId) return <EmptyState variant="page">先选择或新建一个任务，再预览网页</EmptyState>;
  return <TaskWebPreview key={taskId} taskId={taskId} />;
}

function TaskWebPreview({ taskId }: { taskId: string }) {
  const { clearPreviewRequest } = useSwarmActions();
  const { request } = useShallowSwarm((s) => ({ request: s.previewRequest }));
  const [current, setCurrent] = useWorkspaceValue<string | null>(`web-preview:${taskId}`, null);
  const [address, setAddress] = useState(current ?? '');
  const [invalid, setInvalid] = useState(false);
  const [nav, setNav] = useState<PreviewNavState | null>(null);
  const controls = useRef<PreviewControls>(null);
  const editing = useRef(false);

  const open = (url: string) => {
    setAddress(url);
    setInvalid(false);
    // The first address mounts the guest; later ones navigate it and keep its history.
    controls.current?.load(url);
    setCurrent(url);
  };
  useEffect(() => {
    if (!request) return;
    clearPreviewRequest();
    open(request.url);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.nonce]);

  const onState = (next: PreviewNavState) => {
    setNav(next);
    setCurrent(next.url);
    if (!editing.current) setAddress(next.url);
  };
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const url = normalizeAddress(address);
    if (!url) {
      setInvalid(true);
      return;
    }
    editing.current = false;
    open(url);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="web-preview">
      <form onSubmit={submit} className="flex h-11 shrink-0 items-center gap-0.5 px-2.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="后退"
          title="后退"
          disabled={!nav?.canGoBack}
          onClick={() => controls.current?.back()}
        >
          <ArrowLeft className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="前进"
          title="前进"
          disabled={!nav?.canGoForward}
          onClick={() => controls.current?.forward()}
        >
          <ArrowRight className="size-3.5" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={nav?.loading ? '停止加载' : '刷新页面'}
          title={nav?.loading ? '停止加载' : '刷新页面'}
          disabled={!current}
          onClick={() => (nav?.loading ? controls.current?.stop() : controls.current?.reload())}
        >
          {nav?.loading ? <X className="size-3.5" /> : <RefreshCw className="size-3.5" />}
        </Button>
        <Input
          value={address}
          onChange={(e) => {
            editing.current = true;
            setInvalid(false);
            setAddress(e.target.value);
          }}
          onFocus={(e) => e.target.select()}
          onBlur={() => {
            editing.current = false;
          }}
          aria-label="网页地址"
          aria-invalid={invalid}
          placeholder="输入网址，例如 localhost:5173"
          spellCheck={false}
          className="mx-1 h-7 min-w-0 flex-1 text-xs"
        />
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="用系统浏览器打开"
          title="用系统浏览器打开"
          disabled={!current}
          onClick={() => current && openInBrowser(current)}
        >
          <ExternalLink className="size-3.5" />
        </Button>
      </form>
      {invalid && (
        <p role="alert" className="px-3.5 pb-2 text-xs text-destructive-subtle-foreground">
          只能打开 http 或 https 地址。本机文件请在「文件」标签里预览
        </p>
      )}
      {current ? (
        <PreviewFrame src={current} controls={controls} onState={onState} />
      ) : (
        <EmptyState variant="page">输入网址，或点击对话和终端里的本机地址，在这里预览网页</EmptyState>
      )}
    </div>
  );
}
