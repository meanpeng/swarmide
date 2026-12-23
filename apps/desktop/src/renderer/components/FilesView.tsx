import { useWorkspaceValue, useWorkspaceRefresh } from './diff/workspaceMemory';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, FileText, Folder, FolderOpen, RefreshCw } from '@/lib/icons';
import type { WorkspaceDirEntry, WorkspaceFileEntry, WorkspaceFilePreview } from '@swarmide/shared';
import { Button, Input, EmptyState } from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { LinkBaseDirContext, MarkdownContent } from './MarkdownContent';
import { BlockLocalImagesContext } from './MarkdownImage';
import { highlightCode, useHighlightLanguage } from './highlight';
import { errorMessage } from './shared';
import {
  ancestorDirs,
  clampTreeWidth,
  flattenTree,
  getRememberedExpanded,
  joinRel,
  loadFileTreeMemory,
  rememberExpanded,
  saveFileTreeMemory,
  type FileTreeMemory,
} from '../lib/fileTree';
import { openExternally, showFileContextMenu } from '../lib/localFileOpener';

const isMarkdown = (p: string) => /\.(md|markdown|mdx)$/i.test(p);
const LINE_HEIGHT = 20;
const CODE_PAD_Y = 12;
const EXPAND_ALL_MAX_DIRS = 200;

export function filterFiles(files: WorkspaceFileEntry[], query: string, max = 300): WorkspaceFileEntry[] {
  const q = query.trim().toLowerCase();
  return (q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files).slice(0, max);
}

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

