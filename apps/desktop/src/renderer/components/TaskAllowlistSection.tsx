import { attentionApprovals } from '../store/taskState';
import { useCallback, useEffect, useState } from 'react';
import type { SeatId, TaskAllowEntry } from '@swarmide/shared';
import { Button, ListGroup, SectionLabel } from '@/components/ui';
import { useSwarmControllers } from '../store/SwarmContext';
import { errorMessage } from './shared';
import { useShallowSwarm } from './useShallowSelector';

export function TaskAllowlistSection({ seatId }: { seatId: SeatId }) {
  const ctl = useSwarmControllers();
  const { client, snapshot } = useShallowSwarm((s) => ({ client: s.client, snapshot: s.snapshot }));
  const taskId = snapshot?.task.id ?? null;
  const [entries, setEntries] = useState<TaskAllowEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingKey = attentionApprovals(snapshot?.attention)
    .map((a) => a.id)
    .join(',');

  useEffect(() => {
    if (!client || !taskId) return;
    let cancelled = false;
    void ctl.settings
      .listTaskAllowlist({ taskId })
      .then((list) => {
        if (!cancelled) setEntries(list.filter((e) => e.seatId === seatId));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, ctl, taskId, seatId, pendingKey]);

  const revoke = useCallback(
    async (pattern: string) => {
      if (!client || !taskId) return;
      setBusy(pattern);
      setError(null);
      try {
        setEntries((await ctl.settings.revokeTaskAllowlist({ taskId, seatId, pattern })).filter((e) => e.seatId === seatId));
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setBusy(null);
      }
    },
    [client, ctl, taskId, seatId],
  );

  return (
    <div data-testid="task-allowlist" className="space-y-2 text-xs">
      <SectionLabel>本任务自动放行的命令</SectionLabel>
      {!entries.length ? (
        <p className="text-xs text-muted-foreground">暂无。审批时选「本任务内同类都允许」的命令会列在这里，只在本任务有效。</p>
      ) : (
        <ListGroup role="list">
          {entries.map((e) => (
            <div role="listitem" key={e.pattern} className="flex items-center justify-between gap-2 py-1.5 pr-1.5 pl-3.5">
              <code className="min-w-0 truncate font-mono text-xs text-foreground" title={e.display}>
                {e.display}
              </code>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy === e.pattern}
                onClick={() => void revoke(e.pattern)}
                aria-label={`撤销 ${e.display}`}
                className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-destructive-subtle-foreground"
              >
                撤销
              </Button>
            </div>
          ))}
        </ListGroup>
      )}
      {error && (
        <p role="alert" className="text-2xs text-destructive-subtle-foreground">
          {error}
        </p>
      )}
    </div>
  );
}
