import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { AssignmentId, SeatId, TaskId } from '@swarmide/shared';
import { BackgroundChecks } from '../src/orchestrator/checks/background-checks';

test('task cancellation waits for released checks and reviewer cancellation stays scoped', { timeout: 4000 }, async () => {
  const registry = new BackgroundChecks();
  const taskId = 'task' as TaskId, seatId = 'seat' as SeatId, assignmentId = 'assignment' as AssignmentId;
  const waitingForAbort = (signal: AbortSignal) => new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
  let markReleased!: () => void;
  let allowFinish!: () => void;
  const released = new Promise<void>((resolve) => { markReleased = resolve; });
  const finish = new Promise<void>((resolve) => { allowFinish = resolve; });
  const review = registry.run({ kind: 'review', taskId, seatId, assignmentId, round: 1, selection: { script: 'test' } }, waitingForAbort);
  const preflight = registry.run({ kind: 'preflight', taskId, seatId }, async (signal, release) => {
    release();
    markReleased();
    await waitingForAbort(signal);
    await finish;
  });
  await released;
  assert.equal(registry.hasPreflight(taskId), false);
  assert.equal(registry.review(assignmentId, seatId, 1)?.script, 'test');
  await registry.cancel(taskId, seatId);
  await review;
  assert.equal(registry.hasReviewWork(taskId), false);

  let stopped = false;
  const stopping = registry.cancel(taskId).then(() => { stopped = true; });
  await setImmediate();
  assert.equal(stopped, false);
  allowFinish();
  await preflight;
  await stopping;
  assert.equal(stopped, true);
});
