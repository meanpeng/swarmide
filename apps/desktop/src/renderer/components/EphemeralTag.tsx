import { Badge } from '@/components/ui';
import { cn } from '@/lib/utils';

/** 本任务临时成员的轻量标记；常驻花名册成员不显示。 */
export function EphemeralTag({ className }: { className?: string }) {
  return (
    <Badge
      variant="outline"
      data-testid="ephemeral-tag"
      title="本任务临时成员，不进入工作区花名册"
      className={cn('h-4 shrink-0 rounded-sm px-1 py-0 text-2xs font-normal text-muted-foreground', className)}
    >
      临时
    </Badge>
  );
}
