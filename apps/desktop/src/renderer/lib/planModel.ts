import { currentStepIndex, shortStepTitle } from '@swarmide/shared';
import type { PlanMemberState, PlanStatus, PlanStepView, Seat, SeatId, SeatPlanView, SeatRuntime } from '@swarmide/shared';

/** Pure view models for the plan drawer (lead timeline bar / member checklist). No React, no store. */

const LIVE_RUNTIMES: ReadonlySet<SeatRuntime> = new Set<SeatRuntime>(['running', 'queued', 'awaiting_approval']);

const isLive = (seat: Seat): boolean => seat.lifecycle !== 'dismissed' && LIVE_RUNTIMES.has(seat.runtime);

export interface LeadBarMember {
  seatId: SeatId | null;
  /** Latest seat handle when the seat resolves (rename-safe), otherwise the label stored with the plan. */
  label: string;
  state: PlanMemberState;
  runtime: SeatRuntime | null;
  ephemeral: boolean;
  dismissed: boolean;
  /** Short live action text; only set while the member is shown as running. */
  activity?: string;
}

export interface LeadBarStage {
  key: string;
  index: number;
  total: number;
  title: string;
  shortTitle: string;
  status: PlanStatus;
  members: LeadBarMember[];
}

export interface LeadBarModel {
  hasPlan: boolean;
  doneCount: number;
  totalCount: number;
  currentIndex: number;
  /** The current stage (collapsed bar); null without a plan. */
  collapsed: LeadBarStage | null;
  stages: LeadBarStage[];
  /** Live members that the collapsed stage does not list, so the collapsed bar never hides working members. */
  offPlanActive: Seat[];
}

export interface LeadBarParams {
  plan: SeatPlanView | null;
  seats: readonly Seat[];
  /** Non-dismissed members that are running / queued / awaiting approval. */
  activeMemberSeats: readonly Seat[];
  activityBySeatId?: Readonly<Record<string, string>>;
}

export function buildLeadBarModel(params: LeadBarParams): LeadBarModel {
  const { plan, seats, activeMemberSeats, activityBySeatId } = params;
  const live = activeMemberSeats.filter((s) => s.lifecycle !== 'dismissed');
  if (!plan || plan.steps.length === 0) {
    return { hasPlan: false, doneCount: 0, totalCount: 0, currentIndex: -1, collapsed: null, stages: [], offPlanActive: [...live] };
  }
  const seatById = new Map(seats.map((s) => [s.id, s]));
  const currentIndex = currentStepIndex(plan.steps);
  const total = plan.steps.length;

  const stages = plan.steps.map((step, index): LeadBarStage => ({
    key: step.key,
    index,
    total,
    title: step.title,
    shortTitle: shortStepTitle(step.title),
    status: step.status,
    members: (step.members ?? []).map((m) => resolveMember(m, step, index === currentIndex, seatById, activityBySeatId)),
  }));
  const collapsed = stages[currentIndex] ?? null;
  const listed = new Set(collapsed?.members.map((m) => m.seatId).filter((id): id is SeatId => id !== null));
  return {
    hasPlan: true,
    doneCount: plan.steps.filter((s) => s.status === 'completed').length,
    totalCount: total,
    currentIndex,
    collapsed,
    stages,
    offPlanActive: live.filter((s) => !listed.has(s.id)),
  };
}

function resolveMember(
  member: NonNullable<PlanStepView['members']>[number],
  step: PlanStepView,
  isCurrent: boolean,
  seatById: ReadonlyMap<SeatId, Seat>,
  activityBySeatId: LeadBarParams['activityBySeatId'],
): LeadBarMember {
  const seat = member.seatId ? seatById.get(member.seatId) : undefined;
  if (!seat) {
    return { seatId: member.seatId, label: member.label, state: member.state, runtime: null, ephemeral: false, dismissed: false };
  }
  const dismissed = seat.lifecycle === 'dismissed';
  let state = member.state;
  if (dismissed) {
    if (state === 'running') state = step.status === 'completed' ? 'done' : 'pending';
  } else if (isLive(seat) && (isCurrent || step.status === 'in_progress')) {
    state = 'running';
  }
  const activity = state === 'running' ? activityBySeatId?.[seat.id] : undefined;
  return {
    seatId: seat.id,
    label: seat.handle,
    state,
    runtime: seat.runtime,
    ephemeral: Boolean(seat.ephemeral),
    dismissed,
    ...(activity ? { activity } : {}),
  };
}

export interface MemberChecklistModel {
  doneCount: number;
  totalCount: number;
  currentIndex: number;
  currentStep: PlanStepView;
  shortTitle: string;
  items: PlanStepView[];
}

/** Member-view checklist; null (hide the drawer) when there is no plan or it belongs to an older turn. */
export function buildMemberChecklist(plan: SeatPlanView | null): MemberChecklistModel | null {
  if (!plan || plan.stale || plan.steps.length === 0) return null;
  const currentIndex = currentStepIndex(plan.steps);
  const currentStep = plan.steps[currentIndex]!;
  return {
    doneCount: plan.steps.filter((s) => s.status === 'completed').length,
    totalCount: plan.steps.length,
    currentIndex,
    currentStep,
    shortTitle: shortStepTitle(currentStep.title),
    items: plan.steps,
  };
}
