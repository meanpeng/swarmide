import { useState } from 'react';
import { GitFork, RotateCcw } from 'lucide-react';
import type { BoardEvent, CheckpointPhase, CheckpointRollbackMode, TurnCheckpointMarker } from '@swarmide/shared';
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui';
import { useSwarmActions, useSwarmSelector } from '../../store/SwarmContext';

export function TurnCheckpointActions({ event, checkpoint }: { event: BoardEvent; checkpoint: TurnCheckpointMarker }) {
  const client = useSwarmSelector((s) => s.client);
  const { selectTask, pushNotice } = useSwarmActions();
  const [dialog, setDialog] = useState<'rollback' | 'fork' | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const target = { taskId: event.taskId, turnSeq: event.seq };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try { await action(); setDialog(null); }
    catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    finally { setBusy(false); }
  };
  const rollback = (mode: CheckpointRollbackMode) => void run(async () => {
    if (!client) throw new Error('内核尚未连接');
    await client.call('checkpoint/rollback', { ...target, mode, confirmed: true });
    pushNotice('info', '已回退到此回合开始前', event.taskId);
  });
  const fork = (phase: CheckpointPhase) => void run(async () => {
    if (!client) throw new Error('内核尚未连接');
    const snapshot = await client.call('checkpoint/fork', { ...target, phase });
    await selectTask(snapshot.task.id);
  });
  const open = (next: 'rollback' | 'fork' | null) => { setError(''); setDialog(next); };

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
            <DialogTitle>{dialog === 'rollback' ? '回退到本回合开始前' : '从本回合分叉新任务'}</DialogTitle>
            <DialogDescription>
              {dialog === 'rollback'
                ? '下次发消息时，该岗位将从本回合之前的近期对话继续，看板保留历史。还原会恢复独立工作树的 Git 跟踪文件、暂存区及分支位置。此后新增且已暂存或提交的文件会移除，未跟踪文件会保留。'
                : '选择新任务的起点。分叉将在独立工作树中打开，并带入当时的 Git 跟踪文件和近期对话。'}
            </DialogDescription>
          </DialogHeader>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={() => open(null)}>取消</Button>
            {dialog === 'rollback' ? (
              <>
                <Button type="button" variant="secondary" disabled={busy} onClick={() => rollback('keep_changes')}>回退并保留改动</Button>
                <Button type="button" variant="destructive" disabled={busy} onClick={() => rollback('restore_files')}>回退并还原文件</Button>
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
