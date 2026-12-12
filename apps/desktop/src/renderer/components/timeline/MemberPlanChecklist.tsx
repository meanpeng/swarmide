import { useState } from 'react';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { MemberChecklistModel } from '../../lib/planModel';
import { StatusNode, useTogglePairFocus } from './PlanDrawer';

/** 成员视角的简洁步骤清单：无成员栏，收起态一行显示进度与当前步骤。 */
export function MemberPlanChecklist({ model, handle }: { model: MemberChecklistModel | null; handle: string }) {
  const [expanded, setExpanded] = useState(false);
  const focus = useTogglePairFocus(expanded);
  const setOpen = (next: boolean) => {
    focus.pending.current = true;
    setExpanded(next);
  };
  if (!model) return null;
  const allDone = model.doneCount === model.totalCount;
  const toggleClass =
    'flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60';
  return (
    <div data-testid="member-plan-checklist" data-expanded={expanded || undefined} className="shrink-0 border-t border-border px-6">
      <div className="mx-auto w-full max-w-[780px] text-xs">
        {expanded ? (
          <div data-testid="member-plan-panel" className="py-1.5">
            <div className="flex h-7 items-center gap-2">
              <span className="min-w-0 truncate font-medium text-foreground">@{handle} 的执行计划</span>
              <span className="shrink-0 tabular-nums text-muted-foreground">
                · {model.doneCount}/{model.totalCount}
              </span>
              <button
                ref={focus.target}
                type="button"
                aria-expanded
                aria-label="收起执行计划"
                onClick={() => setOpen(false)}
                className={cn(toggleClass, 'ml-auto')}
              >
                <ChevronDown className="size-3.5" />
              </button>
            </div>
            <ol className="max-h-[260px] space-y-0.5 overflow-y-auto py-1">
              {model.items.map((step, i) => (
                <li
                  key={step.key}
                  data-testid={`member-plan-step-${i}`}
                  data-status={step.status}
                  className="flex min-w-0 items-start gap-2 py-0.5"
                >
                  <StatusNode status={step.status} />
                  <span
                    title={step.title}
                    className={cn(
                      'min-w-0 truncate leading-4',
                      step.status === 'in_progress'
                        ? 'font-semibold text-foreground'
                        : step.status === 'completed'
                          ? 'text-muted-foreground'
                          : 'text-muted-foreground',
                    )}
                  >
                    {step.title}
                  </span>
                  {step.status === 'in_progress' && (
                    <span className="shrink-0 rounded-sm bg-info-subtle px-1 text-2xs leading-4 text-info">进行中</span>
                  )}
                </li>
              ))}
            </ol>
          </div>
        ) : (
          <button
            type="button"
            data-testid="member-plan-toggle"
            aria-expanded={false}
            aria-label={`展开 @${handle} 的执行计划`}
            ref={focus.target}
            onClick={() => setOpen(true)}
            className="group flex h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <span
              data-testid="member-plan-progress"
              className={cn(
                'flex shrink-0 items-center gap-1 tabular-nums',
                allDone ? 'text-success-subtle-foreground' : 'text-muted-foreground',
              )}
            >
              {allDone ? (
                <Check className="size-3" aria-hidden="true" />
              ) : (
                <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-info" />
              )}
              {model.doneCount}/{model.totalCount}
            </span>
            <span
              data-testid="member-plan-title"
              className="min-w-0 flex-1 truncate font-medium text-foreground"
              title={model.currentStep.title}
            >
              {model.currentStep.title}
            </span>
            <span
              aria-hidden="true"
              className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors group-hover:bg-accent group-hover:text-foreground"
            >
              <ChevronUp className="size-3.5" />
            </span>
          </button>
        )}
      </div>
    </div>
  );
}
