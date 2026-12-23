import { useMemo, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { ApprovalRequest } from '@swarmide/shared';
import { Button, SectionLabel } from '@/components/ui';
import { useSwarmActions } from '../../store/SwarmContext';
import { errorMessage } from '../shared';
import { ApprovalCard } from './ApprovalCard';

const needsIndividualConfirmation = (a: ApprovalRequest): boolean => a.hardGate || a.sandboxEscape === true || a.networkEgress === true;

/** Approvals that must each be confirmed alone, and the rest grouped by member (those may be allowed together). */
export function partitionApprovals(approvals: readonly ApprovalRequest[]) {
  const strict: ApprovalRequest[] = [];
  const map = new Map<string, ApprovalRequest[]>();
  for (const a of approvals) {
    if (needsIndividualConfirmation(a)) strict.push(a);
    else {
      const key = `${a.taskId}:${a.seatId}`;
      map.set(key, [...(map.get(key) ?? []), a]);
    }
  }
  return { strict, groups: [...map.entries()] };
}

export function ApprovalGroups({ approvals, inDock = false }: { approvals: ApprovalRequest[]; inDock?: boolean }) {
  const { getSeatHandle, respondApprovalBatch } = useSwarmActions();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  const { strict, groups } = useMemo(() => partitionApprovals(approvals), [approvals]);

  const allowAll = async (key: string, list: ApprovalRequest[]) => {
    setBusyKey(key);
    try {
      const failed = (await respondApprovalBatch(list.map((a) => a.id))).filter((r) => !r.ok).length;
      setNotes((prev) => ({ ...prev, [key]: failed > 0 ? `${failed} 条未能批量放行，请逐条处理` : '' }));
    } catch (err) {
      setNotes((prev) => ({ ...prev, [key]: errorMessage(err) }));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-3" data-testid="approval-groups">
      {strict.length > 0 && (
        <section
          data-testid="approval-group-strict"
          className={inDock ? undefined : 'space-y-2 rounded-xl border border-destructive-line bg-destructive-subtle p-2'}
        >
          {!inDock && (
            <div className="flex items-center gap-1.5 px-1 text-xs font-semibold text-destructive-subtle-foreground">
              <ShieldAlert className="size-3.5 shrink-0" />
              <span>必须逐条确认（{strict.length}）：硬门禁 / 沙箱外执行 / 网络外发，不参与批量</span>
            </div>
          )}
          {strict.map((ap) => (
            <ApprovalCard key={ap.id} approval={ap} inDock={inDock} />
          ))}
        </section>
      )}
      {groups.map(([key, list]) => {
        const handle = getSeatHandle(list[0]!.taskId, list[0]!.seatId);
        return (
          <section key={key} data-testid={`approval-group-${key}`} className="space-y-2">
            {list.length >= 2 && (
              <div className="flex items-center justify-between gap-2 px-1">
                <SectionLabel as="span">
                  @{handle} · {list.length} 条待确认
                </SectionLabel>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busyKey === key}
                  onClick={() => void allowAll(key, list)}
                  title="只放行这几条，不记住；硬门禁、沙箱外执行与网络请求不在其中"
                >
                  {busyKey === key ? '处理中…' : `@${handle} 全部允许一次（${list.length}）`}
                </Button>
              </div>
            )}
            {notes[key] && (
              <p role="alert" className="px-1 text-2xs text-destructive-subtle-foreground">
                {notes[key]}
              </p>
            )}
            {list.map((ap) => (
              <ApprovalCard key={ap.id} approval={ap} inDock={inDock} />
            ))}
          </section>
        );
      })}
    </div>
  );
}
