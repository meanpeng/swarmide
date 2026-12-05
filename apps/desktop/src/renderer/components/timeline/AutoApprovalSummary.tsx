import { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import type { AutoApprovalSummaryPayload, BoardEvent } from '@swarmide/shared';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { ActivityButton, ActivityDetails } from './ActivityRow';

export function readAutoApprovalSummary(ev: BoardEvent): AutoApprovalSummaryPayload | null {
  const p = ev.payload as Partial<AutoApprovalSummaryPayload> | null;
  if (!p || p.type !== 'auto_approval_summary') return null;
  return {
    type: 'auto_approval_summary',
    seatId: p.seatId as AutoApprovalSummaryPayload['seatId'],
    handle: String(p.handle ?? ''),
    sandboxTotal: Number(p.sandboxTotal) || 0,
    policyTotal: Number(p.policyTotal) || 0,
    sandbox: Array.isArray(p.sandbox) ? p.sandbox : [],
    policy: Array.isArray(p.policy) ? p.policy : [],
  };
}

function CommandList({
  title,
  items,
  total,
}: {
  title: string;
  items: Array<{ text: string; reason?: string }>;
  total: number;
}) {
  if (items.length === 0) return null;
  return (
    <div>
      <div className="mb-1 text-2xs font-medium text-muted-foreground">{title}</div>
      <ul className="space-y-1">
        {items.map((item, i) => (
          <li key={i}>
            <code className="block whitespace-pre-wrap break-all font-mono text-xs text-foreground">{item.text}</code>
            {item.reason && <span className="text-2xs text-muted-foreground">{item.reason}</span>}
          </li>
        ))}
        {total > items.length && (
          <li className="text-2xs text-muted-foreground">… 另有 {total - items.length} 条</li>
        )}
      </ul>
    </div>
  );
}

export function AutoApprovalSummary({ ev, isHighlighted }: { ev: BoardEvent; isHighlighted: boolean }) {
  const [open, setOpen] = useState(false);
  const p = readAutoApprovalSummary(ev);
  if (!p) return null;
  const total = p.sandboxTotal + p.policyTotal;
  const label =
    p.sandboxTotal > 0 && p.policyTotal > 0
      ? `@${p.handle} 自动放行 ${total} 条命令（沙箱内 ${p.sandboxTotal} · 按策略 ${p.policyTotal}）`
      : p.sandboxTotal > 0
        ? `@${p.handle} 在沙箱内自动放行 ${total} 条命令`
        : `@${p.handle} 按策略自动放行 ${total} 条命令`;

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      id={`board-seq-${ev.seq}`}
      data-testid="auto-approval-summary"
      className={`min-w-0 ${isHighlighted ? 'seq-highlight rounded-xl' : ''}`}
    >
      <CollapsibleTrigger asChild>
        <ActivityButton icon={<ShieldCheck className="text-muted-foreground" />} label={label} expandable open={open} />
      </CollapsibleTrigger>
      <CollapsibleContent asChild>
        <ActivityDetails className="space-y-2 py-1 text-xs">
          <CommandList
            title="沙箱内运行（只能写工作树、不能读凭证、不联网）"
            items={p.sandbox.map((s) => ({ text: s.command }))}
            total={p.sandboxTotal}
          />
          <CommandList
            title="按策略放行"
            items={p.policy.map((s) => ({ text: s.command ?? s.title, reason: s.reason }))}
            total={p.policyTotal}
          />
        </ActivityDetails>
      </CollapsibleContent>
    </Collapsible>
  );
}
