import { useState, type ReactNode } from 'react';
import { CornerDownRight, GitPullRequestArrow, MessageSquare, SearchCheck, Send, ShieldCheck, Users } from 'lucide-react';
import type { AssignmentView, BoardEvent } from '@swarmide/shared';
import { SeatAvatar } from '../../lib/avatars';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { cn } from '@/lib/utils';
import { ActivityButton, ActivityDetails, type ActivityTone } from './ActivityRow';
import { MarkdownContent } from '../MarkdownContent';
import { truncateText } from '../shared';
import { PreflightCheckList, parsePreflightList } from './CommandRequestRow';
import {
  assignmentRunStatus,
  describeCollabChain,
  handoffLabelOf,
  handoffTitle,
  isAutoApprovalSummary,
  readReviewRequest,
  readReviewVerdict,
  recipientHandles,
  senderHandle,
  summarizeCollabRun,
  summarizeReviewEvent,
  type HandleOf,
} from './mainline';

const messageExcerpt = (body: string) => truncateText(body.trim().split(/\r?\n/, 1)[0] ?? '', 60);

export function CompactCollabEvent({
  ev,
  handleOf,
  isHighlighted,
  incoming = false,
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
  let checks: ReturnType<typeof parsePreflightList> = [];

  if (ev.kind === 'agent_message' || ev.kind === 'handoff') {
    const isHandoff = ev.kind === 'handoff';
    icon = isHandoff ? <Send className="text-muted-foreground" /> : <MessageSquare className="text-muted-foreground" />;
    const targets = recipientHandles(ev, handleOf);
    const title = isHandoff ? handoffTitle(ev) : messageExcerpt(ev.body);
    const handoffLabel = handoffLabelOf(ev);
    label = `${isHandoff ? handoffLabel : senderHandle(ev, handleOf)} → ${targets.length ? targets.map((t) => `@${t}`).join('、') : '成员'}${title ? `：${title}` : ''}`;
  } else if (ev.kind === 'review_request') {
    icon = <GitPullRequestArrow className="text-muted-foreground" />;
    label = summarizeReviewEvent(ev, handleOf);
    const r = readReviewRequest(ev);
    if (r.sha) chips.push(r.sha.slice(0, 7));
    checks = parsePreflightList((ev.payload as { preflight?: unknown } | null)?.preflight);
    if (checks.length) chips.push(`检查 ${checks.filter((c) => c.status === 'passed').length}/${checks.length} 通过`);
  } else {
    label = summarizeReviewEvent(ev, handleOf);
    const v = readReviewVerdict(ev);
    if (v.verdict === 'approve') tone = 'success';
    else if (v.verdict === 'changes_requested') tone = 'warning';
    if (ev.kind === 'review_verdict') {
      label = '生效结论 · ' + label;
      const demoted = ev.payload?.autoDemotedCount;
      if (demoted) chips.push(`${demoted} 条阻断因缺项转为建议`);
      if (v.suggestionCount > 0 && v.suggestionCount !== demoted) chips.push(`${v.suggestionCount} 条建议`);
    }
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
            <span key={c} className="font-mono text-2xs tabular-nums text-muted-foreground">
              {c}
            </span>
          ))}
        />
      </CollapsibleTrigger>
      <CollapsibleContent asChild>
        <ActivityDetails className={cn('py-1 text-ui text-foreground', incoming && 'mr-3')}>
          <MarkdownContent content={ev.body} compact preserveLineBreaks />
          {checks.length > 0 && (
            <div data-testid="review-request-checks" className="mt-2 space-y-1">
              <div className="text-2xs font-medium text-muted-foreground">提审检查</div>
              <PreflightCheckList items={checks} />
            </div>
          )}
        </ActivityDetails>
      </CollapsibleContent>
    </Collapsible>
  );
  return incoming ? <div className="flex justify-end">{row}</div> : row;
}

function resolveAssignmentDirection(
  view: AssignmentView,
  events: readonly BoardEvent[],
  handleOf: HandleOf,
): { from: string[]; to: string[] } {
  const author = handleOf(view.authorSeatId);
  const checkers = view.checkerSeatIds.map(handleOf).filter((h): h is string => Boolean(h));
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]!;
    if (ev.kind === 'review_verdict') {
      const reviewer = senderHandle(ev, handleOf);
      return { from: reviewer ? [reviewer] : checkers, to: author ? [author] : [] };
    }
    if (ev.kind === 'review_request') {
      const targets = recipientHandles(ev, handleOf);
      return { from: author ? [author] : [], to: targets.length ? targets : checkers };
    }
    if (ev.kind === 'handoff') {
      const type = (ev.payload as { type?: unknown } | null)?.type;
      if (type === 'review_round_feedback') {
        return { from: checkers, to: author ? [author] : [] };
      }
      if (type === 'delivery_preflight_failed') {
        return { from: author ? [author] : [], to: [] };
      }
      if (ev.from.kind === 'seat') {
        const sender = senderHandle(ev, handleOf);
        const targets = recipientHandles(ev, handleOf);
        if (sender && targets.length) return { from: [sender], to: targets };
      }
    }
  }
  return { from: author ? [author] : [], to: checkers };
}

