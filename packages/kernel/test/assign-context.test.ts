import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssignmentId, EngineSessionId } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { ASSIGN_CONTEXT_STALE_MS } from '../src/orchestrator/assignments/assignment-context';
import { waitFor } from './helpers/adapters';
import { hireSeats, makeFakeAdapters } from './helpers/flow';

type AssignRes = {
  assignmentId?: AssignmentId;
  needsContextChoice?: true;
  contextUsedPct?: number | null;
  idleMinutes?: number | null;
  lastAssignment?: { title: string } | null;
  contextAction?: string;
};

async function setup(t: import('node:test').TestContext) {
  let clock = 1_000_000;
  const adapters = makeFakeAdapters();
  const k = await createKernel({ dbPath: ':memory:', startMcp: false, adapters, now: () => clock });
  t.after(async () => {
    await k.close();
  });
  const { task } = await k.orchestrator.createTask({
    title: '派活上下文确认',
    projectDir: null,
    lead: { backend: 'claude-code', modelId: 'sonnet', effort: null },
    permission: 'full_access',
  });
  const lead = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const [seat] = await hireSeats(k.orchestrator, task.id, task.leadSeatId, [
    { handle: '检索', access: 'read', backend: 'codex', modelId: 'gpt-5' },
  ]);
  const assign = (args: Record<string, unknown>) =>
    k.orchestrator.handleMcpTool(lead, 'assign', { seatHandle: '检索', ...args }) as Promise<AssignRes>;
  const finishFirst = async () => {
    const first = await assign({ title: '第一单', brief: '先检索一轮并 report_done' });
    assert.ok(first.assignmentId, 'a fresh member is assigned in one call');
    await waitFor(() => adapters.codex.sent.length > 0, 'first turn sent');
    await k.orchestrator.handleMcpTool({ taskId: task.id, seatId: seat!.id, role: 'member' }, 'report_done', {
      assignmentId: first.assignmentId,
      summary: '完成',
    });
    await waitFor(() => k.store.tasks.getSeat(task.id, seat!.id)?.runtime === 'idle', 'member idle');
  };
  const sessionId = () => k.store.tasks.getSeat(task.id, seat!.id)!.currentSessionId as EngineSessionId;
  const useContext = (pct: number) =>
    k.store.runtime.updateSession(sessionId(), {
      context: {
        usedTokens: pct * 1000,
        windowTokens: 100_000,
        fraction: pct / 100,
        usedProvenance: 'reported',
        windowProvenance: 'reported',
        updatedAt: clock,
      },
    });
  return {
    k,
    adapters,
    task,
    seat: seat!,
    assign,
    finishFirst,
    sessionId,
    useContext,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

test('assign to a member with a light, recent session goes through without a context choice', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  s.useContext(10);
  const res = await s.assign({ title: '续作', brief: '接着做' });
  assert.ok(res.assignmentId);
});

test('assign to a member with a heavy session returns its state, then keep assigns without touching the session', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  s.useContext(55);
  const before = s.sessionId();
  const check = await s.assign({ title: '新活', brief: '做点别的' });
  assert.equal(check.needsContextChoice, true);
  assert.equal(check.assignmentId, undefined);
  assert.equal(check.contextUsedPct, 55);
  assert.equal(check.lastAssignment?.title, '第一单');
  assert.equal(s.k.store.workflow.assignmentsOf(s.task.id, s.seat.id).length, 1, 'nothing was assigned');

  const kept = await s.assign({ title: '新活', brief: '做点别的', context: 'keep' });
  assert.ok(kept.assignmentId);
  assert.equal(kept.contextAction, undefined);
  assert.equal(s.k.store.tasks.getSeat(s.task.id, s.seat.id)?.currentSessionId, before);
});

