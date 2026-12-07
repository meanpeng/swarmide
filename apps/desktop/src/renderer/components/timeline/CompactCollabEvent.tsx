import { useState, type ReactNode } from 'react';
import { CornerDownRight, GitPullRequestArrow, MessageSquare, SearchCheck, Send, ShieldCheck, Users } from 'lucide-react';
import type { BoardEvent } from '@swarmide/shared';
import type { AssignmentView } from '@swarmide/shared/v5';
import { SeatAvatar } from '../../lib/avatars';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { cn } from '@/lib/utils';
import { ActivityButton, ActivityDetails, type ActivityTone } from './ActivityRow';
import { MarkdownContent } from '../MarkdownContent';
import { truncateText } from '../shared';
import {
  assignmentRunStatus, describeCollabChain, handoffTitle, isAutoApprovalSummary, readReviewRequest, readReviewVerdict,
  recipientHandles, senderHandle, summarizeCollabRun, summarizeReviewEvent, type HandleOf,
} from './mainline';

export const isCompactCollabKind = (ev: BoardEvent): boolean =>
  ev.kind === 'review_request' || ev.kind === 'review_verdict' || ev.kind === 'handoff';

const messageExcerpt = (body: string) => truncateText(body.trim().split(/\r?\n/, 1)[0] ?? '', 60);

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
    const targets = recipientHandles(ev, handleOf);
    const title = isHandoff ? handoffTitle(ev) : messageExcerpt(ev.body);
    const handoffLabel = (ev.payload as { type?: string } | null)?.type === 'handoff' ? '交接' : '派活';
    label = `${isHandoff ? handoffLabel : senderHandle(ev, handleOf)} → ${targets.length ? targets.map((t) => `@${t}`).join('、') : '成员'}${title ? `：${title}` : ''}`;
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

function AssignmentPair({ view, handleOf }: { view: AssignmentView; handleOf: HandleOf }) {
  const author = handleOf(view.authorSeatId);
  const checkers = view.checkerSeatIds.map(handleOf).filter((h): h is string => Boolean(h));
  return (
    <>
      {author && <SeatAvatar handle={author} size={16} />}
      {checkers.length > 0 && <span className="text-faint-foreground">→</span>}
      {checkers.slice(0, 2).map((h) => <SeatAvatar key={h} handle={h} size={16} />)}
    </>
  );
}

/** One assignment's activity between turns: title, then where the run left the assignment (V1 R-UI-2). */
function AssignmentRunLabel({ view, events }: { view: AssignmentView; events: BoardEvent[] }) {
  const status = assignmentRunStatus(view, new Set(events.map((e) => e.seq)));
  return <span className="min-w-0 truncate"><span className="text-foreground-secondary">{view.title}</span><span className="ml-1.5">{status}</span></span>;
}

export function CollabRunBar({ events, handleOf, expanded, onToggle, assignment, children }: {
  events: BoardEvent[]; handleOf: HandleOf; expanded: boolean; onToggle: () => void;
  /** The assignment this run belongs to; the row then reads from its projection instead of the events. */
  assignment?: AssignmentView;
  children?: ReactNode;
}) {
  const chain = describeCollabChain(events, handleOf);
  const approvalsOnly = events.length > 0 && events.every(isAutoApprovalSummary);
  const label = assignment
    ? <AssignmentRunLabel view={assignment} events={events} />
    : approvalsOnly ? summarizeCollabRun(events, handleOf)
      : <><span className="font-medium text-foreground-secondary">团队进度</span><span className="mx-1.5 text-faint-foreground">·</span>{summarizeCollabRun(events, handleOf)}</>;
  return (
    <div data-testid="collab-run" data-assignment-id={assignment?.id} data-expanded={expanded} className="min-w-0">
      <ActivityButton
        data-testid="collab-run-toggle" aria-expanded={expanded} onClick={onToggle}
        title={[assignment && [assignment.authorSeatId, ...assignment.checkerSeatIds].map(handleOf).filter(Boolean).join(' → '), chain].filter(Boolean).join('\n') || undefined}
        icon={assignment ? <AssignmentPair view={assignment} handleOf={handleOf} />
          : approvalsOnly ? <ShieldCheck className="text-muted-foreground" /> : <Users className="text-muted-foreground" />}
        wideIcon={Boolean(assignment)}
        label={label}
        meta={assignment ? <span className="text-2xs tabular-nums text-muted-foreground">{events.length} 条</span> : undefined}
        expandable open={expanded}
      />
      {expanded && children && <ActivityDetails className={cn('py-1', assignment ? 'space-y-0.5' : 'space-y-3')}>{children}</ActivityDetails>}
    </div>
  );
}

/** What started this turn, as a small reply marker on the message header (V1): ↩ #seq, details on hover. */
export function TurnTrigger({ ev, handleOf, onJump }: { ev: BoardEvent; handleOf: HandleOf; onJump: (seq: number) => void }) {
  const title = ev.kind === 'handoff' ? handoffTitle(ev) : messageExcerpt(ev.body);
  const desc = ev.kind === 'review_request' || ev.kind === 'review_verdict'
    ? summarizeReviewEvent(ev, handleOf)
    : `${senderHandle(ev, handleOf)}${title ? `：${title}` : ''}`;
  return (
    <button
      type="button" data-testid="turn-trigger" onClick={() => onJump(ev.seq)} title={`回应 ${desc}`} aria-label={`回应 ${desc}，跳到 #${ev.seq}`}
      className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
      <span className="font-mono tabular-nums">#{ev.seq}</span>
    </button>
  );
}
