import { useEffect, useRef, useState } from 'react';
import { GitFork, RotateCcw } from 'lucide-react';
import type {
  BoardEvent,
  CheckpointPhase,
  CheckpointRollbackMode,
  Seat,
  TaskCheckpointRollbackImpact,
  TaskSnapshot,
  TurnCheckpointInfo,
  TurnCheckpointMarker,
} from '@swarmide/shared';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../../store/SwarmContext';

function impactSignature(impact: TaskCheckpointRollbackImpact | undefined): string {
  if (!impact) return '';
  const members = (list: Pick<Seat, 'id' | 'handle'>[]) =>
    [...list].sort((a, b) => a.id.localeCompare(b.id)).map((m) => `${m.id}:${m.handle}`).join(',');
  return JSON.stringify({
    restoreIntegration: impact.restoreIntegration,
    restoreMembers: members(impact.restoreMembers),
    dismissMembers: members(impact.dismissMembers),
    leadUsesProjectDir: Boolean(impact.leadUsesProjectDir),
    mergedIntoTarget: impact.mergedIntoTarget,
    restoreBlockedReason: impact.restoreBlockedReason ?? null,
  });
}

function rollbackLiveSignature(
  snapshot: TaskSnapshot | null | undefined,
  boardEvents: readonly BoardEvent[] | undefined,
  taskId: BoardEvent['taskId'],
): string {
  if (!snapshot || snapshot.task.id !== taskId) return '';
  const seats = snapshot.seats
    .map((s) => `${s.id}:${s.lifecycle}:${s.handle}:${s.worktree?.state ?? ''}`)
    .join(',');
  const worktrees = snapshot.worktrees
    .map((w) => `${w.seatId ?? 'integration'}:${w.state}:${w.baseSha}`)
    .join(',');
  let lastMergeSeq = 0;
  if (boardEvents) {
    for (let i = boardEvents.length - 1; i >= 0; i -= 1) {
      const ev = boardEvents[i]!;
      if (ev.taskId === taskId && ev.kind === 'system' && ev.payload && typeof ev.payload === 'object'
        && (ev.payload as { type?: unknown }).type === 'merge_applied') {
        lastMergeSeq = ev.seq;
        break;
      }
    }
  }
  return `${snapshot.task.status}|${seats}|${worktrees}|${lastMergeSeq}`;
}

