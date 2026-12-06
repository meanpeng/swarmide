import { useState, type ReactNode } from 'react';
import { CornerDownRight, GitPullRequestArrow, MessageSquare, SearchCheck, Send, ShieldCheck, Users } from 'lucide-react';
import type { BoardEvent } from '@swarmide/shared';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { cn } from '@/lib/utils';
import { ActivityButton, ActivityDetails, type ActivityTone } from './ActivityRow';
import { MarkdownContent } from '../MarkdownContent';
import {
  describeCollabChain, handoffTargets, handoffTitle, isAutoApprovalSummary, readReviewRequest, readReviewVerdict,
  recipientHandles, senderHandle, summarizeCollabRun, summarizeReviewEvent, type HandleOf,
} from './mainline';

export const isCompactCollabKind = (ev: BoardEvent): boolean =>
  ev.kind === 'review_request' || ev.kind === 'review_verdict' || ev.kind === 'handoff';

export function CompactCollabEvent({ ev, handleOf, isHighlighted, incoming = false }: {
  ev: BoardEvent; handleOf: HandleOf; isHighlighted: boolean; incoming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  let icon = <SearchCheck className="text-muted-foreground" />;
  let label: string;
  let tone: ActivityTone = 'default';
  const chips: string[] = [];

  if (ev.kind === 'agent_message' || ev.kind === 'handoff') {
    const isHandoff = ev.kind === 'handoff';
    icon = isHandoff ? <Send className="text-muted-foreground" /> : <MessageSquare className="text-muted-foreground" />;
    const targets = isHandoff ? handoffTargets(ev, handleOf) : recipientHandles(ev, handleOf);
    const title = handoffTitle(ev.body);
    label = `${isHandoff ? '派活' : senderHandle(ev, handleOf)} → ${targets.length ? targets.map((t) => `@${t}`).join('、') : '成员'}${title ? `：${title}` : ''}`;
  } else if (ev.kind === 'review_request') {
    icon = <GitPullRequestArrow className="text-muted-foreground" />;
    label = summarizeReviewEvent(ev, handleOf);
    const r = readReviewRequest(ev);
    if (r.sha) chips.push(r.sha.slice(0, 7));
  } else {
    label = summarizeReviewEvent(ev, handleOf);
    const v = readReviewVerdict(ev);
    if (v.verdict === 'approve') tone = 'success';
    else if (v.verdict === 'changes_requested') tone = 'warning';
    if (v.suggestionCount > 0) chips.push(`${v.suggestionCount} 条建议`);
  }

  const row = (
    <Collapsible
      open={open} onOpenChange={setOpen} id={`board-seq-${ev.seq}`} data-testid={`compact-${ev.kind}`} data-incoming={incoming || undefined}
      className={cn('min-w-0', incoming && 'w-fit max-w-[76%] rounded-xl border border-border bg-card p-0.5 shadow-xs', isHighlighted && 'seq-highlight rounded-xl')}
    >
      <CollapsibleTrigger asChild>
        <ActivityButton
          icon={icon} label={label} tone={tone} expandable open={open}
          meta={chips.map((c) => <span key={c} className="font-mono text-2xs tabular-nums text-muted-foreground">{c}</span>)}
        />
      </CollapsibleTrigger>
      <CollapsibleContent asChild>
        <ActivityDetails className={cn('py-1 text-ui text-foreground', incoming && 'mr-3')}>
          <MarkdownContent content={ev.body} compact preserveLineBreaks />
        </ActivityDetails>
      </CollapsibleContent>
    </Collapsible>
  );
  return incoming ? <div className="flex justify-end">{row}</div> : row;
}

export function CollabRunBar({ events, handleOf, expanded, onToggle, children }: {
  events: BoardEvent[]; handleOf: HandleOf; expanded: boolean; onToggle: () => void; children: ReactNode;
}) {
  const summary = summarizeCollabRun(events, handleOf);
  const chain = describeCollabChain(events, handleOf);
  const approvalsOnly = events.length > 0 && events.every(isAutoApprovalSummary);
  return (
    <div data-testid="collab-run" data-expanded={expanded} className="min-w-0">
      <ActivityButton
        data-testid="collab-run-toggle" aria-expanded={expanded} onClick={onToggle} title={chain || undefined}
        icon={approvalsOnly ? <ShieldCheck className="text-muted-foreground" /> : <Users className="text-muted-foreground" />}
        label={approvalsOnly ? summary : <><span className="font-medium text-foreground/80">团队进度</span><span className="mx-1.5 text-muted-foreground/60">·</span>{summary}</>}
        expandable open={expanded}
      />
      {expanded && <ActivityDetails className="space-y-3 py-1">{children}</ActivityDetails>}
    </div>
  );
}

export function TurnTrigger({ ev, handleOf, onJump }: { ev: BoardEvent; handleOf: HandleOf; onJump: (seq: number) => void }) {
  const desc = ev.kind === 'review_request' || ev.kind === 'review_verdict'
    ? summarizeReviewEvent(ev, handleOf)
    : `${ev.from.kind === 'kernel' ? '系统' : senderHandle(ev, handleOf)}${ev.kind === 'handoff' ? ' 派活' : ''}${handoffTitle(ev.body) ? `：${handoffTitle(ev.body)}` : ''}`;
  return (
    <button
      type="button" data-testid="turn-trigger" onClick={() => onJump(ev.seq)} title="跳到触发这一轮的消息"
      className="flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
      <span className="shrink-0">回应</span>
      <span className="min-w-0 truncate">{desc}</span>
      <span className="shrink-0 font-mono tabular-nums text-muted-foreground/70">#{ev.seq}</span>
    </button>
  );
}