function AssignmentPair({ from, to }: { from: string[]; to: string[] }) {
  return (
    <>
      {from.slice(0, 2).map((h) => (
        <SeatAvatar key={`from-${h}`} handle={h} size={16} />
      ))}
      {from.length > 0 && to.length > 0 && <span className="text-faint-foreground">→</span>}
      {to.slice(0, 2).map((h) => (
        <SeatAvatar key={`to-${h}`} handle={h} size={16} />
      ))}
    </>
  );
}

/** One assignment's activity between turns: title, then where the run left the assignment (V1 R-UI-2). */
function AssignmentRunLabel({ view, events }: { view: AssignmentView; events: BoardEvent[] }) {
  const reported = events.some(
    (e) => e.kind === 'agent_message' && e.payload?.type === 'report_done' && e.payload.assignmentId === view.id,
  );
  const checked = events.some(
    (e) =>
      e.kind === 'system' &&
      e.payload?.type === 'integration_check_result' &&
      e.payload.assignmentId === view.id &&
      e.payload.results.length > 0 &&
      e.payload.results.every((r) => r.status === 'passed'),
  );
  const status = checked
    ? '集成检查通过'
    : reported && view.state === 'accepted' && view.checkerSeatIds.length === 0
      ? '已汇报 · 已验收'
      : assignmentRunStatus(view, new Set(events.map((e) => e.seq)));
  return (
    <span className="flex min-w-0">
      <span className="truncate text-foreground-secondary">{view.title}</span>
      <span className="ml-1.5 shrink-0">{status}</span>
    </span>
  );
}

export function CollabRunBar({
  events,
  handleOf,
  expanded,
  onToggle,
  assignment,
  headerAction,
  children,
}: {
  events: BoardEvent[];
  handleOf: HandleOf;
  expanded: boolean;
  onToggle: () => void;
  /** A separate control beside the toggle (never nested in it), e.g. a jump to a command result. */
  headerAction?: ReactNode;
  /** The assignment this run belongs to; the row then reads from its projection instead of the events. */
  assignment?: AssignmentView;
  children?: ReactNode;
}) {
  const chain = describeCollabChain(events, handleOf);
  const approvalsOnly = events.length > 0 && events.every(isAutoApprovalSummary);
  const pair = assignment ? resolveAssignmentDirection(assignment, events, handleOf) : null;
  const pairTitle = pair
    ? [...pair.from, ...pair.to].length > 0
      ? pair.to.length > 0
        ? `${pair.from.join('、')} → ${pair.to.join('、')}`
        : pair.from.join('、')
      : undefined
    : undefined;
  const label = assignment ? (
    <AssignmentRunLabel view={assignment} events={events} />
  ) : approvalsOnly ? (
    summarizeCollabRun(events, handleOf)
  ) : (
    <>
      <span className="font-medium text-foreground-secondary">团队进度</span>
      <span className="mx-1.5 text-faint-foreground">·</span>
      {summarizeCollabRun(events, handleOf)}
    </>
  );
  return (
    <div data-testid="collab-run" data-assignment-id={assignment?.id} data-expanded={expanded} className="min-w-0">
      <div className="flex min-w-0 items-center gap-1">
        <ActivityButton
          className="min-w-0 flex-1"
          data-testid="collab-run-toggle"
          aria-expanded={expanded}
          onClick={onToggle}
          title={[pairTitle, chain].filter(Boolean).join('\n') || undefined}
          icon={
            pair ? (
              <AssignmentPair from={pair.from} to={pair.to} />
            ) : approvalsOnly ? (
              <ShieldCheck className="text-muted-foreground" />
            ) : (
              <Users className="text-muted-foreground" />
            )
          }
          wideIcon={Boolean(assignment)}
          label={label}
          meta={assignment ? <span className="text-2xs tabular-nums text-muted-foreground">{events.length} 条</span> : undefined}
          expandable
          open={expanded}
        />
        {headerAction}
      </div>
      {expanded && children && (
        <ActivityDetails className={cn('py-1', assignment ? 'space-y-0.5' : 'space-y-3')}>{children}</ActivityDetails>
      )}
    </div>
  );
}

/** What started this turn, as a small reply marker on the message header (V1): ↩ #seq, details on hover. */
export function TurnTrigger({ ev, handleOf, onJump }: { ev: BoardEvent; handleOf: HandleOf; onJump: (seq: number) => void }) {
  const title = ev.kind === 'handoff' ? handoffTitle(ev) : messageExcerpt(ev.body);
  const desc =
    ev.kind === 'review_request' || ev.kind === 'review_verdict'
      ? summarizeReviewEvent(ev, handleOf)
      : `${senderHandle(ev, handleOf)}${title ? `：${title}` : ''}`;
  return (
    <button
      type="button"
      data-testid="turn-trigger"
      onClick={() => onJump(ev.seq)}
      title={`回应 #${ev.seq} · ${desc}`}
      aria-label={`回应 ${desc}，跳到 #${ev.seq}`}
      className="inline-flex h-5 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
      <span>查看来源</span>
    </button>
  );
}
