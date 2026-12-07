import assert from 'node:assert/strict';
import test from 'node:test';
import { createScenario } from './helpers/scenario-dsl';

test('a Fake Adapter scenario delivers a real assignment, review request and approval', async (t) => {
  const scenario = createScenario(t);
  const task = await (await scenario.createTask()).hire(
    { handle: '作者', backend: 'codex', modelId: 'm', access: 'read' },
    { handle: '审查', backend: 'antigravity', modelId: 'm', access: 'read' },
  );
  const assignment = await task.assign('作者', '核对交付范围', ['审查']);
  const authorTurn = await task.expectTurn('作者');
  assert.ok(authorTurn.input.text.includes(assignment.assignmentId));

  const delivery = await assignment.submit('范围已核对');
  const request = await task.expectEvent('review_request');
  const checkerTurn = await task.expectTurn('审查');
  assert.ok(checkerTurn.input.text.includes(assignment.assignmentId));
  assert.deepEqual(request.to, [task.seat('审查').id]);
  assert.equal(delivery.reviewRound, 1);

  const verdict = await delivery.verdict('审查', 'approve');
  const event = await task.expectEvent('review_verdict');
  assert.equal(verdict.state, 'accepted');
  assert.equal(event.from.kind === 'seat' && event.from.seatId, task.seat('审查').id);
  assert.equal(scenario.env.store.workflow.getAssignment(task.task.id, assignment.assignmentId)?.state, 'accepted');
});
