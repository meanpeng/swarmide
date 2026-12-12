import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssignmentId, DeliveryPreflightResult, QuotaBlockedGatePayload, SeatId } from '@swarmide/shared';
import { eventKey } from '../src/db/payload-keys';
import { isScheduledQuotaWait } from '../src/db/gate-repo';
import { isCheckFailure } from '../src/util/check-failure';
import { newTask, useEnv } from './helpers/flow';

const from = { kind: 'kernel' } as const;
const failed: DeliveryPreflightResult = { command: 'npm test', status: 'failed', exitCode: 1 };
const passed: DeliveryPreflightResult = { command: 'npm test', status: 'passed', exitCode: 0 };

test('eventKey binds the kind and payload tag of a declared presentation key', () => {
  assert.deepEqual(eventKey('system:context_compact_requested'), ['system', 'context_compact_requested']);
  assert.deepEqual(eventKey('agent_message:report_done'), ['agent_message', 'report_done']);
  assert.deepEqual(eventKey('handoff:delivery_preflight_failed'), ['handoff', 'delivery_preflight_failed']);
});

test('isCheckFailure counts failed runs with a failing check, never stale runs or malformed payloads', () => {
  assert.equal(isCheckFailure({ reason: 'failed', preflight: [passed, failed] }), true);
  assert.equal(isCheckFailure({ reason: 'failed', preflight: [passed] }), false);
  assert.equal(isCheckFailure({ reason: 'failed', preflight: [{ ...failed, status: 'timed_out' }] }), false);
  assert.equal(isCheckFailure({ reason: 'stale', preflight: [failed] }), false);
  assert.equal(isCheckFailure({ reason: 'failed', preflight: { status: 'failed' } }), false);
  assert.equal(isCheckFailure({ reason: 'failed', preflight: [null, 'failed'] }), false);
  assert.equal(isCheckFailure({}), false);
});

test('isScheduledQuotaWait needs an open or waiting gate with a reset time and no retry yet', () => {
  assert.equal(isScheduledQuotaWait('pending', { resetsAt: 10 }), true);
  assert.equal(isScheduledQuotaWait('resolved', { decision: 'wait', resetsAt: 10 }), true);
  assert.equal(isScheduledQuotaWait('pending', { resetsAt: 0 }), true);
  assert.equal(isScheduledQuotaWait('pending', { resetsAt: null }), false);
  assert.equal(isScheduledQuotaWait('pending', {}), false);
  assert.equal(isScheduledQuotaWait('pending', { resetsAt: 10, retryAttemptedAt: 20 }), false);
  assert.equal(isScheduledQuotaWait('resolved', { decision: 'switched', resetsAt: 10 }), false);
  assert.equal(isScheduledQuotaWait('resolved', { decision: 'superseded', resetsAt: 10 }), false);
});

test('checkFailuresSinceReview counts only real check failures of the assignment after its latest review request', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const asg = 'asg-1' as AssignmentId;
  let at = 0;
  const returned = (assignmentId: AssignmentId, reason: 'failed' | 'stale', preflight: DeliveryPreflightResult[]) => {
    const payload = {
      type: 'delivery_preflight_failed' as const,
      assignmentId,
      deliverySha: 'sha',
      authorSeatId: leadId as SeatId,
      reason,
      preflight,
    };
    store.board.appendEvent({ taskId, from, kind: 'handoff', body: '退回', payload, createdAt: ++at });
  };
  const reviewRequest = () =>
    store.board.appendEvent({
      taskId,
      from,
      kind: 'review_request',
      body: '提审',
      createdAt: ++at,
      payload: {
        type: 'review_request',
        assignmentId: asg,
        title: 't',
        round: 1,
        deliverySha: 'sha',
        previousDeliverySha: null,
        diffStat: '',
      },
    });

  returned(asg, 'failed', [failed]);
  assert.equal(store.board.checkFailuresSinceReview(taskId, asg), 1);
  reviewRequest();
  assert.equal(store.board.checkFailuresSinceReview(taskId, asg), 0);
  returned(asg, 'failed', [passed, failed]);
  returned(asg, 'stale', [failed]);
  returned(asg, 'failed', [passed]);
  returned('asg-other' as AssignmentId, 'failed', [failed]);
  returned(asg, 'failed', [failed]);
  assert.equal(store.board.checkFailuresSinceReview(taskId, asg), 2);
});

test('scheduledQuotaWaits returns waiting quota gates newest first and skips retried or switched ones', async (t) => {
  const env = useEnv(t);
  const { store } = env;
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const quota: QuotaBlockedGatePayload = {
    type: 'quota_blocked',
    status: 'pending',
    seatId: leadId as SeatId,
    seatHandle: '主控',
    backend: 'claude-code',
    modelId: 'm',
    resetsAt: 300,
    reason: '额度耗尽',
    decisionOwner: 'lead',
  };
  const gate = (payload: QuotaBlockedGatePayload, createdAt: number) =>
    store.gates.appendGate({ taskId, from, body: payload.reason, payload, createdAt });
  const open = gate(quota, 1);
  gate({ ...quota, resetsAt: null }, 2);
  const waiting = gate(quota, 3);
  const retried = gate(quota, 4);
  const switched = gate(quota, 5);
  const wait = { ...quota, status: 'resolved', decision: 'wait' } satisfies QuotaBlockedGatePayload;
  store.gates.updatePayload(taskId, waiting.seq, 'pending', wait);
  store.gates.updatePayload(taskId, retried.seq, 'pending', { ...wait, retryAttemptedAt: 9 });
  store.gates.updatePayload(taskId, switched.seq, 'pending', { ...quota, status: 'resolved', decision: 'switched' });

  assert.deepEqual(
    store.gates.scheduledQuotaWaits(taskId).map((e) => e.seq),
    [waiting.seq, open.seq],
  );
});
