import { memo } from 'react';
import type { BoardEvent } from '@swarmide/shared';
import { presentationKeyOf } from '@swarmide/shared/v5';
import { isSilentTimelineEvent } from './mainline';
import {
  TIMELINE_RENDERERS,
  type TimelineEventRenderArgs,
  type TimelineRowContext,
} from './eventRenderers';

export type { TimelineRowContext };

export interface TimelineEventRowProps {
  ev: BoardEvent;
  isHighlighted: boolean;
  ctx: TimelineRowContext;
  trigger?: BoardEvent;
  inFold?: boolean;
}

export const TimelineEventRow = memo(function TimelineEventRow({
  ev, isHighlighted, ctx, trigger, inFold = false,
}: TimelineEventRowProps) {
  const args: TimelineEventRenderArgs = { ev, isHighlighted, ctx, trigger, inFold };

  if (isSilentTimelineEvent(ev, {
    decidedProposalSeqs: ctx.decidedProposalWithDecisionSeq,
    escalationGateSeqs: ctx.escalationGateSeqs,
    rosterGateSeqs: ctx.rosterGateSeqs,
    askUserGateSeqs: ctx.askUserGateSeqs,
  })) return null;

  const key = presentationKeyOf(ev.kind, ev.payload);
  return key ? TIMELINE_RENDERERS[key](args) : null;
});