test('assign to a member idle for hours asks first, and reset starts the brief in a fresh session', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  s.advance(ASSIGN_CONTEXT_STALE_MS + 60_000);
  const check = await s.assign({ title: '隔天新活', brief: '新的方向' });
  assert.equal(check.needsContextChoice, true);
  assert.ok((check.idleMinutes ?? 0) >= 120);

  const sentBefore = s.adapters.codex.sent.length;
  const res = await s.assign({ title: '隔天新活', brief: '新的方向', context: 'reset' });
  assert.ok(res.assignmentId);
  assert.equal(res.contextAction, 'reset');
  await waitFor(() => s.adapters.codex.sent.length > sentBefore, 'brief delivered');
  const delivered = s.adapters.codex.sent.at(-1)!;
  assert.notEqual(delivered.handle.sessionId, s.adapters.codex.sent[0]!.handle.sessionId, 'brief runs in a new session');
  assert.ok(s.k.store.board.eventsAfter(s.task.id, 0, 1000).some((e) => (e.payload as { type?: string } | null)?.type === 'context_reset'));
});

test('assign with compact compacts the idle session before delivering, and compact on a busy member is refused', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  s.useContext(70);
  s.adapters.codex.autoFinish = false;
  const res = await s.assign({ title: '相关新活', brief: '继续深入', context: 'compact' });
  assert.ok(res.assignmentId);
  assert.equal(res.contextAction, 'compact');
  assert.ok(
    s.k.store.board
      .eventsAfter(s.task.id, 0, 1000)
      .some((e) => (e.payload as { type?: string } | null)?.type === 'context_compact_requested'),
  );

  await waitFor(() => s.k.store.tasks.getSeat(s.task.id, s.seat.id)?.runtime !== 'idle', 'member busy');
  await assert.rejects(s.assign({ title: '再来', brief: '再来', context: 'compact' }), /未空闲/);
});

test('a recent direct chat counts as activity, so an old last assignment alone does not block a light member', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  s.advance(ASSIGN_CONTEXT_STALE_MS + 60_000);
  const sentBefore = s.adapters.codex.sent.length;
  s.k.orchestrator.sendMessage({ taskId: s.task.id, clientMessageId: 'chat-1', text: '顺便问一句', mentions: [], focusSeatId: s.seat.id });
  await waitFor(() => s.adapters.codex.sent.length > sentBefore, 'chat turn sent');
  await waitFor(() => s.k.store.tasks.getSeat(s.task.id, s.seat.id)?.runtime === 'idle', 'chat done');
  const res = await s.assign({ title: '续作', brief: '接着做' });
  assert.ok(res.assignmentId, 'the chat turn is recent activity');
});

test('an invalid assign with context=reset leaves the session untouched', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  const before = s.sessionId();
  await assert.rejects(s.assign({ title: '新活', brief: '   ', context: 'reset' }), /brief is required/);
  await assert.rejects(s.assign({ title: '新活', brief: '做', context: 'reset', checkers: ['不存在的人'] }));
  assert.equal(s.k.store.tasks.getSeat(s.task.id, s.seat.id)?.currentSessionId, before);
  assert.ok(
    !s.k.store.board.eventsAfter(s.task.id, 0, 1000).some((e) => (e.payload as { type?: string } | null)?.type === 'context_reset'),
  );
});

test('compact on a session without a live handle (as after a restart) resumes it and compacts before the brief', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  s.useContext(55);
  const old = s.sessionId();
  const native = s.k.store.runtime.getSession(old)?.nativeId;
  // A restart keeps the seat's session pointer but has no live handle until the session is resumed.
  (s.k.orchestrator.sessions as unknown as { sessions: { handles: Map<string, unknown> } }).sessions.handles.delete(old);
  const compacted: string[] = [];
  s.adapters.codex.compact = (async (h: { sessionId: EngineSessionId; nativeId: string }) => {
    compacted.push(h.nativeId);
    const base = { sessionId: h.sessionId, backend: 'codex' as const, turnId: null, at: 1 };
    s.adapters.codex.emitNorm({ ...base, type: 'compacted', preTokens: 55_000, postTokens: 5_000, native: true });
  }) as never;
  const sentBefore = s.adapters.codex.sent.length;
  const res = await s.assign({ title: '相关新活', brief: '继续', context: 'compact' });
  assert.equal(res.contextAction, 'compact');
  assert.deepEqual(compacted, [native]);
  await waitFor(() => s.adapters.codex.sent.length > sentBefore, 'brief delivered');
  assert.equal(s.k.store.runtime.getSession(s.sessionId())?.nativeId, native);
});

