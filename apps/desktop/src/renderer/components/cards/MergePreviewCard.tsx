import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Clock, GitMerge, RefreshCw, XCircle } from 'lucide-react';
import type { MergeGatePayload, MergePreviewResult, ReviewCheckResult, TaskId, WorktreeCleanupReport } from '@swarmide/shared';
import { Alert, AlertDescription, Badge, Button, Card, FeedbackLine } from '@/components/ui';
import { useSwarmControllers } from '../../store/SwarmContext';
import { errorMessage } from '../shared';
import { useShallowSwarm } from '../useShallowSelector';
import { DecisionCardHeader } from './cardPrimitives';

type BoundMergePreview = { taskId: TaskId } & (MergePreviewResult | MergeGatePayload);
const hasCandidate = (preview: BoundMergePreview) => 'diffStats' in preview && preview.diffStats.files > 0;
const verificationOf = (preview: BoundMergePreview) => ('diffStats' in preview ? preview.verification : undefined);
const CHECK_STATUS: Record<ReviewCheckResult['status'], string> = {
  passed: '通过',
  failed: '失败',
  unavailable: '未能执行',
  timed_out: '超时',
};

export function MergePreviewCard({
  taskId: explicitTaskId,
  initialPayload,
  autoRefresh = false,
  refreshKey,
  hideWhenEmpty = false,
}: {
  taskId?: TaskId;
  initialPayload?: MergeGatePayload;
  autoRefresh?: boolean;
  refreshKey?: string | number;
  hideWhenEmpty?: boolean;
}) {
  const ctl = useSwarmControllers();
  const { client, snapshot } = useShallowSwarm((s) => ({ client: s.client, snapshot: s.snapshot }));
  const currentTaskId = explicitTaskId ?? snapshot?.task.id ?? null;

  const [preview, setPreview] = useState<BoundMergePreview | null>(() =>
    initialPayload && currentTaskId ? { taskId: currentTaskId, ...initialPayload } : null,
  );
  const [status, setStatus] = useState<'ready' | 'stale' | 'merged' | 'conflict'>(initialPayload?.status ?? 'ready');
  const [mergedSha, setMergedSha] = useState<string | null>(initialPayload?.mergedSha ?? null);
  const [busy, setBusy] = useState(false);
  const [retained, setRetained] = useState<WorktreeCleanupReport['retained']>([]);
  const [error, setError] = useState<string | null>(null);
  const [softNote, setSoftNote] = useState<string | null>(null);

  const currentTaskIdRef = useRef(currentTaskId);
  currentTaskIdRef.current = currentTaskId;
  const previewReqSeqRef = useRef(0);
  const applyingRef = useRef(false);
  const startingCheck = useRef<TaskId | null>(null);
  const statusRef = useRef(status);
  statusRef.current = status;

  const isLatestReq = (taskId: TaskId, seq: number) => currentTaskIdRef.current === taskId && previewReqSeqRef.current === seq;

  useEffect(() => {
    previewReqSeqRef.current += 1;
    setPreview(currentTaskId && initialPayload ? { taskId: currentTaskId, ...initialPayload } : null);
    setStatus(initialPayload?.status ?? 'ready');
    setMergedSha(initialPayload?.mergedSha ?? null);
    setRetained([]);
    setError(null);
    setSoftNote(null);
    setBusy(false);
  }, [currentTaskId, initialPayload]);

  const loadPreview = async (auto = false) => {
    if (!client || !currentTaskId) return;
    const reqTaskId = currentTaskId,
      reqSeq = ++previewReqSeqRef.current;
    setBusy(true);
    setError(null);
    setSoftNote(null);
    try {
      const res = await ctl.git.mergePreview({ taskId: reqTaskId });
      if (!isLatestReq(reqTaskId, reqSeq)) return;
      setPreview({ taskId: reqTaskId, ...res });
      if (statusRef.current !== 'merged') setStatus('ready');
    } catch (err) {
      if (isLatestReq(reqTaskId, reqSeq)) {
        const msg = errorMessage(err);
        if (auto) setSoftNote(msg);
        else setError(msg);
      }
    } finally {
      if (isLatestReq(reqTaskId, reqSeq)) setBusy(false);
    }
  };

  const autoLoadRef = useRef(loadPreview);
  autoLoadRef.current = loadPreview;
  useEffect(() => {
    if (autoRefresh && client && currentTaskId && statusRef.current !== 'merged' && !applyingRef.current) void autoLoadRef.current(true);
  }, [autoRefresh, client, currentTaskId, refreshKey]);

  useEffect(() => {
    if (!client || !currentTaskId) return;
    return ctl.git.onMergeCheckUpdated(({ taskId }) => {
      if (taskId === currentTaskIdRef.current && statusRef.current !== 'merged' && !applyingRef.current) void autoLoadRef.current(true);
    });
  }, [client, ctl, currentTaskId]);

  const runChecks = async () => {
    if (!client || !currentTaskId || preview?.taskId !== currentTaskId || startingCheck.current === currentTaskId) return;
    const taskId = currentTaskId;
    startingCheck.current = taskId;
    setBusy(true);
    setError(null);
    try {
      await ctl.git.mergeCheck({ taskId, expectedTargetHead: preview.targetHead, expectedCandidateSha: preview.candidateSha });
      if (currentTaskIdRef.current === taskId) await autoLoadRef.current(false);
    } catch (err) {
      if (currentTaskIdRef.current === taskId) {
        setError(errorMessage(err));
        setBusy(false);
      }
    } finally {
      if (startingCheck.current === taskId) startingCheck.current = null;
    }
  };

  const applyMerge = async () => {
    const verification = preview && verificationOf(preview);
    if (
      !client ||
      !currentTaskId ||
      !preview ||
      preview.taskId !== currentTaskId ||
      busy ||
      preview.mainDirtyOverlap?.length ||
      (verification && verification.status !== 'passed') ||
      !hasCandidate(preview)
    )
      return;
    const reqTaskId = currentTaskId,
      applySeq = ++previewReqSeqRef.current;
    applyingRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const res = await ctl.git.mergeApply({
        taskId: reqTaskId,
        expectedTargetHead: preview.targetHead,
        expectedCandidateSha: preview.candidateSha,
      });
      if (!isLatestReq(reqTaskId, applySeq)) return;
      setStatus(res.status);
      setMergedSha(res.mergedSha);
      setRetained(res.cleanup?.retained ?? []);
      if (res.status === 'stale' || res.status === 'conflict') {
        const refreshed = await ctl.git.mergePreview({ taskId: reqTaskId });
        if (isLatestReq(reqTaskId, applySeq)) setPreview({ taskId: reqTaskId, ...refreshed });
      }
    } catch (err) {
      if (isLatestReq(reqTaskId, applySeq)) setError(errorMessage(err));
    } finally {
      applyingRef.current = false;
      if (isLatestReq(reqTaskId, applySeq)) setBusy(false);
    }
  };

  const boundPreview = preview && currentTaskId && preview.taskId === currentTaskId ? preview : null;
  const dirtyOverlap = boundPreview?.mainDirtyOverlap ?? [];
  const isEmptyCandidate = Boolean(boundPreview && 'diffStats' in boundPreview && !hasCandidate(boundPreview));
  const verification = boundPreview ? verificationOf(boundPreview) : undefined;
  const checksBlockMerge = verification !== undefined && verification.status !== 'passed';

  if (hideWhenEmpty && status !== 'merged' && ((!boundPreview && (busy || softNote)) || isEmptyCandidate)) return null;

  return (
    <Card className="rounded-xl bg-card p-3.5 shadow-xs">
      <DecisionCardHeader
        icon={<GitMerge className="size-3.5" />}
        tone="success"
        title="合入预览与确认"
        description="仅合入本地目标分支，不会自动推送到远端"
        aside={
          <Button type="button" variant="outline" size="sm" disabled={busy || !currentTaskId} onClick={() => void loadPreview(false)}>
            <RefreshCw className={`size-3 ${busy ? 'animate-spin' : ''}`} />
            刷新预览
          </Button>
        }
      />

      {status === 'stale' && (
        <Alert variant="warning">
          <AlertTriangle className="size-4" />
          <AlertDescription className="text-xs text-warning-subtle-foreground">
            目标分支或候选提交已变化。请核对刷新后的预览，再确认合入。
          </AlertDescription>
        </Alert>
      )}
      {status === 'conflict' && dirtyOverlap.length === 0 && (
        <Alert variant="destructive">
          <AlertDescription className="text-xs text-destructive-subtle-foreground">
            检测到合入冲突，请检查目标分支和候选变更。
          </AlertDescription>
        </Alert>
      )}
      {status !== 'merged' && (boundPreview?.mainDirty || dirtyOverlap.length > 0) && (
        <Alert variant="warning" role="status">
          <AlertDescription className="text-xs text-warning-subtle-foreground">
            {dirtyOverlap.length > 0 ? (
              <>
                目标工作区的未提交改动与候选提交重叠。处理以下文件后刷新预览。
                <ul className="mt-1 list-disc pl-5">
                  {dirtyOverlap.map((p) => (
                    <li key={p}>
                      <code className="font-mono">{p}</code>
                    </li>
                  ))}
                </ul>
              </>
            ) : (
              '目标工作区有未提交改动，可以继续合入。'
            )}
          </AlertDescription>
        </Alert>
      )}
      {retained.length > 0 && (
        <Alert variant="warning" role="status">
          <AlertDescription className="text-xs text-warning-subtle-foreground">
            已保留以下工作树
            <ul className="mt-1 list-disc pl-5">
              {retained.map((item) => (
                <li key={`${item.branch}:${item.path}`}>
                  <code className="break-all font-mono">{item.path || item.branch}</code> · {item.reason}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}
      <FeedbackLine text={error} size="xs" />

      {boundPreview ? (
        <div className="space-y-2.5 rounded-lg border border-border bg-surface p-3 text-xs">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <div>
              <div className="text-2xs text-muted-foreground">目标分支</div>
              <div className="mt-0.5 font-mono font-medium text-foreground">
                {boundPreview.targetBranch} <span className="text-muted-foreground">({boundPreview.targetHead})</span>
              </div>
            </div>
            <div>
              <div className="text-2xs text-muted-foreground">候选提交 SHA</div>
              <div data-testid="merge-candidate-sha" className="mt-0.5 font-mono font-medium text-foreground">
                {boundPreview.candidateSha}
              </div>
            </div>
            <div className="col-span-2 min-w-0 sm:col-span-1">
              <div className="text-2xs text-muted-foreground">变更统计</div>
              <div className="mt-0.5 whitespace-pre-wrap break-words font-mono text-foreground">{boundPreview.diffStat}</div>
            </div>
          </div>
          {boundPreview.checks.length > 0 && (
            <div className="space-y-1.5 border-t border-border pt-2">
              <div className="font-medium text-foreground">交付审查</div>
              <div className="flex flex-wrap gap-2">
                {boundPreview.checks.map((chk) => (
                  <Badge key={chk.name} variant={chk.ok === true ? 'success' : chk.ok === false ? 'destructive' : 'muted'}>
                    {chk.ok === true ? (
                      <CheckCircle2 className="size-3" />
                    ) : chk.ok === false ? (
                      <XCircle className="size-3" />
                    ) : (
                      <Clock className="size-3" />
                    )}
                    {chk.name}
                  </Badge>
                ))}
              </div>
            </div>
          )}
          {verification && (
            <div className="space-y-1.5 border-t border-border pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">集成检查</span>
                {status !== 'merged' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy || isEmptyCandidate || verification.status === 'running'}
                    onClick={() => void runChecks()}
                  >
                    {verification.status === 'running' ? '正在检查…' : verification.status === 'pending' ? '运行检查' : '重新检查'}
                  </Button>
                )}
              </div>
              {!verification.results.length ? (
                <div className="text-muted-foreground">{verification.scripts.map((s) => `npm run ${s}`).join('、')}</div>
              ) : (
                verification.results.map((r) => (
                  <details key={r.command} className="rounded border border-border px-2 py-1">
                    <summary className="cursor-pointer">
                      <code>{r.command}</code> · {CHECK_STATUS[r.status]}
                    </summary>
                    {r.output && <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words">{r.output}</pre>}
                  </details>
                ))
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="text-xs text-muted-foreground">
          {softNote ?? (busy ? '正在获取最新合入状态…' : '点击右上角「刷新预览」获取最新合入状态')}
        </div>
      )}

      <div className="flex items-center justify-end gap-2">
        {status === 'merged' ? (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success-subtle-foreground">
            <CheckCircle2 className="size-4" />
            已合入 {boundPreview?.targetBranch}（{mergedSha ?? '完成'}）
          </span>
        ) : (
          <Button
            type="button"
            size="sm"
            disabled={!boundPreview || !hasCandidate(boundPreview) || busy || dirtyOverlap.length > 0 || checksBlockMerge}
            data-testid="merge-apply-btn"
            onClick={() => void applyMerge()}
          >
            <GitMerge className="size-3.5" />
            {busy ? '合入中…' : isEmptyCandidate ? '暂无可合入提交' : `合入到 ${boundPreview?.targetBranch ?? 'main'}`}
          </Button>
        )}
      </div>
    </Card>
  );
}