function PreviewBody({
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

export function FilesView() {
  const { pushNotice, clearFileOpenRequest } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client, taskId, projectDir, fileOpenRequest } = useShallowSwarm((s) => ({
    client: s.client,
    taskId: s.snapshot?.task.id,
    projectDir: s.snapshot?.task.projectDir ?? null,
    fileOpenRequest: s.fileOpenRequest,
  }));

  const memoryRef = useRef<FileTreeMemory>(loadFileTreeMemory());
  const [width, setWidth] = useState(() => memoryRef.current.width);
  const [children, setChildren] = useState<Map<string, WorkspaceDirEntry[]>>(new Map());
  const [truncatedDirs, setTruncatedDirs] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set());
  const [treeError, setTreeError] = useState<string | null>(null);

  const [query, setQuery] = useState('');
  const [allFiles, setAllFiles] = useState<WorkspaceFileEntry[] | null>(null);
  const scope = 'files:' + taskId + ':' + projectDir;
  const [selected, setSelected] = useWorkspaceValue<string | null>(scope, null);
  const [scroll] = useWorkspaceValue(scope + ':scroll', new Map<string, number>());
  const [revision, setRevision] = useState(0);
  const [targetLine, setTargetLine] = useState<number | undefined>(undefined);
  const [preview, setPreview] = useState<WorkspaceFilePreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useWorkspaceValue('source:' + scope + ':' + selected, false);
  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = previewRef.current;
    if (!el || !preview || targetLine) return;
    const node = el.querySelector<HTMLElement>('[data-testid="file-preview-code"]') ?? el;
    node.scrollTop = scroll.get(preview.path) ?? 0;
  }, [preview?.path, showSource, scroll, targetLine]);
  const [link, setLink] = useState<{ id: number; path: string; abs: string; line?: number } | null>(null);
  const fallbackDoneRef = useRef(0);
  const epochRef = useRef(0);
  const collapseGenRef = useRef(0);
  const loadedRef = useRef(children);
  loadedRef.current = children;

  const loadDir = useCallback(
    async (dir: string): Promise<WorkspaceDirEntry[] | null> => {
      if (!client || !projectDir) return null;
      const epoch = epochRef.current;
      setLoadingDirs((s) => new Set(s).add(dir));
      try {
        const res = await ctl.workspace.listDir({ projectDir, path: dir });
        if (epoch !== epochRef.current) return null;
        setChildren((m) => new Map(m).set(dir, res.entries));
        setTruncatedDirs((s) => {
          const n = new Set(s);
          if (res.truncated) n.add(dir);
          else n.delete(dir);
          return n;
        });
        return res.entries;
      } catch (e) {
        if (epoch === epochRef.current && dir === '') setTreeError(errorMessage(e));
        return null;
      } finally {
        if (epoch === epochRef.current)
          setLoadingDirs((s) => {
            const n = new Set(s);
            n.delete(dir);
            return n;
          });
      }
    },
    [client, ctl, projectDir],
  );

  useEffect(() => {
    const epoch = ++epochRef.current,
      cgen = collapseGenRef.current;
    setChildren(new Map());
    setTruncatedDirs(new Set());
    setExpanded(new Set());
    setTreeError(null);
    setLoadingDirs(new Set());

    setPreview(null);
    setError(null);
    setQuery('');
    setAllFiles(null);
    setTargetLine(undefined);
    setLink(null);
    if (!client || !projectDir) return;
    let cancelled = false;
    void (async () => {
      const root = await loadDir('');
      if (cancelled || !root) return;
      const restored = new Set<string>(),
        known = new Map<string, WorkspaceDirEntry[]>([['', root]]);
      for (const p of getRememberedExpanded(memoryRef.current, projectDir)) {
        if (cancelled) return;
        const parent = p.slice(0, Math.max(0, p.lastIndexOf('/'))),
          name = p.slice(p.lastIndexOf('/') + 1);
        if (!known.get(parent)?.some((e) => e.kind === 'dir' && e.name === name)) continue;
        const entries = await loadDir(p);
        if (entries) {
          known.set(p, entries);
          restored.add(p);
        }
      }
      if (!cancelled && epoch === epochRef.current && cgen === collapseGenRef.current) setExpanded(restored);
    })();
    return () => {
      cancelled = true;
      epochRef.current++;
    };
  }, [client, projectDir, taskId, loadDir]);

  const persistExpanded = useCallback(
    (next: Set<string>) => {
      if (!projectDir) return;
      memoryRef.current = rememberExpanded(memoryRef.current, projectDir, next);
      saveFileTreeMemory(memoryRef.current);
    },
    [projectDir],
  );

  const toggleDir = useCallback(
    async (dir: string) => {
      const open = expanded.has(dir),
        epoch = epochRef.current,
        cgen = collapseGenRef.current;
      if (!open && !loadedRef.current.has(dir)) await loadDir(dir);
      if (epoch !== epochRef.current || cgen !== collapseGenRef.current) return;
      setExpanded((prev) => {
        const n = new Set(prev);
        if (open) n.delete(dir);
        else n.add(dir);
        persistExpanded(n);
        return n;
      });
    },
    [expanded, loadDir, persistExpanded],
  );

  const collapseAll = () => {
    collapseGenRef.current++;
    const n = new Set<string>();
    setExpanded(n);
    persistExpanded(n);
  };
  const expandAll = async () => {
    const epoch = epochRef.current,
      cgen = collapseGenRef.current;
    const stale = () => epoch !== epochRef.current || cgen !== collapseGenRef.current;
    const queue = [''],
      open = new Set<string>(expanded),
      seen = new Map<string, WorkspaceDirEntry[]>(loadedRef.current);
    let loads = 0;
    while (queue.length > 0) {
      const dir = queue.shift()!;
      let entries = seen.get(dir);
      if (!entries) {
        if (loads >= EXPAND_ALL_MAX_DIRS) break;
        loads++;
        entries = (await loadDir(dir)) ?? undefined;
        if (stale()) return;
        if (!entries) continue;
        seen.set(dir, entries);
      }
      for (const e of entries)
        if (e.kind === 'dir') {
          const p = joinRel(dir, e.name);
          open.add(p);
          queue.push(p);
        }
    }
    if (stale()) return;
    setExpanded(open);
    persistExpanded(open);
    if (loads >= EXPAND_ALL_MAX_DIRS) pushNotice('info', `目录较多，已展开前 ${EXPAND_ALL_MAX_DIRS} 个，其余请手动展开`, null);
  };

  const revealPath = useCallback(
    async (rel: string) => {
      const dirs = ancestorDirs(rel),
        epoch = epochRef.current,
        cgen = collapseGenRef.current;
      for (const d of dirs) if (!loadedRef.current.has(d) && !(await loadDir(d))) break;
      if (epoch !== epochRef.current || cgen !== collapseGenRef.current) return;
      setExpanded((prev) => {
        const n = new Set(prev);
        dirs.forEach((d) => n.add(d));
        persistExpanded(n);
        return n;
      });
    },
    [loadDir, persistExpanded],
  );

  useEffect(() => {
    if (link?.line && link.path === selected && isMarkdown(selected)) setShowSource(true);
  }, [link, selected, setShowSource]);
  const reqNonce = fileOpenRequest?.nonce;
  useEffect(() => {
    const req = fileOpenRequest;
    if (!req || !client || !projectDir) return;
    clearFileOpenRequest();
    setLink({ id: req.nonce, path: req.path, abs: req.abs, line: req.line });
    setQuery('');
    setSelected(req.path);
    setTargetLine(req.line);
    void revealPath(req.path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reqNonce, client, projectDir]);

  useEffect(() => {
    if (!client || !projectDir || !selected) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    setError(null);
    const active = link && link.path === selected ? link : null;

    const fallback = async (why: string) => {
      if (!active || fallbackDoneRef.current === active.id) return;
      fallbackDoneRef.current = active.id;
      const r = await openExternally(active.abs, active.line);
      pushNotice('info', r.ok ? `${why}，已用外部应用打开` : `${why}，且外部打开失败：${r.error ?? '未知原因'}`, null);
    };
    ctl.workspace.readFile({ projectDir, path: selected }).then(
      (r) => {
        if (cancelled) return;
        setPreview(r);
        if (r.kind === 'binary' || r.kind === 'too_large')
          void fallback(r.kind === 'binary' ? '该文件是二进制，无法在面板预览' : '该文件过大，无法在面板预览');
      },
      (e) => {
        if (!cancelled) {
          setPreview(null);
          setError(errorMessage(e));
          void fallback('无法在面板预览');
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [client, ctl, projectDir, taskId, selected, link, pushNotice, revision]);

  useEffect(() => {
    if (!query.trim() || allFiles || !client || !projectDir) return;
    let cancelled = false;
    ctl.workspace.listFiles({ projectDir, limit: 4000 }).then(
      (r) => {
        if (!cancelled) setAllFiles(r);
      },
      () => {
        if (!cancelled) setAllFiles([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [query, allFiles, client, ctl, projectDir]);

  const refresh = () => {
    epochRef.current++;
    setLoadingDirs(new Set());
    setRevision((i) => i + 1);
    setTreeError(null);
    setAllFiles(null);
    setChildren((old) => new Map([...old].filter(([dir]) => !dir || expanded.has(dir))));
    for (const dir of ['', ...expanded]) void loadDir(dir);
  };
  useWorkspaceRefresh(refresh);
  const rows = useMemo(() => flattenTree(children, expanded), [children, expanded]);
  const matches = useMemo(() => (query.trim() && allFiles ? filterFiles(allFiles, query) : []), [allFiles, query]);
  const absOf = (rel: string) => `${projectDir}/${rel}`;

  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX,
      startW = width;
    let latest = startW;
    const move = (ev: PointerEvent) => {
      latest = clampTreeWidth(startW + ev.clientX - startX);
      setWidth(latest);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      memoryRef.current = { ...memoryRef.current, width: latest };
      saveFileTreeMemory(memoryRef.current);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  if (!projectDir) return <EmptyState variant="page">该任务没有关联项目目录，无法浏览文件</EmptyState>;
  const searching = query.trim().length > 0;
  const selectFile = (path: string) => {
    setLink(null);
    setSelected(path);
    setTargetLine(undefined);
  };

  return (
    <div className="flex min-h-0 flex-1" data-testid="files-view">
      <div className="flex shrink-0 flex-col border-r border-border" style={{ width }} data-testid="files-tree-pane">
        <div className="flex items-center gap-0.5 p-2">
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索文件路径…"
            aria-label="搜索文件"
            className="h-7 min-w-0 flex-1 text-xs"
          />
          <Button type="button" variant="ghost" size="icon-sm" aria-label="展开全部" title="展开全部" onClick={() => void expandAll()}>
            <ChevronsUpDown className="size-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="折叠全部" title="折叠全部" onClick={collapseAll}>
            <ChevronsDownUp className="size-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="刷新文件树" title="刷新" onClick={refresh}>
            <RefreshCw className={`size-3.5 ${loadingDirs.size > 0 ? 'animate-spin' : ''}`} />
          </Button>
        </div>
        <div className="min-h-0 flex-1 space-y-px overflow-y-auto px-2 pb-2" role={searching ? 'list' : 'tree'}>
          {searching ? (
            <>
              {matches.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  title={f.path}
                  onClick={() => {
                    selectFile(f.path);
                    void revealPath(f.path);
                  }}
                  onContextMenu={(e) => showFileContextMenu(e, { path: absOf(f.path) })}
                  className={`block w-full truncate rounded-lg px-2 py-1 text-left text-ui ${selected === f.path ? 'bg-sidebar-selected' : 'text-foreground hover:bg-accent'}`}
                >
                  {f.path}
                </button>
              ))}
              {allFiles && !matches.length && <EmptyState variant="list">没有匹配的文件</EmptyState>}
            </>
          ) : (
            <>
              {treeError && (
                <div role="alert" className="p-3 text-xs text-destructive-subtle-foreground">
                  {treeError}
                </div>
              )}
              {rows.map((r) => {
                const isDir = r.kind === 'dir';
                return (
                  <div
                    key={r.path}
                    role="treeitem"
                    aria-expanded={isDir ? r.expanded : undefined}
                    aria-selected={selected === r.path}
                    data-testid={`tree-node-${r.path}`}
                    title={r.path}
                    style={{ paddingLeft: 6 + r.depth * 14 }}
                    onClick={() => (isDir ? void toggleDir(r.path) : selectFile(r.path))}
                    onContextMenu={(e) => showFileContextMenu(e, { path: absOf(r.path), isDir })}
                    className={`flex cursor-pointer items-center gap-1.5 rounded-lg py-1 pr-2 text-ui ${selected === r.path ? 'bg-sidebar-selected' : 'text-foreground hover:bg-accent'}`}
                  >
                    {isDir ? (
                      r.expanded ? (
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                      )
                    ) : (
                      <span className="size-3.5 shrink-0" />
                    )}
                    {isDir ? (
                      r.expanded ? (
                        <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                      )
                    ) : (
                      <FileText className="size-3.5 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 truncate">{r.name}</span>
                    {loadingDirs.has(r.path) && <RefreshCw className="ml-auto size-3 shrink-0 animate-spin text-muted-foreground" />}
                  </div>
                );
              })}
              {!treeError && !rows.length && !loadingDirs.size && <EmptyState variant="list">目录为空</EmptyState>}
              {truncatedDirs.size > 0 && <div className="px-2 py-2 text-xs text-muted-foreground">部分目录条目过多，仅显示前一部分</div>}
            </>
          )}
        </div>
      </div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整文件树宽度"
        data-testid="files-resize-handle"
        onPointerDown={startResize}
        className="w-1 shrink-0 cursor-col-resize bg-transparent hover:bg-border"
      />
      <div className="flex min-w-0 flex-1 flex-col">
        {selected && (
          <div className="flex items-center h-11 shrink-0 justify-between gap-2 px-3.5">
            <div className="flex min-w-0 items-center gap-2" onContextMenu={(e) => showFileContextMenu(e, { path: absOf(selected) })}>
              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate text-ui" title={selected}>
                <span className="text-muted-foreground">{selected.slice(0, selected.lastIndexOf('/') + 1)}</span>
                {selected.slice(selected.lastIndexOf('/') + 1)}
                {targetLine ? `:${targetLine}` : ''}
              </span>
            </div>
            {preview && isMarkdown(preview.path) && preview.kind === 'text' && (
              <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => setShowSource(!showSource)}>
                {showSource ? '渲染预览' : '查看源码'}
              </Button>
            )}
          </div>
        )}
        <div
          ref={previewRef}
          onScrollCapture={(e) => {
            if (preview && e.target instanceof HTMLElement) scroll.set(preview.path, e.target.scrollTop);
          }}
          className="min-h-0 flex-1 overflow-auto"
        >
          {error ? (
            <div role="alert" className="p-6 text-center text-ui text-destructive-subtle-foreground">
              {error}
            </div>
          ) : preview && preview.path === selected ? (
            <PreviewBody preview={preview} absPath={absOf(preview.path)} showSource={showSource} line={targetLine} />
          ) : (
            <div className="flex h-full items-center justify-center text-ui text-muted-foreground">
              {selected ? '读取中…' : '从左侧选择文件以预览（只读）'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
