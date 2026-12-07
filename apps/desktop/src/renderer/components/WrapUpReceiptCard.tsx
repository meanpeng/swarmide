import { useMemo, useState } from 'react';
import { FieldLabel } from '@/components/ui';
import { ChevronRight, ClipboardCheck } from 'lucide-react';
import type { BoardEvent, BoardSeq, TaskId } from '@swarmide/shared';
import { cn } from '@/lib/utils';
import { useSwarmActions } from '../store/SwarmContext';
import { useShallowSwarm } from './useShallowSelector';
import { summarizeWrapUp, wrapUpTotal, type WrapUpItem } from './taskWrapUp';

const GROUPS = [
  { key: 'experiences', label: '经验' },
  { key: 'records', label: '实测' },
  { key: 'profiles', label: '简历' },
] as const;

/** 右栏的「任务收尾回执」：一行汇总本任务沉淀的经验、归档的实测和更新的简历，展开看明细并跳到对应看板序号。 */
export function WrapUpReceiptCard({ taskId, boardEvents }: { taskId: TaskId; boardEvents: BoardEvent[] }) {
  const { jumpToSeq } = useSwarmActions();
  const { fieldRecords } = useShallowSwarm((s) => ({ fieldRecords: s.fieldRecords }));
  const receipt = useMemo(() => summarizeWrapUp(boardEvents, fieldRecords, taskId), [boardEvents, fieldRecords, taskId]);
  const [open, setOpen] = useState(false);
  if (wrapUpTotal(receipt) === 0) return null;

  const summary = GROUPS.map((g) => `${g.label} ${receipt[g.key].length}`).join(' · ');
  return (
    <section data-testid="wrap-up-receipt" aria-label="任务收尾回执" className="px-4 py-3 border-b border-border">
      <button
        type="button"
        data-testid="wrap-up-receipt-toggle"
        aria-expanded={open}
        aria-controls="wrap-up-receipt-details"
        onClick={() => setOpen((v) => !v)}
        className="group/activity -mx-1 flex w-[calc(100%+0.5rem)] min-w-0 cursor-pointer items-center gap-2 rounded-md px-1 py-1 text-left text-xs outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/60"
      >
        <ClipboardCheck aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="shrink-0 font-medium text-muted-foreground">本任务收尾</span>
        <span className="min-w-0 truncate tabular-nums text-foreground-secondary">{summary}</span>
        <ChevronRight aria-hidden="true" className={cn('ml-auto size-3 shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-90')} />
      </button>
      {open && (
        <div id="wrap-up-receipt-details" data-testid="wrap-up-receipt-details" className="mt-1.5 space-y-2">
          {GROUPS.map((g) => (
            <WrapUpGroup key={g.key} label={g.label} groupKey={g.key} items={receipt[g.key]} onJump={(seq) => void jumpToSeq(taskId, seq, 'chat')} />
          ))}
        </div>
      )}
    </section>
  );
}

function WrapUpGroup({ label, groupKey, items, onJump }: { label: string; groupKey: string; items: WrapUpItem[]; onJump: (seq: BoardSeq) => void }) {
  return (
    <div data-testid={`wrap-up-group-${groupKey}`}>
      <FieldLabel>{label}（{items.length}）</FieldLabel>
      {items.length === 0 ? (
        <div className="pl-2 text-2xs text-muted-foreground">无</div>
      ) : (
        <ul className="mt-0.5 space-y-0.5">
          {items.map((item) => (
            <li key={item.key} className="flex min-w-0 items-baseline gap-1.5 pl-2 text-2xs">
              <span className="min-w-0 flex-1 truncate text-foreground-secondary" title={item.text}>{item.text}</span>
              {item.seq !== null && (
                <button
                  type="button"
                  data-testid={`wrap-up-jump-${item.key}`}
                  onClick={() => onJump(item.seq!)}
                  className="shrink-0 cursor-pointer rounded-sm font-mono text-muted-foreground outline-none hover:text-info-subtle-foreground focus-visible:ring-2 focus-visible:ring-ring/60"
                  aria-label={`跳转到对话中的 #${item.seq}`}
                >
                  #{item.seq}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
