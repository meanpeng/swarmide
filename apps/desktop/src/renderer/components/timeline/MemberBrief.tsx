import { BookOpen, ChevronRight } from 'lucide-react';
import type { AssignmentView } from '@swarmide/shared';
import { SeatAvatar } from '../../lib/avatars';
import { ASSIGNMENT_STATE_LABEL } from './mainline';

/**
 * Member view (V1 R-UI-5): the seat's open assignment pinned under the header — who briefed it, its title and
 * where it stands. 「查看」 jumps to the brief itself (the `assign` handoff on the board).
 */
export function MemberBrief({ assignment, leadHandle, onOpen }: { assignment: AssignmentView; leadHandle: string; onOpen?: () => void }) {
  const round = assignment.reviewRound > 0 ? `第 ${assignment.reviewRound} 轮 · ` : '';
  return (
    <div data-testid="member-brief" className="flex shrink-0 justify-center border-b border-border px-6">
      <div className="flex w-full max-w-[780px] items-center gap-2 py-2 text-xs">
        <BookOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="shrink-0 text-muted-foreground">任务书</span>
        <SeatAvatar handle={leadHandle} size={16} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground" title={assignment.title}>
          {assignment.title}
        </span>
        <span className="shrink-0 text-muted-foreground">
          {round}
          {ASSIGNMENT_STATE_LABEL[assignment.state]}
        </span>
        {onOpen && (
          <button
            type="button"
            onClick={onOpen}
            className="inline-flex shrink-0 cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            查看
            <ChevronRight className="size-3.5" aria-hidden />
          </button>
        )}
      </div>
    </div>
  );
}
