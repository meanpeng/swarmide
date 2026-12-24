import { useWorkspaceValue, useWorkspaceRefresh } from './diff/workspaceMemory';
import { useDraftBook } from './composer/drafts';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle } from '@/lib/icons';
import type { DeliveryDiffResult, GitStatusFile, GitWorkspaceStatus, ReviewBlocker } from '@swarmide/shared';
import { Alert, AlertDescription, Button, EmptyState, SegmentedControl } from '@/components/ui';
import { useSwarmActions, useSwarmControllers } from '../store/SwarmContext';
import { attentionGates } from '../store/taskState';
import { useShallowSwarm } from './useShallowSelector';
import { MergePreviewCard } from './cards/MergePreviewCard';
import type { DiffLineNote } from './CodeDiffViewer';
import { buildLineCommentMessage } from '../lib/lineComment';
import { blockerAuthor, groupDeliveries, openBlockerCount, useDeliveries, type DeliveryEntry } from '../lib/deliveryView';
import { liveIntegrationWorktree } from '../lib/workspaceRoots';
import { errorMessage, isRpcConflict } from './shared';
import {
  DIFF_LAYOUTS,
  UNAVAILABLE_TITLE,
  matchDiffFile,
  type DiffLayout,
  type DiffSelection,
  type RenderableDiffFile,
} from './diff/diffModel';
import { DiffSidebar } from './diff/DiffSidebar';
import { DeliveryHeader } from './diff/DeliveryHeader';
import { WorkspaceHeader } from './diff/WorkspaceHeader';
import { DiffFileList } from './diff/DiffFileList';
import { EnableGitDialog } from './diff/EnableGitDialog';
import { FilePatchPane } from './diff/FilePatchPane';

/**
 * Diff page: two panes — entries (workspace, deliveries by state, merge preview) with the selected one's files · patch
 * with the reviewer's open blockers under the lines they are about.
 * This component owns selection and data loading; the panes live in ./diff/.
 */
