import { useCallback, useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { SeatId, TaskAllowEntry } from '@swarmide/shared';
import { Button } from '@/components/ui';
import { useShallowSwarm } from './useShallowSelector';

export function TaskAllowlistSection({ seatId }: { seatId: SeatId }) {
  const { client, snapshot } = useShallowSwarm((s) => ({ client: s.client, snapshot: s.snapshot }));
  const taskId = snapshot?.task.id ?? null;
  const [entries, setEntries] = useState<TaskAllowEntry[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pendingKey = (snapshot?.pendingApprovals ?? []).map((a) => a.id).join(',');

  useEffect(() => {
    if (!client || !taskId) return;
    let cancelled = false;
    void client.call('taskAllowlist/list', { taskId })
      .then((list) => { if (!cancelled) setEntries(list.filter((e) => e.seatId === seatId)); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [client, taskId, seatId, pendingKey]);

  const revoke = useCallback(async (pattern: string) => {
    if (!client || !taskId) return;
    setBusy(pattern);
    setError(null);
    try {
      const left = await client.call('taskAllowlist/revoke', { taskId, seatId, pattern });
      setEntries(left.filter((e) => e.seatId === seatId));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }, [client, taskId, seatId]);

  return (
    <div data-testid="task-allowlist" className="space-y-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-foreground">本任务白名单</span>
        <span className="text-2xs text-muted-foreground">仅本任务有效，不会带到别的任务</span>
      </div>
      {entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">还没有记住任何命令。审批时选「本任务内同类都允许」会出现在这里。</p>
      ) : (
        <ul className="space-y-1.5">
          {entries.map((e) => (
            <li key={e.pattern} className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-2.5 py-1.5">
              <code className="min-w-0 truncate font-mono text-xs text-foreground" title={e.display}>{e.display}</code>
              <Button
                type="button" variant="ghost" size="sm"
                disabled={busy === e.pattern}
                onClick={() => void revoke(e.pattern)}
                aria-label={`撤销 ${e.display}`}
                className="h-6 shrink-0 gap-0.5 px-1.5 text-2xs text-muted-foreground hover:text-destructive-subtle-foreground"
              >
                <X className="size-3" />撤销
              </Button>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" className="text-2xs text-destructive-subtle-foreground">{error}</p>}
    </div>
  );
}
