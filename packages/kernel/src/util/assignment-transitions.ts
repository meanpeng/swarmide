import type { AssignmentState } from '@swarmide/shared';

/**
 * The only allowed assignment state changes (docs/ORCHESTRATION_REBUILD.md §3). Every state write goes through
 * `WorkflowRepo.updateAssignment`, which rejects anything not listed here. New assignments start in `working`
 * (`assign`) or `verifying` (a direct `submit_for_review`).
 */
const NEXT: Readonly<Record<AssignmentState, readonly AssignmentState[]>> = {
  // `accepted` straight from working: `report_done` on an assignment without reviewers.
  working: ['verifying', 'accepted', 'cancelled'],
  // `arbitrating`: the author disputes the round's blockers.
  changes_requested: ['verifying', 'arbitrating', 'cancelled'],
  verifying: ['working', 'in_review', 'arbitrating', 'cancelled'],
  // `verifying`: the author replaces the candidate before any reviewer has reported.
  in_review: ['verifying', 'changes_requested', 'accepted', 'arbitrating', 'cancelled'],
  // The lead's arbitration: accept / demote (→ accepted) · reopen (→ changes_requested) · escalate (→ needs_user) · reassign (→ cancelled).
  arbitrating: ['accepted', 'changes_requested', 'needs_user', 'cancelled'],
  // The user's decision.
  needs_user: ['accepted', 'changes_requested', 'cancelled'],
  // Leaves `accepted` only on an integration merge conflict or a checkpoint restore to before acceptance.
  accepted: ['changes_requested', 'cancelled'],
  cancelled: [],
};

/** Re-writing the current state (e.g. a partial review verdict keeps `in_review`) is not a transition and is allowed. */
export function canTransitionAssignment(from: AssignmentState, to: AssignmentState): boolean {
  return from === to || NEXT[from].includes(to);
}
