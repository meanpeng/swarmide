import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRight, Check, Columns2, Copy, FileCode2, FolderGit2,
  GitBranch, GitCommitHorizontal, RefreshCw, RotateCcw, Rows2,
} from 'lucide-react';
import {
  formatCommitRef, type DeliveryDiffResult, type DeliverySummary, type GitStatusFile,
  type GitWorkspaceStatus, type ReviewBlocker,
} from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button, Input, type BadgeProps, EmptyState } from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { GitRemoteBar } from './GitRemoteBar';
import { MergePreviewCard } from './cards/MergePreviewCard';
import { CodeDiffViewer, type DiffLineNote } from './CodeDiffViewer';
import { buildLineCommentMessage } from '../lib/lineComment';
import { MarkdownContent } from './MarkdownContent';
import { SeatAvatar } from '../lib/avatars';
import { DELIVERY_COLUMNS, DELIVERY_STATUS_BADGE_VARIANT, DELIVERY_STATUS_LABEL, groupDeliveries, openBlockerCount, useDeliveries } from '../lib/deliveryView';
import { formatRelativeTime } from '../lib/metricsFormat';
import { errorMessage, isRpcConflict, useCopyFeedback } from './shared';
import { summarizeDiffStatBadge } from './timeline/MemberWorkCard';

interface RenderableDiffFile {
  path: string; status?: GitStatusFile['status']; fromGit?: boolean;
  additions: number | null; deletions: number | null; unifiedDiff: string | null;
  /** git/status fingerprint of exactly the patch shown (revertable files only). */
  fingerprint?: string;
}

type Selection = { kind: 'workspace' } | { kind: 'delivery'; assignmentId: string };

const STATUS_BADGE: Record<GitStatusFile['status'], { label: string; variant: NonNullable<BadgeProps['variant']> }> = {
  modified: { label: 'M', variant: 'warning' }, added: { label: 'A', variant: 'success' },
  deleted: { label: 'D', variant: 'destructive' }, renamed: { label: 'R', variant: 'info' },
  untracked: { label: 'U', variant: 'secondary' },
};

const UNAVAILABLE_TITLE: Record<Extract<DeliveryDiffResult, { ok: false }>['reason'], string> = {
  not_git: '这个任务不在 Git 仓库里', no_commit: '还没有可看的提交', commit_missing: '交付提交已找不到',
  no_base: '找不到对比基线', git_failed: '读取差异失败',
};