test('a summary-relay compaction survives losing the in-memory flag (restart before delivery)', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  const old = s.sessionId();
  const lifecycle = (
    s.k.orchestrator.sessions as unknown as { sessions: { handles: Map<string, unknown>; summaryRelayPending: Set<string> } }
  ).sessions;
  lifecycle.handles.delete(old);
  s.adapters.codex.compactMode = () => 'summary_relay';
  const lead = { taskId: s.task.id, seatId: s.task.leadSeatId, role: 'lead' as const };
  const r = (await s.k.orchestrator.handleMcpTool(lead, 'seat_context', { action: 'compact', seatHandle: '检索' })) as { mode: string };
  assert.equal(r.mode, 'summary_relay');
  lifecycle.summaryRelayPending.clear();
  const res = await s.assign({ title: '相关新活', brief: '继续', context: 'keep' });
  assert.ok(res.assignmentId);
  await waitFor(() => s.k.store.tasks.getSeat(s.task.id, s.seat.id)?.currentSessionId != null, 'new session opened');
  const now = s.sessionId();
  assert.notEqual(now, old);
  assert.equal(s.k.store.runtime.getSession(now)?.successionReason, 'summary_relay');
});

test('a task archived while the session action runs gets no assignment', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  const pool = s.k.orchestrator.sessions as unknown as { withSeatContext: (...a: unknown[]) => Promise<unknown> };
  const original = pool.withSeatContext.bind(pool);
  // Simulates an archive landing while the session action is in flight.
  pool.withSeatContext = async (...a: unknown[]) => {
    s.k.store.tasks.updateTask(s.task.id, { status: 'archived' }, Date.now());
    return original(...a);
  };
  await assert.rejects(s.assign({ title: '新活', brief: '做', context: 'reset' }), /任务已结束/);
  assert.equal(s.k.store.workflow.assignmentsOf(s.task.id, s.seat.id).length, 1);
});

test('a UI summary-relay compaction is recorded too, so a restart before the next turn still relays', async (t) => {
  const s = await setup(t);
  await s.finishFirst();
  const old = s.sessionId();
  const lifecycle = (
    s.k.orchestrator.sessions as unknown as { sessions: { handles: Map<string, unknown>; summaryRelayPending: Set<string> } }
  ).sessions;
  lifecycle.handles.delete(old);
  s.adapters.codex.compactMode = () => 'summary_relay';
  const r = await s.k.orchestrator.compactSession(s.task.id, s.seat.id);
  assert.equal(r.mode, 'summary_relay');
  const fact = s.k.store.board
    .eventsAfter(s.task.id, 0, 1000)
    .map((e) => e.payload as { type?: string; previousSessionId?: string | null } | null)
    .find((p) => p?.type === 'context_compact_requested');
  const native = s.k.store.runtime.getSession(fact?.previousSessionId as EngineSessionId)?.nativeId;
  assert.ok(native, 'the resumable session is the one recorded');
  lifecycle.summaryRelayPending.clear();
  s.k.orchestrator.sendMessage({ taskId: s.task.id, clientMessageId: 'after-compact', text: '继续', mentions: [], focusSeatId: s.seat.id });
  await waitFor(() => s.k.store.tasks.getSeat(s.task.id, s.seat.id)?.currentSessionId != null, 'new session opened');
  assert.notEqual(s.sessionId(), old);
  assert.equal(s.k.store.runtime.getSession(s.sessionId())?.successionReason, 'summary_relay');
});
