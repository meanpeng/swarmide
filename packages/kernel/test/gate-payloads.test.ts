import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGatePayload } from '@swarmide/shared';

test('parseGatePayload: validates all 6 gate payload kinds & rejects malformed inputs', () => {
  // 1. staffing_proposal
  const sp = parseGatePayload({
    type: 'staffing_proposal',
    status: 'pending',
    rationale: '需要内核与审查',
    rows: [
      {
        handle: '内核',
        access: 'write',
        permission: 'auto_edit',
        model: { backend: 'codex', modelId: 'gpt-5', effort: 'high' },
        charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [] },
        checks: [],
      },
    ],
  });
  assert.equal(sp?.type, 'staffing_proposal');
  assert.equal(sp?.status, 'pending');

  // 2. review_escalation
  const re = parseGatePayload({
    type: 'review_escalation',
    status: 'pending',
    assignmentId: 'asg_1',
    authorHandle: 'dev',
    checkerHandle: 'rev',
    round: 2,
    reviewedSha: 'a'.repeat(40),
    blockers: [{ file: 'a.ts', line: 10, repro: 'npm test', why: 'fails' }],
    suggestions: ['tip'],
  });
  assert.equal(re?.type, 'review_escalation');
  assert.equal(re?.blockers.length, 1);

  // 3. quota_blocked
  const qb = parseGatePayload({
    type: 'quota_blocked',
    status: 'pending',
    seatId: 'seat_1',
    seatHandle: 'dev',
    backend: 'codex',
    modelId: 'gpt-5',
    resetsAt: 12345,
  });
  assert.equal(qb?.type, 'quota_blocked');

  // 4. ask_user
  const au = parseGatePayload({
    type: 'ask_user',
    status: 'pending',
    askerSeatId: 'seat_1',
    askerHandle: 'dev',
    questions: [{ question: '选方案 A 还是 B？', options: ['A', 'B'] }],
  });
  assert.equal(au?.type, 'ask_user');
  assert.deepEqual(au?.type === 'ask_user' && au.questions[0]?.options, ['A', 'B']);

  assert.equal(parseGatePayload({ type: 'brainstorm', status: 'ready', topic: '架构方案', proposals: [] }), null);

  // 6. merge_preview
  const mp = parseGatePayload({
    type: 'merge_preview',
    targetBranch: 'main',
    targetHead: 'a'.repeat(40),
    candidateSha: 'b'.repeat(40),
    diffStat: '1 file',
    checks: [{ name: 'test', ok: true }],
  });
  assert.equal(mp?.type, 'merge_preview');
  for (const bad of [
    null,
    undefined,
    'str',
    {},
    { type: 'unknown' },
    { type: 'staffing_proposal', status: 'bad', rows: [] },
    { type: 'ask_user', status: 'pending', question: '' },
    { type: 'roster_change', status: 'pending', rationale: 'r', seatIds: [], items: [], fingerprints: [] },
    { type: 'pingpong_paused', count: 'x', limit: 12 },
  ]) {
    assert.equal(parseGatePayload(bad), null);
  }
});
