import type { ReactNode } from 'react';
import { ShieldCheck, Users } from 'lucide-react';
import type { BoardEvent } from '@swarmide/shared';
import {
  describeCollabChain,
  isAutoApprovalSummary,
  summarizeCollabRun,
  type HandleOf,
} from './mainline';
import { ActivityButton, ActivityDetails } from './ActivityRow';

/** 主线模式下，一段被收起的连续协作事件的「团队进度」条；点击就地展开。 */
export function CollabRunBar({
  events,
  handleOf,
  expanded,
  onToggle,
  children,
}: {
  events: BoardEvent[];
  handleOf: HandleOf;
  expanded: boolean;
  onToggle: () => void;
  /** 展开后的内容（由调用方用「全部动态」的渲染组件生成）。 */
  children: ReactNode;
}) {
  const summary = summarizeCollabRun(events, handleOf);
  const chain = describeCollabChain(events, handleOf);
  // A run of only auto-approval receipts is not team progress: label it as what it is.
  const approvalsOnly = events.length > 0 && events.every(isAutoApprovalSummary);
  return (
    <div data-testid="collab-run" data-expanded={expanded} className="min-w-0">
      <ActivityButton
        data-testid="collab-run-toggle"
        aria-expanded={expanded}
        onClick={onToggle}
        title={chain || undefined}
        icon={
          approvalsOnly ? (
            <ShieldCheck className="text-muted-foreground" />
          ) : (
            <Users className="text-muted-foreground" />
          )
        }
        label={
          approvalsOnly ? (
            summary
          ) : (
            <>
              <span className="font-medium text-foreground/80">团队进度</span>
              <span className="mx-1.5 text-muted-foreground/60">·</span>
              {summary}
            </>
          )
        }
        expandable
        open={expanded}
      />
      {expanded && <ActivityDetails className="space-y-3 py-1">{children}</ActivityDetails>}
    </div>
  );
}