export function TurnCheckpointActions({ event, checkpoint }: { event: BoardEvent; checkpoint: TurnCheckpointMarker }) {
  const client = useSwarmSelector((s) => s.client);
  const liveSignature = useSwarmSelector((s) => rollbackLiveSignature(s.snapshot, s.boardEvents, event.taskId));
  const { selectTask, pushNotice } = useSwarmActions();
  const [dialog, setDialog] = useState<'rollback' | 'fork' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [info, setInfo] = useState<TurnCheckpointInfo | null>(null);
  const [loadError, setLoadError] = useState('');
  const [impactChangedNotice, setImpactChangedNotice] = useState('');
  const shownImpactSigRef = useRef<string | null>(null);
  const target = { taskId: event.taskId, turnSeq: event.seq };

  useEffect(() => {
    if (dialog !== 'rollback') return;
    if (!client) {
      setLoadingInfo(false);
      setInfo(null);
      setLoadError('内核尚未连接');
      return;
    }
    let cancelled = false;
    setLoadingInfo(true);
    setLoadError('');
    client.call('checkpoint/get', { taskId: event.taskId, turnSeq: event.seq })
      .then((res) => {
        if (cancelled) return;
        const nextSig = res.scope === 'task' && res.before && res.rollbackImpact ? impactSignature(res.rollbackImpact) : null;
        if (shownImpactSigRef.current !== null && nextSig !== shownImpactSigRef.current) {
          setImpactChangedNotice('任务状态已变更，回退影响范围已刷新，请重新确认。');
        }
        shownImpactSigRef.current = nextSig;
        setInfo(res);
        setLoadingInfo(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(err instanceof Error ? err.message : String(err));
        setLoadingInfo(false);
      });
    return () => { cancelled = true; };
  }, [dialog, client, event.taskId, event.seq, liveSignature]);

  const run = async (action: () => Promise<boolean>) => {
    setBusy(true);
    setError('');
    try {
      const done = await action();
      if (done) setDialog(null);
    }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };

  const rollback = (mode: CheckpointRollbackMode) => void run(async () => {
    if (!client) throw new Error('内核尚未连接');
    const latest = await client.call('checkpoint/get', target);
    if (latest.scope !== 'task' || !latest.before || !latest.rollbackImpact) {
      shownImpactSigRef.current = null;
      setInfo(latest);
      setImpactChangedNotice('');
      return false;
    }
    const latestSig = impactSignature(latest.rollbackImpact);
    if (shownImpactSigRef.current !== latestSig || (mode === 'restore_files' && latest.rollbackImpact.restoreBlockedReason)) {
      shownImpactSigRef.current = latestSig;
      setInfo(latest);
      setImpactChangedNotice('任务状态已变更，回退影响范围已刷新，请核对后再次确认。');
      return false;
    }
    await client.call('checkpoint/rollback', { ...target, mode, confirmed: true });
    pushNotice('info', '已将任务回退到此回合开始前', event.taskId);
    return true;
  });

  const fork = (phase: CheckpointPhase) => void run(async () => {
    if (!client) throw new Error('内核尚未连接');
    const snapshot = await client.call('checkpoint/fork', { ...target, phase });
    await selectTask(snapshot.task.id);
    return true;
  });

  const open = (next: 'rollback' | 'fork' | null) => {
    setError('');
    setLoadError('');
    setImpactChangedNotice('');
    setInfo(null);
    shownImpactSigRef.current = null;
    setLoadingInfo(next === 'rollback');
    setDialog(next);
  };

  const isTaskInfo = info?.scope === 'task';
  const impact = isTaskInfo ? info.rollbackImpact : undefined;
  const canRollback = !busy && !loadingInfo && !loadError && Boolean(isTaskInfo && info?.before && impact);
  const canRestoreFiles = canRollback && !impact?.restoreBlockedReason;

  return (
    <div className="flex flex-wrap items-center gap-1">
      {checkpoint.before && (
        <Button type="button" variant="ghost" size="sm" className="h-6 gap-1 px-1.5 text-xs text-muted-foreground" onClick={() => open('rollback')}>
          <RotateCcw aria-hidden="true" className="size-3" />回退
        </Button>
      )}
      <Button type="button" variant="ghost" size="sm" className="h-6 gap-1 px-1.5 text-xs text-muted-foreground" onClick={() => open('fork')}>
        <GitFork aria-hidden="true" className="size-3" />分叉
      </Button>

      <Dialog open={dialog !== null} onOpenChange={(next) => { if (!next && !busy) open(null); }}>
        <DialogContent showCloseButton={!busy}>
          <DialogHeader>
            <DialogTitle>{dialog === 'rollback' ? '回退任务到本回合开始前' : '从本回合分叉新任务'}</DialogTitle>
            <DialogDescription>
              {dialog === 'rollback'
                ? '将任务对话、待处理队列与进行中的协作状态回退到主控本回合开始前，看板历史记录会保留。'
                : '基于主控本回合开始前或结束后的任务快照创建新任务；如当前任务关联 Git 仓库，新任务将在独立工作树中打开并带入当时的代码与近期对话。'}
            </DialogDescription>
          </DialogHeader>

          {dialog === 'rollback' && (
            <div className="space-y-2 text-xs">
              {loadingInfo && (
                <p role="status" className="text-muted-foreground">正在评估回退影响…</p>
              )}
              {!loadingInfo && loadError && (
                <p role="alert" className="text-sm text-destructive">{loadError}</p>
              )}
              {!loadingInfo && !loadError && info && !isTaskInfo && (
                <p role="alert" className="text-sm text-destructive">此回合为旧版单岗位检查点，不支持任务级回退。</p>
              )}
              {!loadingInfo && !loadError && isTaskInfo && (!info.before || !impact) && (
                <p role="alert" className="text-sm text-destructive">此回合缺少可用的任务开始检查点，无法回退。</p>
              )}
              {!loadingInfo && !loadError && isTaskInfo && info.before && impact && (
                <div data-testid="rollback-impact" className="space-y-2 rounded-lg border border-border bg-secondary/40 p-3 text-foreground">
                  <div className="font-medium">影响范围预览</div>
                  {impactChangedNotice && (
                    <p role="status" data-testid="rollback-impact-refreshed" className="rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-warning-subtle-foreground">
                      {impactChangedNotice}
                    </p>
                  )}
                  <ul className="space-y-1 text-muted-foreground">
                    <li>
                      集成分支：
                      <span className="text-foreground">
                        {impact.restoreIntegration ? '选择「回退并还原文件」时将还原到本回合开始前' : '无需还原集成工作树'}
                      </span>
                    </li>
                    <li>
                      还原成员工作树：
                      <span className="text-foreground">
                        {impact.restoreMembers.length > 0
                          ? impact.restoreMembers.map((m) => `@${m.handle}`).join('、')
                          : '无'}
                      </span>
                    </li>
                    {impact.dismissMembers.length > 0 && (
                      <li>
                        自动解雇后招成员（无论是否还原文件，都会清理其独立工作树与会话）：
                        <span className="font-medium text-warning-subtle-foreground">
                          {impact.dismissMembers.map((m) => `@${m.handle}`).join('、')}
                        </span>
                      </li>
                    )}
                  </ul>
                  {impact.leadUsesProjectDir && (
                    <p className="rounded-md border border-border/80 bg-background/70 px-2.5 py-1.5 text-muted-foreground">
                      主控直接工作在项目主目录，主工作区里的直接文件改动不会被自动覆盖。
                    </p>
                  )}
                  {impact.restoreBlockedReason && (
                    <div role="status" className="rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2 text-warning-subtle-foreground">
                      <p className="font-medium">当前无法还原文件：{impact.restoreBlockedReason}</p>
                      <p className="mt-0.5 text-muted-foreground">可改选「回退并保留改动」，或关闭弹窗后使用「分叉」创建新任务。</p>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => open(null)}>取消</Button>
            {dialog === 'rollback' ? (
              <>
                <Button type="button" variant="secondary" disabled={!canRollback} onClick={() => rollback('keep_changes')}>回退并保留改动</Button>
                <Button type="button" variant="destructive" disabled={!canRestoreFiles} onClick={() => rollback('restore_files')}>回退并还原文件</Button>
              </>
            ) : (
              <>
                {checkpoint.before && <Button type="button" variant="secondary" disabled={busy} onClick={() => fork('before')}>从开始前分叉</Button>}
                {checkpoint.after && <Button type="button" disabled={busy} onClick={() => fork('after')}>从结束后分叉</Button>}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
