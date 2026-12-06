import { CornerDownRight } from 'lucide-react';
import type { BoardEvent } from '@swarmide/shared';
import { handoffTitle, senderHandle, summarizeReviewEvent, type HandleOf } from './mainline';

function describeTrigger(ev: BoardEvent, handleOf: HandleOf): string {
  if (ev.kind === 'review_request' || ev.kind === 'review_verdict') return summarizeReviewEvent(ev, handleOf);
  const who = ev.from.kind === 'kernel' ? '系统' : senderHandle(ev, handleOf);
  const title = handoffTitle(ev.body);
  return `${who}${ev.kind === 'handoff' ? ' 派活' : ''}${title ? `：${title}` : ''}`;
}

/** 回合开头的一行：这一轮是被哪条消息唤醒的，点击跳到那条消息。 */
export function TurnTrigger({ ev, handleOf, onJump }: { ev: BoardEvent; handleOf: HandleOf; onJump: (seq: number) => void }) {
  return (
    <button
      type="button"
      data-testid="turn-trigger"
      onClick={() => onJump(ev.seq)}
      title="跳到触发这一轮的消息"
      className="flex min-h-6 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <CornerDownRight aria-hidden="true" className="size-3 shrink-0" />
      <span className="shrink-0">回应</span>
      <span className="min-w-0 truncate">{describeTrigger(ev, handleOf)}</span>
      <span className="shrink-0 font-mono tabular-nums text-muted-foreground/70">#{ev.seq}</span>
    </button>
  );
}
