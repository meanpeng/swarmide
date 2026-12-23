import { useDraftBook } from '../composer/drafts';
import { useSwarmStoreState } from '../../store/SwarmContext';
import { useEffect, useRef, useState } from 'react';
import { Ellipsis, GitFork, RotateCcw } from '@/lib/icons';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  DropdownMenuItem,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui';
import { useSwarmActions, useSwarmControllers, useSwarmSelector } from '../../store/SwarmContext';
import { errorMessage, isRpcConflict } from '../shared';

const DRIFT_NOTICE = '工作树在确认期间已发生变化，回退信息已刷新，请核对后重新确认。';

function impactSignature(impact: TaskCheckpointRollbackImpact | undefined): string {
  if (!impact) return '';
  const members = (list: Pick<Seat, 'id' | 'handle'>[]) =>
    [...list]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((m) => `${m.id}:${m.handle}`)
      .join(',');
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
  snapshot: Pick<TaskSnapshot, 'task' | 'seats' | 'worktrees'> | null | undefined,
  boardEvents: readonly BoardEvent[] | undefined,
  taskId: BoardEvent['taskId'],
): string {
  if (!snapshot || snapshot.task.id !== taskId) return '';
  const seats = snapshot.seats.map((s) => `${s.id}:${s.lifecycle}:${s.handle}:${s.worktree?.state ?? ''}`).join(',');
  const worktrees = snapshot.worktrees.map((w) => `${w.seatId ?? 'integration'}:${w.state}:${w.baseSha}`).join(',');
  const mergeEv = boardEvents
    ? [...boardEvents]
        .reverse()
        .find((ev) => ev.taskId === taskId && ev.kind === 'system' && (ev.payload as { type?: unknown } | null)?.type === 'merge_applied')
    : undefined;
  return `${snapshot.task.status}|${seats}|${worktrees}|${mergeEv?.seq ?? 0}`;
}

