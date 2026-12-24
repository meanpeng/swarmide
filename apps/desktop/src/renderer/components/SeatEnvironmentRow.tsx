import { useEffect, useState } from 'react';
import type { SeatId, TaskId, WorktreeEnvironment } from '@swarmide/shared';
import { Button, FeedbackLine } from '@/components/ui';
import { useSwarmControllers, useSwarmSelector } from '../store/SwarmContext';
import { EnvironmentRunView } from './EnvironmentRunView';
import { errorMessage } from './shared';

/** Initialization of this seat's worktree: state, log, retry and cancel. Hidden when the project has nothing configured. */
export function SeatEnvironmentRow({ taskId, seatId, busy }: { taskId: TaskId; seatId: SeatId; busy: boolean }) {
  const { environment } = useSwarmControllers();
  const client = useSwarmSelector((s) => s.client);
  const [state, setState] = useState<WorktreeEnvironment | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!client) return;
    let alive = true;
    let pushed = false;
    setState(null);
    setError(null);
    const load = () =>
      environment.worktree({ taskId, seatId }).then(
        (next) => {
          // A push that arrived while the request was on its way is newer.
          if (alive) setState((cur) => (pushed && cur ? { ...next, run: cur.run } : next));
        },
        (err) => {
          if (alive) setError(errorMessage(err));
        },
      );
    const off = environment.onUpdated(({ run }) => {
      if (run.taskId !== taskId || (run.seatId !== null && run.seatId !== seatId)) return;
      // The run of a forked task's shared worktree names no seat: the kernel decides whether it is this one's.
      if (run.seatId === null) return void load();
      pushed = true;
      setState({ configured: true, run });
    });
    void load();
    return () => {
      alive = false;
      off();
    };
  }, [client, environment, taskId, seatId]);

  if (!state || (!state.configured && !state.run)) return <FeedbackLine text={error} size="xs" />;
  const { run } = state;
  const act = async (work: () => Promise<unknown>) => {
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div data-testid="seat-drawer-environment" className="space-y-1.5 px-3.5 py-3">
      <div className="flex items-center justify-between gap-3">
        <span className="text-muted-foreground">项目环境</span>
        {run?.status === 'running' ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="seat-environment-cancel"
            onClick={() => void act(() => environment.cancel({ runId: run.runId }))}
          >
            取消
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || !state.configured}
            title={busy ? '等这一回合结束再初始化' : undefined}
            data-testid="seat-environment-run"
            onClick={() => void act(() => environment.run({ taskId, seatId }))}
          >
            {run && ['failed', 'timed_out', 'cancelled'].includes(run.status) ? '重试' : '重新初始化'}
          </Button>
        )}
      </div>
      {run ? (
        <EnvironmentRunView run={run} testId="seat-environment-run-view" />
      ) : (
        <p className="text-xs text-muted-foreground">这个工作树在设置项目环境之前创建，还没有初始化过。</p>
      )}
      <FeedbackLine text={error} size="xs" />
    </div>
  );
}
