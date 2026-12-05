import { useState } from 'react';
import { Brain } from 'lucide-react';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui';
import { MarkdownContent } from '../MarkdownContent';
import { ActivityButton, ActivityDetails } from './ActivityRow';

/**
 * Quiet disclosure for model chain-of-thought.
 */
export function ReasoningBlock({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trimmed = text.trim();
  const charCount = trimmed.length;

  return (
    <Collapsible open={open} onOpenChange={setOpen} data-testid="reasoning-block">
      <CollapsibleTrigger asChild>
        <ActivityButton
          icon={<Brain className="text-muted-foreground" />}
          label={streaming ? '思考中…' : '思考过程'}
          tone={streaming ? 'running' : 'default'}
          expandable
          open={open}
          hoverMeta={
            !streaming && charCount > 0 ? (
              <span className="text-2xs tabular-nums text-muted-foreground">{charCount} 字</span>
            ) : undefined
          }
        />
      </CollapsibleTrigger>
      <CollapsibleContent data-testid="reasoning-block-content" asChild>
        <ActivityDetails className="max-h-[220px] overflow-y-auto py-1 text-xs text-muted-foreground">
          <MarkdownContent content={text} streaming={streaming} compact preserveLineBreaks />
        </ActivityDetails>
      </CollapsibleContent>
    </Collapsible>
  );
}