function matchDiffFile(files: { path: string }[], blockerFile: string): string | null {
  const b = blockerFile.replace(/^\.\//, '');
  return (files.find((f) => f.path === b) ?? files.find((f) => b.endsWith(`/${f.path}`) || f.path.endsWith(`/${b}`)))?.path ?? null;
}

function DiffCountStat({ additions, deletions }: { additions: number | null; deletions: number | null }) {
  if (additions === null || deletions === null) return null;
  return (
    <span className="shrink-0 font-mono text-2xs tabular-nums">
      <span className="text-success-subtle-foreground">+{additions}</span>{' '}
      <span className="text-destructive-subtle-foreground">-{deletions}</span>
    </span>
  );
}

export function DiffView() {
  const { pushNotice, clearDeliveryFocus } = useSwarmActions();
  const ctl = useSwarmControllers();
  const { client, snapshot, capturedDiffsByTask, deliveryFocus } = useShallowSwarm((s) => ({
    client: s.client, snapshot: s.snapshot, capturedDiffsByTask: s.capturedDiffsByTask, deliveryFocus: s.deliveryFocus,
  }));
  const { deliveries, loaded: deliveriesLoaded } = useDeliveries();
  const taskId = snapshot?.task.id ?? null;
  const projectDir = snapshot?.task.projectDir ?? null;

  // git/status results are tagged with the (task, projectDir) scope they were fetched for and are
  // only rendered while that scope is still current.
  const scopeKey = taskId && projectDir ? `${taskId}\u0000${projectDir}` : null;
  const [gitStatusEntry, setGitStatusEntry] = useState<{ scopeKey: string; status: GitWorkspaceStatus } | null>(null);
  const gitStatus = gitStatusEntry && gitStatusEntry.scopeKey === scopeKey ? gitStatusEntry.status : null;
  const [refreshing, setRefreshing] = useState(false);
  const [diffStyle, setDiffStyle] = useState<'unified' | 'split'>('unified');
  const [selection, setSelection] = useState<Selection | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [focusedBlocker, setFocusedBlocker] = useState<ReviewBlocker | null>(null);
  const [missingBlocker, setMissingBlocker] = useState<ReviewBlocker | null>(null);
  const [settledBlockersOpen, setSettledBlockersOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [committing, setCommitting] = useState(false);
  // Pending second-click revert: locks the file fingerprint (and scope) the user saw when arming it.
  const [revertConfirm, setRevertConfirm] = useState<{ scopeKey: string; path: string; fingerprint?: string } | null>(null);
  const [revertingPath, setRevertingPath] = useState<string | null>(null);
  // An armed revert only stays armed while the status on screen still shows the fingerprint it locked.
  const confirmRevertPath = revertConfirm && revertConfirm.scopeKey === scopeKey
    && gitStatus?.files.find((f) => f.path === revertConfirm.path)?.fingerprint === revertConfirm.fingerprint
    ? revertConfirm.path : null;
  const [copiedPatch, copyPatch] = useCopyFeedback(1600);
  const [deliveryDiff, setDeliveryDiff] = useState<{ key: string; result: DeliveryDiffResult | null; error: string | null } | null>(null);

  // Current scope, read at call/response time so completion callbacks of a previous task
  // (commit/revert/push started in A, finishing after switching to B) cannot act on a stale scope.
  const scopeRef = useRef({ client, taskId, projectDir, scopeKey });
  scopeRef.current = { client, taskId, projectDir, scopeKey };
  const gitStatusEpochRef = useRef(0);
  /** Refreshes git status for the current scope; `expectedScope` skips the refresh if the view moved on. */
  const loadGitStatus = useCallback(async (expectedScope?: string | null) => {
    const { client: c, projectDir: dir, scopeKey: key } = scopeRef.current;
    if (expectedScope !== undefined && expectedScope !== key) return;
    const epoch = ++gitStatusEpochRef.current;
    const current = () => epoch === gitStatusEpochRef.current && scopeRef.current.client === c && scopeRef.current.scopeKey === key;
    if (!c || !dir || !key) { setGitStatusEntry(null); setRefreshing(false); return; }
    setRefreshing(true);
    try {
      const next = await ctl.git.status({ projectDir: dir });
      if (current()) setGitStatusEntry({ scopeKey: key, status: next });
    } catch {
      if (current()) setGitStatusEntry(null);
    } finally {
      if (epoch === gitStatusEpochRef.current) setRefreshing(false);
    }
  }, [ctl]);
  useEffect(() => () => { gitStatusEpochRef.current++; }, []);

  useEffect(() => {
    setSelection(null); setSelectedPath(null); setFocusedBlocker(null);
    setMissingBlocker(null); setRevertConfirm(null); setDeliveryDiff(null); setGitStatusEntry(null);
    void loadGitStatus();
  }, [client, taskId, projectDir, loadGitStatus]);

  useEffect(() => {
    if (deliveryFocus && deliveryFocus.taskId === taskId) {
      setSelection({ kind: 'delivery', assignmentId: deliveryFocus.assignmentId });
      setSelectedPath(null); setFocusedBlocker(null); setMissingBlocker(null);
      clearDeliveryFocus();
    }
  }, [deliveryFocus, taskId, clearDeliveryFocus]);

  const grouped = useMemo(() => groupDeliveries(deliveries), [deliveries]);

  const effectiveSelection = useMemo<Selection | null>(() => {
    if (selection?.kind === 'workspace') return selection;
    if (selection?.kind === 'delivery' && deliveries.some((d) => d.assignmentId === selection.assignmentId)) return selection;
    if (!deliveriesLoaded) return null;
    for (const col of ['changes_requested', 'in_review', 'accepted', 'working', 'merged'] as const) {
      const first = grouped[col][0];
      if (first) return { kind: 'delivery', assignmentId: first.assignmentId };
    }
    return { kind: 'workspace' };
  }, [selection, deliveries, deliveriesLoaded, grouped]);

  const activeDelivery: DeliverySummary | null =
    effectiveSelection?.kind === 'delivery' ? deliveries.find((d) => d.assignmentId === effectiveSelection.assignmentId) ?? null : null;

  const diffKey = activeDelivery ? `${taskId}:${activeDelivery.assignmentId}:${activeDelivery.deliverySha ?? ''}:${activeDelivery.reviewRound}` : null;
  useEffect(() => {
    if (!client || !taskId || !activeDelivery || !diffKey) return;
    let cancelled = false;
    setDeliveryDiff((prev) => (prev?.key === diffKey ? prev : { key: diffKey, result: null, error: null }));
    ctl.git.deliveryDiff({ taskId, assignmentId: activeDelivery.assignmentId }).then(
      (result) => { if (!cancelled) setDeliveryDiff({ key: diffKey, result, error: null }); },
      (err) => { if (!cancelled) setDeliveryDiff({ key: diffKey, result: null, error: errorMessage(err) }); },
    );
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ctl, taskId, diffKey]);

  const workspaceFiles = useMemo<RenderableDiffFile[]>(() => {
    if (!taskId) return [];
    const byPath = new Map<string, RenderableDiffFile>();
    const gitByPath = new Map<string, GitStatusFile>((gitStatus?.isGitRepo ? gitStatus.files : []).map((f) => [f.path, f]));
    // A revertable (git-tracked) file always shows the git/status record whose fingerprint the revert is pinned to;
    // agent-captured patches only fill in paths git does not report, so preview and revert never diverge.
    const fromGit = (g: GitStatusFile): RenderableDiffFile => ({
      path: g.path, status: g.status, fromGit: true, additions: g.additions, deletions: g.deletions, unifiedDiff: g.unifiedDiff,
      ...(g.fingerprint ? { fingerprint: g.fingerprint } : {}),
    });
    for (const f of capturedDiffsByTask[taskId] ?? []) {
      const g = gitByPath.get(f.path);
      byPath.set(f.path, g ? fromGit(g) : { path: f.path, status: 'modified', fromGit: false, additions: f.additions ?? null, deletions: f.deletions ?? null, unifiedDiff: f.unifiedDiff ?? null });
    }
    for (const g of gitByPath.values()) if (!byPath.has(g.path)) byPath.set(g.path, fromGit(g));
    return [...byPath.values()];
  }, [taskId, gitStatus, capturedDiffsByTask]);

  const deliveryFiles = useMemo<RenderableDiffFile[]>(() => {
    const r = deliveryDiff?.key === diffKey ? deliveryDiff?.result : null;
    return r?.ok ? r.files.map((f) => ({ path: f.path, status: f.status, fromGit: false, additions: f.additions, deletions: f.deletions, unifiedDiff: f.unifiedDiff })) : [];
  }, [deliveryDiff, diffKey]);

  if (!snapshot) return <EmptyState variant="page">暂无任务变更</EmptyState>;

  const isWorkspace = effectiveSelection?.kind === 'workspace';
  const files = isWorkspace ? workspaceFiles : deliveryFiles;
  const activeFile = files.find((f) => f.path === selectedPath) ?? files[0] ?? null;
  const gitFileCount = gitStatus?.isGitRepo ? gitStatus.files.length : 0;
  const currentDiff = deliveryDiff?.key === diffKey ? deliveryDiff : null;
  const lineNotes: DiffLineNote[] = focusedBlocker && focusedBlocker.line !== null && activeFile && matchDiffFile([activeFile], focusedBlocker.file)
    ? [{ line: focusedBlocker.line, text: focusedBlocker.why, detail: focusedBlocker.repro }] : [];

  const selectEntry = (next: Selection) => {
    setSelection(next); setSelectedPath(null); setFocusedBlocker(null);
    setMissingBlocker(null); setRevertConfirm(null); setSettledBlockersOpen(false);
  };

  const jumpToBlocker = (blocker: ReviewBlocker) => {
    const match = matchDiffFile(deliveryFiles, blocker.file);
    if (!match) { setFocusedBlocker(null); setMissingBlocker(blocker); return; }
    setMissingBlocker(null); setFocusedBlocker(blocker); setSelectedPath(match);
  };

  const handleLineComment = activeDelivery && client && taskId && activeFile && activeFile.unifiedDiff !== null
    ? async ({ line, lineText, comment }: { line: number; lineText: string; comment: string }) => {
      const { text, mentions } = buildLineCommentMessage({
        authorHandle: activeDelivery.authorHandle, authorSeatId: activeDelivery.authorSeatId,
        filePath: activeFile.path, line, lineText, comment,
      });
      const res = await ctl.workspace.send({
        taskId, text, mentions, focusSeatId: null, clientMessageId: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      });
      if (!res.ok) throw new Error(`@${activeDelivery.authorHandle} 当前无法接收消息（${res.rejections.map((r) => r.reason).join('、')}）`);
      pushNotice('info', `已把第 ${line} 行评论发给 @${activeDelivery.authorHandle}`, taskId);
    }
    : undefined;

  const handleCommit = async () => {
    if (!client || !projectDir || !commitMessage.trim() || committing) return;
    const scope = scopeKey;
    setCommitting(true);
    try {
      const res = await ctl.git.commit({ projectDir, message: commitMessage.trim() });
      setCommitMessage('');
      pushNotice('info', `已提交到 ${res.branch ?? '当前分支'}：${res.summary}`, taskId);
      await loadGitStatus(scope);
    } catch (err) { pushNotice('error', `提交失败：${errorMessage(err)}`, taskId); }
    finally { setCommitting(false); }
  };

  /** `file` is the record on screen: its fingerprint belongs to the very patch the user is looking at. */
  const handleRevert = async (file: RenderableDiffFile) => {
    const relPath = file.path;
    if (!client || !projectDir || !gitStatus || !scopeKey || !file.fromGit) return;
    if (confirmRevertPath !== relPath) {
      setRevertConfirm({ scopeKey, path: relPath, ...(file.fingerprint ? { fingerprint: file.fingerprint } : {}) });
      return;
    }
    const scope = scopeKey;
    const expectedFingerprint = revertConfirm?.fingerprint;
    setRevertConfirm(null); setRevertingPath(relPath);
    try {
      await ctl.git.revert({ projectDir, path: relPath, ...(expectedFingerprint ? { expectedFingerprint } : {}) });
      pushNotice('info', `已还原文件变更：${relPath}`, taskId);
      await loadGitStatus(scope);
    } catch (err) {
      if (isRpcConflict(err)) {
        pushNotice('error', `撤回已取消：${relPath} 在确认期间已发生变化，已刷新状态，请核对后重新确认。`, taskId);
        await loadGitStatus(scope);
      } else pushNotice('error', `还原失败：${errorMessage(err)}`, taskId);
    }
    finally { setRevertingPath(null); }
  };

  const acceptedCount = deliveries.filter((d) => d.status === 'accepted').length;
  const mergedCount = deliveries.filter((d) => d.status === 'merged').length;
  const worktreeHeadKey = snapshot.worktrees.map((w) => `${w.seatId ?? '_integration'}:${w.headSha ?? ''}:${w.dirty ? 1 : 0}`).sort().join('|');
  const openBlockers = activeDelivery ? openBlockerCount(activeDelivery) : 0;

  return (
    <div className="flex-1 overflow-y-auto bg-background px-6 py-5">
      <div className="@container mx-auto max-w-[1180px] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border bg-surface px-4 py-2.5 text-xs">
          <div className="flex flex-wrap items-center gap-2.5 text-foreground">
            <GitBranch className="size-3.5 text-muted-foreground" />
            <span className="font-semibold">变更审阅</span>
            <Badge variant="outline" className="rounded-md bg-background font-mono">{gitStatus?.branch ?? snapshot.task.integrationBranch ?? '未绑定 Git 仓库'}</Badge>
            {gitStatus?.headSha && <span className="font-mono text-2xs text-muted-foreground">HEAD {gitStatus.headSha.slice(0, 7)}</span>}
            <span className="text-muted-foreground" data-testid="diff-summary">· 交付 {deliveries.length} · 工作树 {snapshot.worktrees.length}</span>
          </div>
          <div className="flex items-center gap-2">
            <div role="group" aria-label="代码差异布局" className="inline-flex items-center gap-0.5 rounded-md bg-muted p-0.5">
              {([['unified', '统一', Rows2], ['split', '并排', Columns2]] as const).map(([mode, label, Icon]) => (
                <Button key={mode} type="button" variant={diffStyle === mode ? 'outline' : 'ghost'} size="sm" aria-pressed={diffStyle === mode} onClick={() => setDiffStyle(mode)} className={diffStyle === mode ? 'h-6 border-transparent bg-background px-2 text-xs text-foreground shadow-xs hover:bg-background' : 'h-6 px-2 text-xs text-muted-foreground hover:bg-transparent hover:text-foreground'}>
                  <Icon className="size-3" />{label}
                </Button>
              ))}
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadGitStatus(scopeKey)} disabled={refreshing || !projectDir}>
              <RefreshCw className={`size-3 ${refreshing ? 'animate-spin' : ''}`} />刷新变更
            </Button>
          </div>
        </div>

        <div className="flex min-h-[420px] flex-col overflow-hidden rounded-xl border border-border bg-card @3xl:flex-row">
          <div data-testid="delivery-list" className="max-h-[240px] w-full shrink-0 space-y-2 overflow-y-auto border-b border-border bg-surface p-2 @3xl:max-h-[640px] @3xl:w-[240px] @3xl:border-r @3xl:border-b-0 @5xl:w-[272px]">
            {deliveriesLoaded && !deliveries.length && (
              <div className="px-2 py-2 text-xs leading-relaxed text-muted-foreground">还没有成员交付。主控派活、成员提审后，这里会按状态列出每一项交付。</div>
            )}
            {DELIVERY_COLUMNS.map((col) => !grouped[col.id].length ? null : (
              <div key={col.id} data-testid={`delivery-group-${col.id}`} className="space-y-0.5">
                <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">{col.label} ({grouped[col.id].length})</div>
                {grouped[col.id].map((d) => {
                  const selected = effectiveSelection?.kind === 'delivery' && effectiveSelection.assignmentId === d.assignmentId;
                  return (
                    <button key={d.assignmentId} type="button" data-testid={`delivery-item-${d.assignmentId}`} aria-pressed={selected} onClick={() => selectEntry({ kind: 'delivery', assignmentId: d.assignmentId })} className={`w-full cursor-pointer rounded-md border px-2.5 py-1.5 text-left transition-colors ${selected ? 'border-border bg-background text-foreground shadow-xs' : 'border-transparent text-foreground-secondary hover:bg-accent'}`}>
                      <div className="line-clamp-2 text-ui font-medium leading-snug"><MarkdownContent content={d.title} inline interactiveLinks={false} /></div>
                      <div className="mt-1 flex items-center gap-1 text-2xs text-muted-foreground">
                        <SeatAvatar handle={d.authorHandle} size={14} />
                        <span className="max-w-[70px] truncate">{d.authorHandle}</span>
                        {d.checkerHandles[0] && <><ArrowRight className="size-3 shrink-0 text-muted-foreground" /><span className="max-w-[70px] truncate">{d.checkerHandles[0]}</span></>}
                        {d.reviewRound > 0 && <span className="ml-auto shrink-0 tabular-nums">第 {d.reviewRound} 轮</span>}
                        {openBlockerCount(d) > 0 && <Badge variant="warning" className="shrink-0 px-1.5 py-0">阻断 {openBlockerCount(d)}</Badge>}
                      </div>
                    </button>
                  );
                })}
              </div>
            ))}
            <div className="space-y-0.5 border-t border-border pt-2">
              <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">工作区</div>
              <button type="button" data-testid="delivery-item-workspace" aria-pressed={isWorkspace} onClick={() => selectEntry({ kind: 'workspace' })} className={`w-full cursor-pointer rounded-md border px-2.5 py-1.5 text-left transition-colors ${isWorkspace ? 'border-border bg-background text-foreground shadow-xs' : 'border-transparent text-foreground-secondary hover:bg-accent'}`}>
                <div className="flex items-center gap-1.5 text-ui font-medium">
                  <FolderGit2 className="size-3.5 text-muted-foreground" />主工作区未提交改动
                  <span className="ml-auto text-2xs font-normal tabular-nums text-muted-foreground">{workspaceFiles.length}</span>
                </div>
              </button>
            </div>
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            {activeDelivery && (
              <div data-testid="delivery-header" className="space-y-2 border-b border-border bg-card px-4 py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground"><MarkdownContent content={activeDelivery.title} inline interactiveLinks={false} /></span>
                  <Badge variant={DELIVERY_STATUS_BADGE_VARIANT[activeDelivery.status]}>{DELIVERY_STATUS_LABEL[activeDelivery.status]}</Badge>
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1">
                    <SeatAvatar handle={activeDelivery.authorHandle} size={16} />{activeDelivery.authorHandle}
                    {activeDelivery.checkerHandles.length > 0 && (
                      <><ArrowRight className="size-3 text-muted-foreground" />{activeDelivery.checkerHandles.map((h) => <span key={h} className="inline-flex items-center gap-1"><SeatAvatar handle={h} size={16} />{h}</span>)}</>
                    )}
                  </span>
                  {activeDelivery.reviewRound > 0 && <span>第 {activeDelivery.reviewRound} 轮</span>}
                  {activeDelivery.deliverySha && <span className={activeDelivery.deliverySha === 'no-git-commit' ? '' : 'font-mono'}>{formatCommitRef(activeDelivery.deliverySha)}</span>}
                  {activeDelivery.diffStat && <span className="font-mono tabular-nums" title={activeDelivery.diffStat}>{summarizeDiffStatBadge(activeDelivery.diffStat)}</span>}
                  <span>{formatRelativeTime(activeDelivery.updatedAt)}更新</span>
                </div>

                {activeDelivery.blockers.length > 0 && (openBlockers > 0 || settledBlockersOpen) && (
                  <div data-testid="delivery-blockers" className={openBlockers > 0 ? 'rounded-md border border-warning-line bg-warning-subtle px-3 py-2' : 'rounded-md border border-border bg-surface px-3 py-2'}>
                    <div className={`text-xs font-medium ${openBlockers > 0 ? 'text-warning-subtle-foreground' : 'text-muted-foreground'}`}>
                      最近一次审查（第 {activeDelivery.latestVerdict?.round ?? activeDelivery.reviewRound} 轮 · {activeDelivery.latestVerdict?.checkerHandle ?? '审查人'}）退回，阻断项 {activeDelivery.blockers.length} 条{openBlockers === 0 && '（验收时已放行）'}
                    </div>
                    <ul className="mt-1.5 space-y-1">
                      {activeDelivery.blockers.map((b, i) => (
                        <li key={`${b.file}:${b.line}:${i}`}>
                          <button type="button" data-testid={`blocker-${i}`} onClick={() => jumpToBlocker(b)} className="w-full cursor-pointer rounded-sm px-1.5 py-1 text-left text-xs leading-snug text-foreground transition-colors hover:bg-warning-subtle">
                            <code className="font-mono text-xs text-warning-subtle-foreground">{b.file}{b.line !== null ? `:${b.line}` : ''}</code>
                            <span className="ml-1.5"><MarkdownContent content={b.why} inline interactiveLinks={false} /></span>
                          </button>
                        </li>
                      ))}
                    </ul>
                    {missingBlocker && (
                      <div role="status" className="mt-1.5 text-xs text-warning-subtle-foreground">
                        <code className="font-mono">{missingBlocker.file}</code> 不在这次交付的改动里（可能是审查人指出的相关文件），请对照上面的说明处理。
                      </div>
                    )}
                  </div>
                )}
                {activeDelivery.blockers.length > 0 && openBlockers === 0 && !settledBlockersOpen && (
                  <button type="button" data-testid="delivery-settled-blockers-toggle" onClick={() => setSettledBlockersOpen(true)} className="cursor-pointer text-xs text-muted-foreground hover:text-foreground">
                    第 {activeDelivery.latestVerdict?.round ?? activeDelivery.reviewRound} 轮审查曾提出 {activeDelivery.blockers.length} 条阻断，验收时已放行 · 查看
                  </button>
                )}
                {!activeDelivery.blockers.length && activeDelivery.latestVerdict?.verdict === 'approve' && (
                  <div className="text-xs text-success-subtle-foreground">
                    {activeDelivery.latestVerdict.checkerHandle} 在第 {activeDelivery.latestVerdict.round} 轮审查通过
                    {activeDelivery.latestVerdict.suggestions.length > 0 ? `，另有 ${activeDelivery.latestVerdict.suggestions.length} 条建议` : ''}
                  </div>
                )}
              </div>
            )}

            {activeDelivery && !currentDiff && <EmptyState>正在读取这项交付的代码差异…</EmptyState>}
            {activeDelivery && currentDiff?.error && <Alert variant="destructive" className="m-4 w-auto"><AlertDescription className="text-ui text-destructive-subtle-foreground">读取交付差异失败：{currentDiff.error}</AlertDescription></Alert>}
            {activeDelivery && currentDiff?.result && !currentDiff.result.ok && (
              <div data-testid="delivery-diff-unavailable" className="m-4 flex items-start gap-2 rounded-xl border border-dashed border-border bg-surface px-4 py-5 text-ui text-muted-foreground">
                <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div><div className="font-medium text-foreground">{UNAVAILABLE_TITLE[currentDiff.result.reason]}</div><div className="mt-0.5">{currentDiff.result.message}</div></div>
              </div>
            )}
            {activeDelivery && currentDiff?.result?.ok && currentDiff.result.truncated && (
              <div className="mx-4 mt-3 rounded-md bg-warning-subtle px-3 py-1.5 text-xs text-warning-subtle-foreground">部分文件太大，只列出文件名，未展开补丁。</div>
            )}
            {activeDelivery && currentDiff?.result?.ok && !currentDiff.result.files.length && (
              <EmptyState>这项交付相对基线没有文件变化。</EmptyState>
            )}

            {isWorkspace && gitStatus?.isGitRepo && projectDir && (
              <GitRemoteBar projectDir={projectDir} taskId={taskId} branch={gitStatus.branch} onChanged={() => void loadGitStatus(scopeKey)} />
            )}

            {isWorkspace && gitStatus?.isGitRepo && gitFileCount > 0 && (
              <div data-testid="git-commit-bar" className="m-3 flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3.5 py-2.5">
                <GitCommitHorizontal className="size-4 shrink-0 text-muted-foreground" />
                <Input
                  value={commitMessage} onChange={(e) => setCommitMessage(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void handleCommit(); } }}
                  placeholder={`输入提交说明（将暂存并提交当前 ${gitFileCount} 个变更文件，⌘Enter 提交）…`} className="min-w-[220px] flex-1"
                />
                <Button type="button" size="sm" data-testid="git-commit-btn" onClick={() => void handleCommit()} disabled={committing || !commitMessage.trim()}>
                  {committing ? '提交中…' : '提交变更'}
                </Button>
              </div>
            )}

            {!effectiveSelection && <div data-testid="diff-selection-loading" className="flex flex-1 items-center justify-center px-6 text-ui text-muted-foreground">正在读取交付与工作区改动…</div>}
            {isWorkspace && !files.length && <div className="m-4 rounded-xl border border-dashed border-border py-14 text-center text-ui text-muted-foreground">当前工作区干净，尚无未提交或已捕获的代码变更 Diff</div>}

            {files.length > 0 && (
              <div className="flex min-h-0 flex-1 flex-col @5xl:flex-row">
                <div className="max-h-[560px] w-full shrink-0 space-y-0.5 overflow-y-auto border-b border-border bg-card p-2 @5xl:w-[220px] @5xl:border-r @5xl:border-b-0">
                  <div className="px-2 py-1 text-2xs font-medium text-muted-foreground">变更文件 ({files.length})</div>
                  {files.map((f) => {
                    const selected = activeFile?.path === f.path;
                    const badge = f.status ? STATUS_BADGE[f.status] : null;
                    const fileName = f.path.split('/').pop() ?? f.path;
                    const dirName = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
                    return (
                      <button key={f.path} type="button" onClick={() => { setSelectedPath(f.path); setFocusedBlocker(null); setRevertConfirm(null); }} className={`w-full cursor-pointer rounded-md border px-2.5 py-1.5 text-left transition-colors ${selected ? 'border-border bg-muted text-foreground' : 'border-transparent text-foreground-secondary hover:bg-accent'}`}>
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="flex min-w-0 items-center gap-1.5">
                            {badge && <Badge variant={badge.variant} className="size-4 shrink-0 rounded-sm px-0 py-0 text-2xs font-semibold">{badge.label}</Badge>}
                            <span className="truncate font-mono text-xs font-medium">{fileName}</span>
                          </span>
                          <DiffCountStat additions={f.additions} deletions={f.deletions} />
                        </div>
                        {dirName && <div className="mt-0.5 truncate pl-5.5 font-mono text-2xs text-muted-foreground">{dirName}</div>}
                      </button>
                    );
                  })}
                </div>

                <div className="flex min-w-0 flex-1 flex-col">
                  {activeFile && (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3.5 py-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <FileCode2 className="size-3.5 shrink-0 text-muted-foreground" />
                          <span className="truncate font-mono text-xs font-medium text-foreground">{activeFile.path}</span>
                          <DiffCountStat additions={activeFile.additions} deletions={activeFile.deletions} />
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {activeFile.unifiedDiff && (
                            <Button type="button" variant="outline" size="sm" onClick={() => copyPatch(activeFile.unifiedDiff!)} className="h-6 px-2 text-2xs">
                              {copiedPatch ? <><Check className="size-3 text-success-subtle-foreground" />已复制</> : <><Copy className="size-3" />复制补丁</>}
                            </Button>
                          )}
                          {isWorkspace && activeFile.fromGit && projectDir && (
                            <Button type="button" variant={confirmRevertPath === activeFile.path ? 'destructive' : 'outline'} size="sm" data-testid="git-revert-file-btn" onClick={() => void handleRevert(activeFile)} disabled={revertingPath === activeFile.path} className="h-6 px-2 text-2xs">
                              <RotateCcw className="size-3" />
                              {revertingPath === activeFile.path ? '还原中…' : confirmRevertPath === activeFile.path ? '再点确认撤回' : '撤回文件'}
                            </Button>
                          )}
                        </div>
                      </div>
                      {activeFile.unifiedDiff !== null ? (
                        <div className="max-h-[540px] flex-1 overflow-auto">
                          <CodeDiffViewer key={`${taskId}:${diffKey ?? 'ws'}:${activeFile.path}`} filePath={activeFile.path} unifiedDiff={activeFile.unifiedDiff} diffStyle={diffStyle} lineNotes={lineNotes} onLineComment={handleLineComment} />
                        </div>
                      ) : (
                        <div className="px-4 py-10 text-center text-ui text-muted-foreground">
                          文件 <code className="font-mono">{activeFile.path}</code> 暂无文本补丁内容（可能为二进制文件、补丁过大或仅上报路径）
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {(acceptedCount > 0 || mergedCount > 0 || snapshot.worktrees.length > 0) && (
          <MergePreviewCard
            key={snapshot.task.id} taskId={snapshot.task.id} autoRefresh={deliveriesLoaded}
            refreshKey={`${acceptedCount}:${mergedCount}:${worktreeHeadKey}:${(snapshot?.task.contract?.integrationChecks ?? []).join(',')}`}
            hideWhenEmpty={acceptedCount === 0 && mergedCount === 0}
          />
        )}
      </div>
    </div>
  );
}
