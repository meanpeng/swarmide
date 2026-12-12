import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssignmentId, Seat, SeatId, TaskId } from '@swarmide/shared';
import { emptyCharter, Store } from '../src/db/store';
import { canTransitionAssignment } from '../src/util/assignment-transitions';

test('assignment transition table: allowed, forbidden and same-state writes', () => {
  assert.equal(canTransitionAssignment('working', 'verifying'), true);
  assert.equal(canTransitionAssignment('verifying', 'in_review'), true);
  assert.equal(canTransitionAssignment('verifying', 'working'), true);
  assert.equal(canTransitionAssignment('in_review', 'in_review'), true, 'a partial verdict keeps the state');
  assert.equal(canTransitionAssignment('accepted', 'changes_requested'), true, 'integration merge conflict');
  assert.equal(canTransitionAssignment('accepted', 'cancelled'), true, 'checkpoint restore');
  assert.equal(canTransitionAssignment('accepted', 'working'), false);
  assert.equal(canTransitionAssignment('accepted', 'in_review'), false);
  assert.equal(canTransitionAssignment('cancelled', 'working'), false);
  assert.equal(canTransitionAssignment('working', 'arbitrating'), false, 'arbitration starts from a review round or a dispute');
  assert.equal(canTransitionAssignment('in_review', 'arbitrating'), true, 'last round with blockers, or a dispute');
  assert.equal(canTransitionAssignment('changes_requested', 'arbitrating'), true, 'dispute');
  assert.equal(canTransitionAssignment('changes_requested', 'accepted'), false, 'acceptance needs a review or an arbitration');
  for (const to of ['accepted', 'changes_requested', 'needs_user', 'cancelled'] as const)
    assert.equal(canTransitionAssignment('arbitrating', to), true, to);
  assert.equal(canTransitionAssignment('arbitrating', 'in_review'), false);
  for (const to of ['accepted', 'changes_requested', 'cancelled'] as const)
    assert.equal(canTransitionAssignment('needs_user', to), true, to);
  assert.equal(canTransitionAssignment('needs_user', 'arbitrating'), false);
});

test('WorkflowRepo.updateAssignment rejects an illegal transition and leaves the row untouched', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const taskId = 'tsk_t' as TaskId,
    seatId = 'seat_s' as SeatId,
    id = 'asg_a' as AssignmentId;
  const seat: Seat = {
    id: seatId,
    taskId,
    handle: '作者',
    role: 'lead',
    roleCategory: 'lead',
    charter: emptyCharter(),
    model: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
    access: 'write',
    lifecycle: 'active',
    runtime: 'idle',
    checks: [],
    currentSessionId: null,
    worktree: null,
    lastReadSeq: null,
    statusReason: null,
    createdAt: 1,
    dismissedAt: null,
  };
  store.tx(() => {
    store.tasks.insertTask({
      id: taskId,
      title: 't',
      projectId: null,
      projectDir: null,
      status: 'active',
      leadSeatId: seatId,
      createdAt: 1,
      updatedAt: 1,
    });
    store.tasks.insertSeat(seat);
  });
  store.workflow.insertAssignment({
    id,
    taskId,
    seatId,
    title: 't',
    brief: 'b',
    state: 'working',
    reviewRound: 0,
    checkerSeatIds: [],
    deliverySha: null,
    createdAt: 1,
    updatedAt: 1,
  });
  store.workflow.updateAssignment(taskId, id, { state: 'accepted' }, 2);
  assert.throws(() => store.workflow.updateAssignment(taskId, id, { state: 'working' }, 3), /不能从 accepted 变为 working/);
  assert.equal(store.workflow.getAssignment(taskId, id)?.state, 'accepted');
  assert.equal(store.workflow.getAssignment(taskId, id)?.updatedAt, 2);
  store.workflow.updateAssignment(taskId, id, { reviewRound: 1 }, 4);
  assert.equal(store.workflow.getAssignment(taskId, id)?.reviewRound, 1, 'patches without a state change are not guarded');
});