export function DiffView() {
  const { pushNotice, clearDeliveryFocus, openActionDockGate } = useSwarmActions();
  const book = useDraftBook();
  const ctl = useSwarmControllers();
  const { client, snapshot, capturedDiffsByTask, deliveryFocus } = useShallowSwarm((s) => ({
    client: s.client,
    snapshot: s.snapshot,
    capturedDiffsByTask: s.capturedDiffsByTask,
    deliveryFocus: s.deliveryFocus,
  }));
  const { deliveries, unlisted, loaded: deliveriesLoaded, listError, refresh: refreshDeliveries } = useDeliveries();
  const taskId = snapshot?.task.id ?? null;
  const liveIntegration = useMemo(() => liveIntegrationWorktree(snapshot), [snapshot]);
  const isIsolatedTask = Boolean(snapshot?.task.isolatedWorktree);
  const isIsolatedLive = Boolean(isIsolatedTask && liveIntegration);
  const projectDir = isIsolatedTask
    ? (liveIntegration?.path ?? (snapshot?.task.status === 'completed' ? (snapshot.task.projectDir ?? null) : null))
    : (snapshot?.task.projectDir ?? null);

  // git/status results are tagged with the (task, projectDir) scope they were fetched for and are
  // only rendered while that scope is still current.
  const scopeKey = taskId && projectDir ? `${taskId}\u0000${projectDir}` : null;
  const [subset, setSubset, getSubset] = useWorkspaceValue<{ scope: string | null; paths: string[] } | null>('subset:' + scopeKey, null);
  const [gitStatusEntry, setGitStatusEntry] = useState<{ scopeKey: string; status: GitWorkspaceStatus } | null>(null);
  const gitStatus = gitStatusEntry && gitStatusEntry.scopeKey === scopeKey ? gitStatusEntry.status : null;
  const [refreshing, setRefreshing] = useState(false);
  const [enableGitOpen, setEnableGitOpen] = useState(false);
  const [diffStyle, setDiffStyle] = useState<DiffLayout>('unified');
  const [selection, setSelection] = useWorkspaceValue<DiffSelection | null>('selection:' + taskId, null);
  const [selectedPath, setSelectedPath] = useWorkspaceValue<string | null>('path:' + taskId, null);
  const [refreshId, setRefreshId] = useState(0);
  const [focusedBlocker, setFocusedBlocker] = useState<ReviewBlocker | null>(null);
  const [missingBlocker, setMissingBlocker] = useState<ReviewBlocker | null>(null);
  // Pending second-click revert: locks the file fingerprint (and scope) the user saw when arming it.
  const [revertConfirm, setRevertConfirm] = useState<{ scopeKey: string; path: string; fingerprint?: string } | null>(null);
  const [revertingPath, setRevertingPath] = useState<string | null>(null);
  // An armed revert only stays armed while the status on screen still shows the fingerprint it locked.
  const confirmRevertPath =
    revertConfirm &&
    revertConfirm.scopeKey === scopeKey &&
    gitStatus?.files.find((f) => f.path === revertConfirm.path)?.fingerprint === revertConfirm.fingerprint
      ? revertConfirm.path
      : null;
  const [deliveryDiff, setDeliveryDiff] = useState<{ key: string; result: DeliveryDiffResult | null; error: string | null } | null>(null);

  // Current scope, read at call/response time so completion callbacks of a previous task
  // (commit/revert/push started in A, finishing after switching to B) cannot act on a stale scope.
  const scopeRef = useRef({ client, taskId, projectDir, scopeKey });
  scopeRef.current = { client, taskId, projectDir, scopeKey };
  const gitStatusEpochRef = useRef(0);
  /** Refreshes git status for the current scope; `expectedScope` skips the refresh if the view moved on. */
  const loadGitStatus = useCallback(
    async (expectedScope?: string | null) => {
      const { client: c, projectDir: dir, scopeKey: key } = scopeRef.current;
      if (expectedScope !== undefined && expectedScope !== key) return;
      const epoch = ++gitStatusEpochRef.current;
      const current = () => epoch === gitStatusEpochRef.current && scopeRef.current.client === c && scopeRef.current.scopeKey === key;
      if (!c || !dir || !key) {
        setGitStatusEntry(null);
        setRefreshing(false);
        return;
      }
      setRefreshing(true);
      try {
        const next = await ctl.git.status({ projectDir: dir });
        if (current()) setGitStatusEntry({ scopeKey: key, status: next });
      } catch {
        if (current()) pushNotice('error', '读取 Git 状态失败', scopeRef.current.taskId);
      } finally {
        if (epoch === gitStatusEpochRef.current) setRefreshing(false);
      }
    },
    [ctl, pushNotice],
  );
  useEffect(
    () => () => {
      gitStatusEpochRef.current++;
    },
    [],
  );

  useEffect(() => {
    setFocusedBlocker(null);
    setMissingBlocker(null);
    setRevertConfirm(null);
    setDeliveryDiff(null);
    setGitStatusEntry(null);
    void loadGitStatus();
  }, [client, taskId, projectDir, loadGitStatus]);

  useEffect(() => {
    if (deliveryFocus && deliveryFocus.taskId === taskId) {
      setSelection({ kind: 'delivery', assignmentId: deliveryFocus.assignmentId });
      setSelectedPath(null);
      setFocusedBlocker(null);
      setMissingBlocker(null);
      clearDeliveryFocus();
    }
  }, [deliveryFocus, taskId, clearDeliveryFocus]);

  useWorkspaceRefresh(() => {
    void loadGitStatus(scopeKey);
    void refreshDeliveries();
    setRefreshId((i) => i + 1);
  }, !!confirmRevertPath || !!revertingPath);
  const grouped = useMemo(() => groupDeliveries(deliveries), [deliveries]);

  const effectiveSelection = useMemo<DiffSelection | null>(() => {
    if (selection?.kind === 'workspace' || selection?.kind === 'merge') return selection;
    if (selection?.kind === 'delivery' && deliveries.some((d) => d.assignmentId === selection.assignmentId)) return selection;
    if (!deliveriesLoaded) return null;
    for (const col of ['changes_requested', 'in_review', 'accepted', 'working', 'merged'] as const) {
      const first = grouped[col][0];
      if (first) return { kind: 'delivery', assignmentId: first.assignmentId };
    }
    return { kind: 'workspace' };
  }, [selection, deliveries, deliveriesLoaded, grouped]);

  const activeDelivery: DeliveryEntry | null =
    effectiveSelection?.kind === 'delivery' ? (deliveries.find((d) => d.assignmentId === effectiveSelection.assignmentId) ?? null) : null;

  const pendingEscalationGate = useMemo(() => {
    // Availability follows attention alone, so a lagging delivery list cannot hide (or fake) a pending decision.
    if (!taskId || !activeDelivery) return null;
    return (
      attentionGates(snapshot?.attention).find(
        (item) =>
          item.taskId === taskId &&
          item.status === 'pending' &&
          item.lane !== 'lead' &&
          item.detail.type === 'review_escalation' &&
          item.detail.assignmentId === activeDelivery.assignmentId,
      ) ?? null
    );
  }, [taskId, activeDelivery, snapshot?.attention]);

  // A summary-only row has no verified candidate details until a full response returns it.
  const activeUnlisted = activeDelivery !== null && unlisted.has(activeDelivery.assignmentId);
  const diffKey =
    activeDelivery && !activeUnlisted
      ? `${taskId}:${activeDelivery.assignmentId}:${activeDelivery.deliverySha ?? ''}:${activeDelivery.reviewRound}`
      : null;
  useEffect(() => {
    if (!client || !taskId || !activeDelivery || !diffKey) return;
    let cancelled = false;
    setDeliveryDiff((prev) => (prev?.key === diffKey ? prev : { key: diffKey, result: null, error: null }));
    ctl.git.deliveryDiff({ taskId, assignmentId: activeDelivery.assignmentId }).then(
      (result) => {
        if (!cancelled) setDeliveryDiff({ key: diffKey, result, error: null });
      },
      (err) => {
        if (!cancelled) setDeliveryDiff({ key: diffKey, result: null, error: errorMessage(err) });
      },
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ctl, taskId, diffKey, refreshId]);

  const workspaceFiles = useMemo<RenderableDiffFile[]>(() => {
    if (!taskId) return [];
    const byPath = new Map<string, RenderableDiffFile>();
    const gitByPath = new Map<string, GitStatusFile>((gitStatus?.isGitRepo ? gitStatus.files : []).map((f) => [f.path, f]));
    // A revertable (git-tracked) file always shows the git/status record whose fingerprint the revert is pinned to;
    // agent-captured patches only fill in paths git does not report, so preview and revert never diverge.
    const fromGit = (g: GitStatusFile): RenderableDiffFile => ({
      path: g.path,
      status: g.status,
      fromGit: true,
      additions: g.additions,
      deletions: g.deletions,
      unifiedDiff: g.unifiedDiff,
      ...(g.fingerprint ? { fingerprint: g.fingerprint } : {}),
    });
    for (const f of capturedDiffsByTask[taskId] ?? []) {
      const g = gitByPath.get(f.path);
      byPath.set(
        f.path,
        g
          ? fromGit(g)
          : {
              path: f.path,
              status: 'modified',
              fromGit: false,
              additions: f.additions ?? null,
              deletions: f.deletions ?? null,
              unifiedDiff: f.unifiedDiff ?? null,
            },
      );
    }
    for (const g of gitByPath.values()) if (!byPath.has(g.path)) byPath.set(g.path, fromGit(g));
    return [...byPath.values()];
  }, [taskId, gitStatus, capturedDiffsByTask]);

  const deliveryFiles = useMemo<RenderableDiffFile[]>(() => {
    const r = deliveryDiff?.key === diffKey ? deliveryDiff?.result : null;
    return r?.ok
      ? r.files.map((f) => ({
          path: f.path,
          status: f.status,
          fromGit: false,
          additions: f.additions,
          deletions: f.deletions,
          unifiedDiff: f.unifiedDiff,
        }))
      : [];
  }, [deliveryDiff, diffKey]);

  if (!snapshot) return <EmptyState variant="page">暂无任务变更</EmptyState>;

  const isWorkspace = effectiveSelection?.kind === 'workspace';
  const files = isWorkspace ? workspaceFiles : deliveryFiles;
  // Blockers sit under their lines only while the patch on screen is the one they were raised on.
  const verdict = activeDelivery?.latestVerdict ?? null;
  const blockersOfPatch =
    activeDelivery && verdict && openBlockerCount(activeDelivery) > 0 && verdict.reviewedSha === activeDelivery.deliverySha
      ? activeDelivery.blockers
      : [];
  const blockerFile = (b: ReviewBlocker) => matchDiffFile(deliveryFiles, b.file);
  const blockedPaths = new Set(blockersOfPatch.flatMap((b) => blockerFile(b) ?? []));
  const activeFile = files.find((f) => f.path === selectedPath) ?? files.find((f) => blockedPaths.has(f.path)) ?? files[0] ?? null;
  const gitFileCount = gitStatus?.isGitRepo ? gitStatus.totalFiles : 0;
  const visiblePaths = gitStatus?.files.map((file) => file.path) ?? [];
  const paths = subset?.scope === scopeKey ? visiblePaths.filter((p) => subset.paths.includes(p)) : undefined;
  const togglePath = (path: string) => {
    const next = new Set(paths ?? visiblePaths);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    setSubset(next.size === gitFileCount ? null : { scope: scopeKey, paths: [...next] });
  };
  const currentDiff = deliveryDiff?.key === diffKey ? deliveryDiff : null;
  const noted = focusedBlocker && !blockersOfPatch.includes(focusedBlocker) ? [...blockersOfPatch, focusedBlocker] : blockersOfPatch;
  const lineNotes: DiffLineNote[] = noted.flatMap((b) =>
    b.line !== null && activeFile && blockerFile(b) === activeFile.path
      ? [
          {
            line: b.line,
            text: b.why,
            detail: b.repro,
            author: activeDelivery ? blockerAuthor(activeDelivery, b) : undefined,
            focused: b === focusedBlocker,
          },
        ]
      : [],
  );

  const selectEntry = (next: DiffSelection) => {
    setSelection(next);
    setSelectedPath(null);
    setFocusedBlocker(null);
    setMissingBlocker(null);
    setRevertConfirm(null);
  };

  const jumpToBlocker = (blocker: ReviewBlocker) => {
    const match = matchDiffFile(deliveryFiles, blocker.file);
    if (!match) {
      setFocusedBlocker(null);
      setMissingBlocker(blocker);
      return;
    }
    setMissingBlocker(null);
    setFocusedBlocker(blocker);
    setSelectedPath(match);
  };

  const handleLineComment =
    activeDelivery && client && taskId && activeFile && activeFile.unifiedDiff !== null
      ? async ({ line, lineText, comment }: { line: number; lineText: string; comment: string }) => {
          const { text, mentions } = buildLineCommentMessage({
            authorHandle: activeDelivery.authorHandle,
            authorSeatId: activeDelivery.authorSeatId,
            filePath: activeFile.path,
            line,
            lineText,
            comment,
          });
          const res = await ctl.workspace.send({
            taskId,
            text,
            mentions,
            focusSeatId: null,
            clientMessageId: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          });
          if (!res.ok)
            throw new Error(`@${activeDelivery.authorHandle} 当前无法接收消息（${res.rejections.map((r) => r.reason).join('、')}）`);
          pushNotice('info', `已把第 ${line} 行评论发给 @${activeDelivery.authorHandle}`, taskId);
        }
      : isWorkspace && taskId && activeFile
        ? async ({ line, lineText, comment }: { line: number; lineText: string; comment: string }) => {
            book.append(taskId, { text: ['> ' + activeFile.path + ' 第 ' + line + ' 行', '> ' + lineText, '', comment.trim()].join('\n') });
            pushNotice('info', '已加入输入框', taskId);
          }
        : undefined;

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
    setRevertConfirm(null);
    setRevertingPath(relPath);
    try {
      await ctl.git.revert({ projectDir, path: relPath, ...(expectedFingerprint ? { expectedFingerprint } : {}) });
      pushNotice('info', `已还原文件变更：${relPath}`, taskId);
      await loadGitStatus(scope);
    } catch (err) {
      if (isRpcConflict(err)) {
        pushNotice('error', `撤回已取消：${relPath} 在确认期间已发生变化，已刷新状态，请核对后重新确认。`, taskId);
        await loadGitStatus(scope);
      } else pushNotice('error', `还原失败：${errorMessage(err)}`, taskId);
    } finally {
      setRevertingPath(null);
    }
  };

  const acceptedCount = deliveries.filter((d) => d.status === 'accepted').length;
  const mergedCount = deliveries.filter((d) => d.status === 'merged').length;
  // Accepted entries without a reliable list answer count toward neither 待合入 nor 已合入, nor drive merge controls.
  const mergeUnknownCount = deliveries.filter((d) => d.status === 'merge_unknown').length;
  const worktreeHeadKey = snapshot.worktrees
    .map((w) => `${w.seatId ?? '_integration'}:${w.state}:${w.baseSha}:${w.headSha ?? ''}:${w.dirty ? 1 : 0}`)
    .sort()
    .join('|');

  const layoutControl = <SegmentedControl label="代码差异布局" value={diffStyle} options={DIFF_LAYOUTS} onChange={setDiffStyle} />;
  const showMerge = acceptedCount > 0 || mergedCount > 0 || snapshot.worktrees.length > 0 || isIsolatedTask;
  const isMerge = effectiveSelection?.kind === 'merge';
  const needsGitInit = Boolean(projectDir && gitStatus && (!gitStatus.isGitRepo || !gitStatus.headSha));
  const isUnbornRepo = Boolean(gitStatus?.isGitRepo && !gitStatus.headSha);

  return (
    <div className="@container flex flex-1 overflow-hidden bg-background">
      <DiffSidebar
        branch={gitStatus?.branch ?? snapshot.task.integrationBranch ?? '未绑定 Git 仓库'}
        headSha={gitStatus?.headSha ?? null}
        workspaceLabel={isIsolatedLive ? '独立工作树' : '主工作区'}
        summary={`交付 ${deliveries.length} · 工作树 ${snapshot.worktrees.length}`}
        refreshing={refreshing}
        canRefresh={Boolean(projectDir)}
        onRefresh={() => void loadGitStatus(scopeKey)}
        workspaceFileCount={Math.max(gitFileCount, workspaceFiles.length)}
        showMerge={showMerge}
        mergeHint={[
          acceptedCount && `待合入 ${acceptedCount}`,
          mergedCount && `已合入 ${mergedCount}`,
          mergeUnknownCount && `合入状态未知 ${mergeUnknownCount}`,
        ]
          .filter(Boolean)
          .join(' · ')}
        grouped={grouped}
        deliveriesLoaded={deliveriesLoaded}
        hasDeliveries={deliveries.length > 0}
        listError={listError}
        onRetryList={refreshDeliveries}
        selection={effectiveSelection}
        onSelect={selectEntry}
        fileList={
          files.length > 0 && (
            <DiffFileList
              files={files}
              paths={paths}
              togglePath={isWorkspace ? togglePath : undefined}
              activePath={activeFile?.path ?? null}
              blockedPaths={blockedPaths}
              onSelect={(path) => {
                setSelectedPath(path);
                setFocusedBlocker(null);
                setRevertConfirm(null);
              }}
            />
          )
        }
      />

      <section className="flex min-w-0 flex-1 flex-col" aria-label="变更内容">
        {!effectiveSelection && (
          <EmptyState variant="page" data-testid="diff-selection-loading">
            正在读取交付与工作区改动…
          </EmptyState>
        )}

        {isMerge && showMerge && (
          <div className="flex-1 overflow-y-auto px-6 py-5">
            <div className="mx-auto max-w-[760px]">
              <MergePreviewCard
                key={snapshot.task.id}
                taskId={snapshot.task.id}
                autoRefresh={deliveriesLoaded}
                refreshKey={`${refreshId}:${acceptedCount}:${mergedCount}:${worktreeHeadKey}:${(snapshot?.task.contract?.deliveryChecks ?? []).join(',')}`}
                hideWhenEmpty={acceptedCount === 0 && mergedCount === 0 && !isIsolatedTask}
              />
            </div>
          </div>
        )}

        {activeDelivery && (
          <DeliveryHeader
            key={activeDelivery.assignmentId}
            delivery={activeDelivery}
            missingBlocker={missingBlocker}
            onJumpToBlocker={jumpToBlocker}
            onOpenDecision={pendingEscalationGate && taskId ? () => openActionDockGate(taskId, pendingEscalationGate.id) : undefined}
            actions={layoutControl}
          />
        )}
        {isWorkspace && (
          <WorkspaceHeader
            key={scopeKey ?? 'none'}
            taskId={taskId}
            projectDir={projectDir}
            branch={gitStatus?.branch ?? null}
            isGitRepo={Boolean(gitStatus?.isGitRepo)}
            isolatedTargetBranch={isIsolatedLive ? (snapshot.task.targetBranch ?? 'HEAD') : null}
            fileCount={workspaceFiles.length}
            gitFileCount={gitFileCount}
            visible={visiblePaths.length}
            paths={paths}
            selectAll={(all) => {
              if (getSubset() === subset) setSubset(all ? null : { scope: scopeKey, paths: [] });
            }}
            onChanged={() => loadGitStatus(scopeKey)}
            actions={layoutControl}
          />
        )}

        {activeUnlisted && (
          <div
            data-testid="delivery-diff-not-listed"
            className="m-4 flex items-start gap-2 rounded-xl bg-muted px-4 py-5 text-ui text-muted-foreground"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div>
              <div className="font-medium text-foreground">暂无这项派工的提交与 Diff 数据</div>
              <div className="mt-0.5">
                交付列表尚未返回这项派工{listError ? '（读取失败）' : ''}
                ，标题与状态来自实时派工投影。交付列表重新读取成功后会显示代码差异。
              </div>
            </div>
          </div>
        )}
        {activeDelivery && !activeUnlisted && !currentDiff && <EmptyState>正在读取这项交付的代码差异…</EmptyState>}
        {activeDelivery && currentDiff?.error && (
          <Alert variant="destructive" className="m-4 w-auto">
            <AlertDescription className="text-ui text-destructive-subtle-foreground">
              读取交付差异失败：{currentDiff.error}
            </AlertDescription>
          </Alert>
        )}
        {activeDelivery && currentDiff?.result && !currentDiff.result.ok && (
          <div
            data-testid="delivery-diff-unavailable"
            className="m-4 flex items-start gap-2 rounded-xl bg-muted px-4 py-5 text-ui text-muted-foreground"
          >
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div>
              <div className="font-medium text-foreground">{UNAVAILABLE_TITLE[currentDiff.result.reason]}</div>
              <div className="mt-0.5">{currentDiff.result.message}</div>
            </div>
          </div>
        )}
        {activeDelivery && currentDiff?.result?.ok && currentDiff.result.truncated && (
          <div className="mx-4 mt-3 rounded-md bg-warning-subtle px-3 py-1.5 text-xs text-warning-subtle-foreground">
            部分文件太大，只列出文件名，未展开补丁。
          </div>
        )}
        {activeDelivery && currentDiff?.result?.ok && !currentDiff.result.files.length && (
          <EmptyState>这项交付相对基线没有文件变化。</EmptyState>
        )}
        {isWorkspace && needsGitInit && files.length > 0 && (
          <div
            data-testid="enable-git-banner"
            className="mx-4 mt-3 flex items-center justify-between gap-3 rounded-lg border border-border bg-muted px-3.5 py-2.5 text-xs"
          >
            <span className="text-foreground-secondary">
              {isUnbornRepo
                ? '当前目录已初始化 Git，但尚无提交。建立初始提交后即可使用成员工作树隔离、Diff 和回退。'
                : '当前项目目录尚未启用 Git。启用并建立初始提交后即可使用成员工作树隔离、Diff 和回退。'}
            </span>
            <Button type="button" size="sm" data-testid="enable-git-open-btn" onClick={() => setEnableGitOpen(true)}>
              {isUnbornRepo ? '建立初始提交' : '启用 Git'}
            </Button>
          </div>
        )}
        {isWorkspace && !files.length && needsGitInit && (
          <EmptyState variant="framed" data-testid="non-git-empty-state" className="m-4 flex flex-col items-center gap-3 py-14">
            <div className="text-sm font-medium text-foreground">
              {isUnbornRepo ? '当前目录已初始化 Git，但尚无任何提交' : '当前项目目录尚未启用 Git'}
            </div>
            <p className="max-w-md text-xs leading-relaxed text-muted-foreground">
              启用 Git 并建立初始提交后，即可使用成员工作树隔离、代码 Diff 与回合回退能力，无需重启应用或新建任务。
            </p>
            <Button type="button" data-testid="enable-git-open-btn" onClick={() => setEnableGitOpen(true)}>
              {isUnbornRepo ? '建立初始提交' : '启用 Git'}
            </Button>
          </EmptyState>
        )}
        {isWorkspace && !files.length && !needsGitInit && (
          <EmptyState variant="framed" className="m-4 py-14">
            当前工作区干净，尚无未提交或已捕获的代码变更 Diff
          </EmptyState>
        )}

        {!isMerge && files.length > 0 && (
          <FilePatchPane
            activeFile={activeFile}
            layout={diffStyle}
            viewerKey={`${taskId}:${diffKey ?? 'ws'}:${activeFile?.path ?? ''}`}
            lineNotes={lineNotes}
            onLineComment={handleLineComment}
            revert={
              isWorkspace && projectDir
                ? { confirmPath: confirmRevertPath, revertingPath, onRevert: (f) => void handleRevert(f) }
                : undefined
            }
          />
        )}
      </section>
      {projectDir && (
        <EnableGitDialog
          open={enableGitOpen}
          onOpenChange={setEnableGitOpen}
          projectDir={projectDir}
          taskId={taskId}
          isUnbornRepo={isUnbornRepo}
          onEnabled={async () => {
            await loadGitStatus(scopeKey);
            await refreshDeliveries();
          }}
        />
      )}
    </div>
  );
}
