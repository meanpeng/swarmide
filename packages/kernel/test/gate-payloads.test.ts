import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseGatePayload } from '@swarmide/shared';

test('parseGatePayload: validates all 6 gate payload kinds & rejects malformed inputs', () => {
  // 1. staffing_proposal
  const sp = parseGatePayload({
    type: 'staffing_proposal', status: 'pending', rationale: '需要内核与审查',
    rows: [{ handle: '内核', access: 'write', permission: 'auto_edit', model: { backend: 'codex', modelId: 'gpt-5', effort: 'high' }, charter: { responsibility: '实现', deliverables: [], ownedPaths: [], forbidden: [] }, checks: [], candidateId: null }],
  });
  assert.equal(sp?.type, 'staffing_proposal');
  assert.equal(sp?.status, 'pending');

  // 2. review_escalation
  const re = parseGatePayload({
    type: 'review_escalation', status: 'pending', assignmentId: 'asg_1', authorHandle: 'dev',
    checkerHandle: 'rev', round: 2, reviewedSha: 'a'.repeat(40),
    blockers: [{ file: 'a.ts', line: 10, repro: 'npm test', why: 'fails' }], suggestions: ['tip'],
  });
  assert.equal(re?.type, 'review_escalation');
  assert.equal(re?.blockers.length, 1);

  // 3. quota_blocked
  const qb = parseGatePayload({ type: 'quota_blocked', status: 'pending', seatId: 'seat_1', seatHandle: 'dev', backend: 'codex', modelId: 'gpt-5', resetsAt: 12345 });
  assert.equal(qb?.type, 'quota_blocked');

  // 4. ask_user
  const au = parseGatePayload({ type: 'ask_user', status: 'pending', askerSeatId: 'seat_1', askerHandle: 'dev', question: '选方案 A 还是 B？', options: ['A', 'B'] });
  assert.equal(au?.type, 'ask_user');
  assert.deepEqual(au?.options, ['A', 'B']);

  // 5. roster_change (replaces decommissioned brainstorm)
  const rc = parseGatePayload({
    type: 'roster_change', status: 'pending', rationale: '合并职责重叠的成员',
    seatIds: ['seat_1', 'seat_2'],
    items: [{
      kind: 'patch', seatId: 'seat_1', handle: '内核', ephemeral: false, scope: 'workspace',
      changesSummary: ['职责：旧 → 新'], affectedTasks: [],
      before: { ephemeral: false, permission: 'auto_edit', model: { backend: 'codex', modelId: 'gpt-5', effort: null }, responsibility: '旧', ownedPaths: [], forbidden: [], checks: [] },
      after: { ephemeral: false, permission: 'auto_edit', model: { backend: 'codex', modelId: 'gpt-5', effort: null }, responsibility: '新', ownedPaths: [], forbidden: [], checks: [] },
    }],
    fingerprints: [{
      seatId: 'seat_1', handle: '内核', lifecycle: 'active', ephemeral: false, access: 'write', permission: 'auto_edit',
      model: { backend: 'codex', modelId: 'gpt-5', effort: null }, charterHash: 'abc123', rosterUpdatedAt: 1000, rosterOriginSeatId: 'seat_1',
    }],
  });
  assert.equal(rc?.type, 'roster_change');
  assert.equal(parseGatePayload({ type: 'brainstorm', status: 'ready', topic: '架构方案', proposals: [] }), null);

  // 6. merge_preview & field_record
  const mp = parseGatePayload({ type: 'merge_preview', targetBranch: 'main', targetHead: 'a'.repeat(40), candidateSha: 'b'.repeat(40), diffStat: '1 file', checks: [{ name: 'test', ok: true }] });
  assert.equal(mp?.type, 'merge_preview');
  const validRec = {
    id: 'fr_1', candidateId: 'cand_1', taskId: 'tsk_1', seatHandle: 'dev', summary: '结构清晰',
    confirmedByUser: false, createdAt: 1000,
    metrics: { reviewRounds: 1, blockersRaised: 0, blockersUpheld: 0, wallMinutes: 5, outputTokens: 100 },
  };
  const fr = parseGatePayload({ type: 'field_record', record: validRec });
  assert.equal(fr?.type, 'field_record');

  // 7. field_record_batch & profile_update_proposal
  const frb = parseGatePayload({
    type: 'field_record_batch', status: 'pending',
    records: [{ ...validRec, status: 'draft', confounders: ['env_infra'] }],
  });
  assert.equal(frb?.type, 'field_record_batch');
  const pup = parseGatePayload({
    type: 'profile_update_proposal', status: 'pending', profileKey: 'codex::gpt-6.2-astra', baseRev: 0,
    rationale: '跨任务稳定表现', ops: [{ op: 'add', kind: 'strengths', text: '抓并发缺陷准', evidenceRecordIds: ['fr_1'] }],
    diff: [{ op: 'add', kind: 'strengths', before: null, after: '抓并发缺陷准', statusBefore: null, statusAfter: 'observation' }],
    evidenceRecordIds: ['fr_1'],
  });
  assert.equal(pup?.type, 'profile_update_proposal');

  // Malformed payloads return null cleanly (including bad items inside field_record_batch / profile_update_proposal)
  for (const bad of [
    null, undefined, 'str', {}, { type: 'unknown' },
    { type: 'staffing_proposal', status: 'bad', rows: [] },
    { type: 'ask_user', status: 'pending', question: '' },
    { type: 'field_record_batch', status: 'bad', records: [] },
    { type: 'field_record_batch', status: 'pending', records: [{ id: 'fr_1', seatHandle: 'dev', summary: 'missing metrics' }] },
    { type: 'field_record_batch', status: 'pending', records: [{ id: 'fr_1', seatHandle: 'dev', summary: 'missing required', confirmedByUser: false, metrics: { reviewRounds: 1, blockersRaised: 0, blockersUpheld: 0, wallMinutes: 5, outputTokens: 100 } }] },
    { type: 'field_record_batch', status: 'pending', records: [{ ...validRec, confounders: 'env_infra' }] },
    { type: 'field_record_batch', status: 'pending', records: [{ ...validRec, effort: 'fixture-invalid' }] },
    { type: 'profile_update_proposal', status: 'pending', profileKey: 'x', rationale: 'r', ops: 'bad', diff: [], evidenceRecordIds: [] },
    { type: 'profile_update_proposal', status: 'pending', profileKey: 'codex::gpt-6.2-astra', rationale: 'r', ops: [null], diff: [null], evidenceRecordIds: [] },
    { type: 'profile_update_proposal', status: 'pending', profileKey: 'codex::gpt-6.2-astra', rationale: 'r', ops: [{ op: 'add', kind: 'invalid', text: 't', evidenceRecordIds: [] }], diff: [], evidenceRecordIds: [] },
    { type: 'roster_change', status: 'pending', rationale: 'r', seatIds: [], items: [], fingerprints: [] },
    { type: 'pingpong_paused', count: 'x', limit: 12 },
  ]) {
    assert.equal(parseGatePayload(bad), null);
  }
});
