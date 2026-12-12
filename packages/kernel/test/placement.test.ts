import assert from 'node:assert/strict';
import test from 'node:test';
import { withPlacement } from '../src/util/placement';
import { memoryKernel } from './helpers/kernel';
import { makeFakeAdapters } from './helpers/flow';

test('placement is derived from the presentation table and typed fields, never from text', () => {
  assert.deepEqual(withPlacement('system', { type: 'experience_recalled', seatId: 'seat_a', entries: [] }, 'kt_1', []), {
    type: 'experience_recalled',
    seatId: 'seat_a',
    entries: [],
    anchor: { turn: 'kt_1' },
    links: { turn: 'kt_1', seat: 'seat_a' },
    severity: 'info',
  });
  assert.deepEqual(
    withPlacement('system', { type: 'foreign_commit', seatId: 'seat_a', from: 'a', to: 'b' }, null, []) as {
      anchor: unknown;
      severity: unknown;
    },
    { type: 'foreign_commit', seatId: 'seat_a', from: 'a', to: 'b', anchor: { task: true }, links: { seat: 'seat_a' }, severity: 'warn' },
    'turn-anchored types fall back to the task when no kernel turn is known',
  );
  const check = withPlacement('system', { type: 'command_response', assignmentId: 'asg_1', seatId: 'seat_c' }, null, [7]) as Record<
    string,
    unknown
  >;
  assert.deepEqual([check.anchor, check.links], [{ assignment: 'asg_1' }, { assignment: 'asg_1', seat: 'seat_c', refs: [7] }]);
  const staffing = withPlacement('system', { type: 'staffing_decision', proposalSeq: 12, decision: 'reject' }, null, [12]) as Record<
    string,
    unknown
  >;
  assert.deepEqual(staffing.anchor, { gate: 12 });
  const failure = withPlacement('system', { type: 'member_stopped', seatId: 'seat_a' }, null, []) as Record<string, unknown>;
  assert.equal(failure.severity, 'warn');
  const verdict = withPlacement('review_verdict', { assignmentId: 'asg_2', round: 1, verdict: 'approve' }, null, []) as Record<
    string,
    unknown
  >;
  assert.deepEqual(verdict.anchor, { assignment: 'asg_2' });
  assert.deepEqual(
    withPlacement('user_message', { route: { mode: 'lead' } }, null, []),
    { route: { mode: 'lead' } },
    'user messages are not placed',
  );
  assert.deepEqual(withPlacement('agent_message', { segment: true }, 'kt_1', []), { segment: true }, 'messages are not placed');
});

test('board facts without a declared payload type are rejected', async (t) => {
  const k = await memoryKernel(t, makeFakeAdapters(false));
  const { task } = await k.orchestrator.createTask({
    title: 'Typed board',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  const from = { kind: 'kernel' } as const;
  assert.throws(() => k.store.board.appendEvent({ taskId: task.id, kind: 'system', from, body: '只有正文', createdAt: 1 }), /PRESENTATION/);
  assert.throws(
    () => k.store.board.appendEvent({ taskId: task.id, kind: 'system', from, body: 'x', payload: { type: 'made_up' }, createdAt: 1 }),
    /system:made_up/,
  );
  assert.throws(
    () => k.store.board.appendEvent({ taskId: task.id, kind: 'handoff', from, body: 'x', payload: { type: 'mystery' }, createdAt: 1 }),
    /handoff:mystery/,
  );

  const ev = k.store.board.appendEvent({
    taskId: task.id,
    kind: 'system',
    from,
    body: '压缩',
    payload: { type: 'context_compact_requested', seatId: task.leadSeatId, mode: 'native', hadSession: true },
    createdAt: 2,
  });
  assert.deepEqual((ev.payload as { anchor: unknown }).anchor, { task: true });
  const read = (await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'board_read', {
    includeSystem: true,
  })) as {
    events: { seq: number; payload?: Record<string, unknown> }[];
  };
  const forAgent = read.events.find((e) => e.seq === ev.seq)?.payload;
  assert.ok(forAgent);
  assert.equal('anchor' in forAgent || 'links' in forAgent || 'severity' in forAgent, false, 'UI-only placement never reaches agents');
});

test('board payloads over their presentation budget are rejected at write time', async (t) => {
  const k = await memoryKernel(t, makeFakeAdapters(false));
  const { task } = await k.orchestrator.createTask({
    title: 'Budgeted board',
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  const from = { kind: 'kernel' } as const;
  const notice = (detail: string) => ({
    type: 'context_compact_requested',
    seatId: task.leadSeatId,
    mode: 'native',
    hadSession: true,
    detail,
  });
  // A process-row notice is budgeted at 8 KiB; evidence-carrying types at 64 KiB.
  assert.ok(
    k.store.board.appendEvent({ taskId: task.id, kind: 'system', from, body: 'ok', payload: notice('x'.repeat(7_000)), createdAt: 1 }),
  );
  assert.throws(
    () =>
      k.store.board.appendEvent({
        taskId: task.id,
        kind: 'system',
        from,
        body: 'too big',
        payload: notice('x'.repeat(9_000)),
        createdAt: 2,
      }),
    /system:context_compact_requested payload is \d+ bytes, over its 8192-byte budget/,
  );
  const evidence = { type: 'command_response', assignmentId: 'asg_1', seatId: task.leadSeatId, output: 'y'.repeat(20_000) };
  assert.ok(k.store.board.appendEvent({ taskId: task.id, kind: 'system', from, body: 'evidence', payload: evidence, createdAt: 3 }));
  assert.equal(
    k.store.board.page(task.id, undefined, 10).some((e) => e.body === 'too big'),
    false,
    'a rejected write leaves no event behind',
  );
});
