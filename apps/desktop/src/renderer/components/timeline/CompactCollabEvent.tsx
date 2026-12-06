import { useState } from 'react';
import { GitPullRequestArrow, MessageSquare, SearchCheck, Send } from 'lucide-react';
import type { BoardEvent } from '@swarmide/shared';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { cn } from '@/lib/utils';
import { ActivityButton, ActivityDetails, type ActivityTone } from './ActivityRow';
import { MarkdownContent } from '../MarkdownContent';
import {
  handoffTargets, handoffTitle, readReviewRequest, readReviewVerdict, recipientHandles, senderHandle, summarizeReviewEvent, type HandleOf,
} from './mainline';

export function isCompactCollabKind(ev: BoardEvent): boolean {
  return ev.kind === 'review_request' || ev.kind === 'review_verdict' || ev.kind === 'handoff';
}

export function CompactCollabEvent({
  ev, handleOf, isHighlighted, incoming = false,
}: {
  ev: BoardEvent;
  handleOf: HandleOf;
  isHighlighted: boolean;
  incoming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  let icon = <SearchCheck className="text-muted-foreground" />;
  let label: string;
  let tone: ActivityTone = 'default';
  const chips: string[] = [];

  if (ev.kind === 'agent_message') {
    icon = <MessageSquare className="text-muted-foreground" />;
    const targets = recipientHandles(ev, handleOf);
    const title = handoffTitle(ev.body);
    label = `${senderHandle(ev, handleOf)} → ${targets.length > 0 ? targets.map((t) => `@${t}`).join('、') : '成员'}${title ? `：${title}` : ''}`;
  } else if (ev.kind === 'handoff') {
    icon = <Send className="text-muted-foreground" />;
    const targets = handoffTargets(ev, handleOf);
    const title = handoffTitle(ev.body);
    label = `派活 → ${targets.length > 0 ? targets.map((t) => `@${t}`).join('、') : '成员'}${title ? `：${title}` : ''}`;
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
      open={open}
      onOpenChange={setOpen}
      id={`board-seq-${ev.seq}`}
      data-testid={`compact-${ev.kind}`}
      data-incoming={incoming || undefined}
      className={cn(
        'min-w-0',
        incoming && 'w-fit max-w-[76%] rounded-xl border border-border bg-card p-0.5 shadow-xs',
        isHighlighted && 'seq-highlight rounded-xl',
      )}
    >
      <CollapsibleTrigger asChild>
        <ActivityButton
          icon={icon}
          label={label}
          tone={tone}
          expandable
          open={open}
          meta={chips.map((c) => (
            <span key={c} className="font-mono text-2xs tabular-nums text-muted-foreground">{c}</span>
          ))}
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