export function TurnCheckpointActions({ event, checkpoint }: { event: BoardEvent; checkpoint: TurnCheckpointMarker }) {
  const book = useDraftBook();
  const state = useSwarmStoreState();
  const client = useSwarmSelector((s) => s.client);
  const ctl = useSwarmControllers();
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
    ctl.history
      .getCheckpoint({ taskId: event.taskId, turnSeq: event.seq })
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
        if (!cancelled) {
          setLoadError(errorMessage(err));
          setLoadingInfo(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [dialog, client, ctl, event.taskId, event.seq, liveSignature]);

  const run = async (action: () => Promise<boolean>) => {
    setBusy(true);
    setError('');
    try {
      if (await action()) setDialog(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const showLatest = (latest: TurnCheckpointInfo, notice: string) => {
    const usable = latest.scope === 'task' && latest.before && latest.rollbackImpact;
    shownImpactSigRef.current = usable ? impactSignature(latest.rollbackImpact) : null;
    setInfo(latest);
    setImpactChangedNotice(usable ? notice : '');
  };

  const rollback = (mode: CheckpointRollbackMode) => {
    // Lock the preview this click was made on before any await: background refreshes may replace it meanwhile,
    // and a click on the old preview must not authorise the new one.
    const seenSig = info?.scope === 'task' ? impactSignature(info.rollbackImpact) : null;
    const expectedStateToken = info?.stateToken;
    void run(async () => {
      if (!client) throw new Error('内核尚未连接');
      const latest = await ctl.history.getCheckpoint(target);
      if (latest.scope !== 'task' || !latest.before || !latest.rollbackImpact) {
        showLatest(latest, '');
        return false;
      }
      if (
        seenSig !== impactSignature(latest.rollbackImpact) ||
        latest.stateToken !== expectedStateToken ||
        (mode === 'restore_files' && latest.rollbackImpact.restoreBlockedReason)
      ) {
        showLatest(
          latest,
          latest.stateToken !== expectedStateToken ? DRIFT_NOTICE : '任务状态已变更，回退影响范围已刷新，请核对后再次确认。',
        );
        return false;
      }
      const snapshot = state().snapshot;
      const seats =
        snapshot?.task.id === event.taskId
          ? snapshot.seats.filter((s) => s.lifecycle === 'active' && !latest.rollbackImpact?.dismissMembers.some((m) => m.id === s.id))
          : [];
      const originals: BoardEvent[] = [];
      const triggers = event.kind === 'agent_message' && event.payload?.type === 'turn_message' ? event.payload.triggerSeqs : undefined;
      for (const seq of new Set(triggers ?? [checkpoint.contextBeforeSeq])) {
        const matches = (ev: BoardEvent) => ev.taskId === event.taskId && ev.seq === seq;
        let original = state().boardEvents.find(matches);
        if (!original && seq && triggers?.length) {
          const page = await ctl.history.boardPage({ taskId: event.taskId, beforeSeq: (seq + 1) as BoardEvent['seq'], limit: 1 });
          original = page.find(matches);
        }
        if (original?.kind === 'user_message') originals.push(original);
      }
      try {
        await ctl.history.rollbackCheckpoint({ ...target, mode, confirmed: true, ...(expectedStateToken ? { expectedStateToken } : {}) });
      } catch (err) {
        if (!isRpcConflict(err)) throw err;
        showLatest(await ctl.history.getCheckpoint(target), DRIFT_NOTICE);
        return false;
      }

      for (const ev of originals) {
        if (ev.kind !== 'user_message') continue;
        const mentions = ev.payload?.mentions?.filter((m) => seats.some((s) => s.id === m.seatId && s.handle === m.handle));
        book.append(event.taskId, { text: ev.body, mentions, attachments: ev.payload?.attachments });
      }
      pushNotice('info', '已将任务回退到此回合开始前', event.taskId);
      return true;
    });
  };

  const fork = (phase: CheckpointPhase) =>
    void run(async () => {
      if (!client) throw new Error('内核尚未连接');
      const snapshot = await ctl.history.forkCheckpoint({ ...target, phase });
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
  const rollbackAlert = loadingInfo
    ? null
    : loadError ||
      (info && !isTaskInfo ? '此回合为旧版单成员检查点，不支持任务级回退。' : '') ||
      (isTaskInfo && (!info.before || !impact) ? '此回合缺少可用的任务开始检查点，无法回退。' : '');

  return (
    <div className="flex flex-wrap items-center gap-1">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="size-6 p-0 text-current"
            aria-label="更多回合操作"
            title="更多回合操作"
          >
            <Ellipsis className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {checkpoint.before && (
            <DropdownMenuItem onSelect={() => open('rollback')}>
              <RotateCcw aria-hidden className="size-3.5" />
              回退
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => open('fork')}>
            <GitFork aria-hidden className="size-3.5" />
            分叉
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog
        open={dialog !== null}
        onOpenChange={(next) => {
          if (!next && !busy) open(null);
        }}
      >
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
                <p role="status" className="text-muted-foreground">
                  正在评估回退影响…
                </p>
              )}
              {rollbackAlert && (
                <p role="alert" className="text-sm text-destructive">
                  {rollbackAlert}
                </p>
              )}
              {!loadingInfo && !rollbackAlert && isTaskInfo && info?.before && impact && (
                <div data-testid="rollback-impact" className="space-y-2 rounded-lg bg-muted p-3 text-foreground">
                  <div className="font-medium">影响范围预览</div>
                  {impactChangedNotice && (
                    <p
                      role="status"
                      data-testid="rollback-impact-refreshed"
                      className="rounded-md bg-warning-subtle px-2.5 py-1.5 text-warning-subtle-foreground"
                    >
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
                        {impact.restoreMembers.length > 0 ? impact.restoreMembers.map((m) => `@${m.handle}`).join('、') : '无'}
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
                    <p className="rounded-md bg-muted px-2.5 py-1.5 text-muted-foreground">
                      主控直接工作在项目主目录，主工作区里的直接文件改动不会被自动覆盖。
                    </p>
                  )}
                  {impact.restoreBlockedReason && (
                    <div role="status" className="rounded-md bg-warning-subtle px-2.5 py-2 text-warning-subtle-foreground">
                      <p className="font-medium">当前无法还原文件：{impact.restoreBlockedReason}</p>
                      <p className="mt-0.5 text-muted-foreground">可改选「回退并保留改动」，或关闭弹窗后使用「分叉」创建新任务。</p>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => open(null)}>
              取消
            </Button>
            {dialog === 'rollback' ? (
              <>
                <Button type="button" variant="secondary" disabled={!canRollback} onClick={() => rollback('keep_changes')}>
                  回退并保留改动
                </Button>
                <Button type="button" variant="destructive" disabled={!canRestoreFiles} onClick={() => rollback('restore_files')}>
                  回退并还原文件
                </Button>
              </>
            ) : (
              <>
                {checkpoint.before && (
                  <Button type="button" variant="secondary" disabled={busy} onClick={() => fork('before')}>
                    从开始前分叉
                  </Button>
                )}
                {checkpoint.after && (
                  <Button type="button" disabled={busy} onClick={() => fork('after')}>
                    从结束后分叉
                  </Button>
                )}
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
