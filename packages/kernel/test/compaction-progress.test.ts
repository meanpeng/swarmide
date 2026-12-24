import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { BoardRecord, NormEvent, StopReason, TurnId } from '@swarmide/shared';
import { ClaudeCodeAdapter } from '../src/adapters/claude';
import { collect, ofType, openOpts, replayRig, waitFor } from './helpers/adapters';
import { flush, newTask, send, useEnv } from './helpers/flow';

type Body = NormEvent extends infer E ? (E extends NormEvent ? Omit<E, 'sessionId' | 'backend' | 'turnId' | 'at'> : never) : never;

/** An idle lead with a live session, whose fake engine compacts in a turn of its own like the real CLIs. */
async function idleLead(t: TestContext) {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  send(env, taskId, '开工', 'm1');
  await waitFor(() => env.claude.sent.length === 1, 'first turn');
  const { handle } = env.claude.sent[0]!;
  await flush();
  env.claude.finish(handle);
  await flush();
  const emit = (body: Body, turnId: string | null = null) =>
    env.claude.emitNorm({
      ...body,
      sessionId: handle.sessionId,
      backend: 'claude-code',
      turnId: turnId as TurnId | null,
      at: 5_000,
    } as NormEvent);
  const active = (env.claude as unknown as { active: Map<string, TurnId> }).active;
  env.claude.compact = async () => {
    active.set(handle.sessionId, 'compact_1' as TurnId);
    emit({ type: 'turn_started' }, 'compact_1');
  };
  const compacting = () => env.orch.getTaskSnapshot(taskId).activity.compacting;
  const facts = () =>
    env.emitted
      .filter((e) => e.event === 'board/appended')
      .map((e) => (e.payload as { event: BoardRecord }).event)
      .filter((e) => /^context_compact(ed|_failed)$/.test(String((e.payload as { type?: string } | null)?.type)));
  return { env, taskId, leadId, handle, emit, compacting, facts };
}

test('a requested compaction is shown until the engine reports the result, and mail waits for it', async (t) => {
  const { env, taskId, leadId, handle, emit, compacting, facts } = await idleLead(t);
  const before = env.emitted.length;
  await env.orch.compactSession(taskId, leadId);
  await flush();
  assert.deepEqual(Object.keys(compacting()), [leadId]);
  const pushed = env.emitted.slice(before);
  assert.ok(pushed.some((e) => e.event === 'activity/updated'));
  assert.ok(
    !pushed.some((e) => e.event === 'engine/event' && (e.payload as { event: NormEvent }).event.type === 'turn_started'),
    'the UI would open a reply that never ends',
  );

  send(env, taskId, '继续', 'm2');
  await flush();
  const lead = env.store.tasks.getSeat(taskId, leadId)!;
  assert.deepEqual([lead.runtime, lead.statusReason], ['queued', '等待上下文压缩完成']);

  emit({ type: 'compacting' }, 'compact_1');
  emit({ type: 'compacted', preTokens: 160_000, postTokens: 12_000, native: true }, 'compact_1');
  assert.deepEqual(compacting(), {});
  env.claude.finish(handle);
  await waitFor(() => env.claude.sent.length === 2, 'queued mail delivered after the compaction');
  assert.equal(facts().length, 1);
  assert.match(facts()[0]!.body, /160k → 12k/);
  const p = facts()[0]!.payload as { trigger: string; confirmed: boolean };
  assert.deepEqual([p.trigger, p.confirmed], ['manual', true]);
});

/** A restart keeps the seat's session pointer but no live handle. */
function loseHandle(env: Awaited<ReturnType<typeof idleLead>>['env'], sessionId: string) {
  (env.orch.sessions as unknown as { sessions: { handles: Map<string, unknown> } }).sessions.handles.delete(sessionId);
}

test('after a restart the session is resumed and really compacted, shown from the click on, with mail held', async (t) => {
  const { env, taskId, leadId, handle, compacting, facts } = await idleLead(t);
  loseHandle(env, handle.sessionId);
  let release!: () => void;
  env.claude.openHold = new Promise((resolve) => (release = resolve));
  let compacted: typeof handle | undefined;
  env.claude.compact = (async (h: typeof handle) => {
    compacted = h;
  }) as never;

  const request = env.orch.compactSession(taskId, leadId);
  await flush();
  const since = compacting()[leadId];
  assert.ok(since !== undefined, 'shown while the engine is still starting');
  send(env, taskId, '继续', 'm2');
  await flush();
  assert.equal(env.store.tasks.getSeat(taskId, leadId)!.statusReason, '等待上下文压缩完成');
  release();
  assert.deepEqual(await request, { mode: 'native' });
  await flush();
  assert.equal(env.claude.opened.at(-1)!.opts.resumeNativeId, handle.nativeId);
  assert.equal(compacted?.nativeId, handle.nativeId);
  assert.equal(compacting()[leadId], since, 'the timer carries over to the resumed session');
  assert.equal(env.claude.sent.length, 1, 'mail does not start a turn before the compaction ends');

  const at = { sessionId: compacted!.sessionId, backend: 'claude-code', turnId: null, at: 6_000 };
  env.claude.emitNorm({ ...at, type: 'compacted', preTokens: 160_000, postTokens: 12_000, native: true } as NormEvent);
  env.claude.finish(compacted!);
  await waitFor(() => env.claude.sent.length === 2, 'held mail delivered');
  assert.equal(env.claude.sent[1]!.handle.sessionId, compacted!.sessionId);
  assert.deepEqual(compacting(), {});
  assert.match(facts()[0]!.body, /160k → 12k/);
});

test('when the session cannot be resumed, compaction falls back to a relay and leaves nothing running', async (t) => {
  const { env, taskId, leadId, handle, compacting } = await idleLead(t);
  loseHandle(env, handle.sessionId);
  const open = env.claude.open.bind(env.claude);
  env.claude.open = async (opts) => {
    if (opts.resumeNativeId) throw new Error('no such conversation');
    return open(opts);
  };
  assert.deepEqual(await env.orch.compactSession(taskId, leadId), { mode: 'summary_relay' });
  assert.deepEqual(compacting(), {});
  assert.equal(env.store.tasks.getSeat(taskId, leadId)!.currentSessionId, null);
  send(env, taskId, '继续', 'm2');
  await waitFor(() => env.claude.sent.length === 2, 'next message');
  assert.match(env.claude.sent[1]!.input.text, /摘要接力包/);
});

test('an engine that fails to start leaves no compaction running and keeps the session', async (t) => {
  const { env, taskId, leadId, handle, compacting } = await idleLead(t);
  loseHandle(env, handle.sessionId);
  env.claude.open = async () => {
    throw new Error('spawn failed');
  };
  await assert.rejects(env.orch.compactSession(taskId, leadId), /spawn failed/);
  assert.deepEqual(compacting(), {});
  assert.equal(env.store.tasks.getSeat(taskId, leadId)!.currentSessionId, handle.sessionId);
});

test('an automatic compaction inside a turn is shown too, and a crash ends it as failed', async (t) => {
  const { env, taskId, leadId, emit, compacting, facts } = await idleLead(t);
  send(env, taskId, '继续', 'm2');
  await waitFor(() => env.claude.sent.length === 2, 'second turn');
  const { turnId } = env.claude.sent[1]!;
  emit({ type: 'compacting' }, turnId);
  assert.deepEqual(Object.keys(compacting()), [leadId]);
  emit({ type: 'session_closed', exitCode: 1, signal: null });
  await flush();
  assert.deepEqual(compacting(), {});
  assert.deepEqual(
    facts().map((f) => (f.payload as { type: string; trigger: string }).type),
    ['context_compact_failed'],
  );
});

test('a compaction that ends without a report is not called a success; a refused one leaves nothing behind', async (t) => {
  const { env, taskId, leadId, handle, compacting, facts } = await idleLead(t);
  await env.orch.compactSession(taskId, leadId);
  env.claude.finish(handle);
  await flush();
  assert.deepEqual(compacting(), {});
  assert.equal((facts()[0]!.payload as { confirmed: boolean }).confirmed, false);

  env.claude.compact = async () => {
    throw new Error('busy');
  };
  await assert.rejects(env.orch.compactSession(taskId, leadId), /busy/);
  assert.deepEqual(compacting(), {});
  assert.equal(facts().length, 1);
});

test('claude: a failed or empty /compact is reported as failed with the CLI reason, once', async () => {
  const { deps } = replayRig([], 'claude');
  const adapter = new ClaudeCodeAdapter(deps);
  const evs = collect(adapter);
  const handle = await adapter.open(openOpts());
  const inner = adapter as unknown as {
    sessions: Map<string, never>;
    startTurn(s: never, kind: 'compact'): void;
    onFrame(s: never, m: unknown): void;
  };
  const session = inner.sessions.get(handle.sessionId)!;
  const feed = (msg: unknown) => inner.onFrame(session, msg);
  const result = (text: string) => feed({ type: 'result', subtype: 'success', is_error: false, result: text });

  inner.startTurn(session, 'compact');
  result('Not enough messages to compact.');
  inner.startTurn(session, 'compact');
  feed({ type: 'system', subtype: 'status', status: 'compacting' });
  feed({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'API error' });
  result('');
  assert.deepEqual(
    ofType(evs, 'compact_failed').map((e) => e.message),
    ['Not enough messages to compact.', 'API error'],
  );
  assert.equal(ofType(evs, 'compacting').length, 1);
});

for (const stop of ['end_turn', 'error', 'interrupted', 'quota_exhausted'] as StopReason[])
  for (const answer of ['pending', 'wait'] as const)
    test(`a compaction ending with ${stop} leaves a quota block and its due retry alone (${answer} card)`, async (t) => {
      const { env, taskId, leadId, handle } = await idleLead(t);
      const resetsAt = Date.now() + 250;
      env.store.runtime.insertQuota({
        backend: 'claude-code',
        group: null,
        plan: null,
        windows: [{ name: 'five_hour', windowMinutes: 300, usedFraction: 1, resetsAt, status: 'exhausted' }],
        provenance: 'reported',
        fetchedAt: Date.now(),
      });
      send(env, taskId, '关键派工', 'm2');
      await waitFor(() => env.claude.sent.length === 2, 'second turn');
      env.claude.finish(handle, 'quota_exhausted');
      const lead = () => env.store.tasks.getSeat(taskId, leadId)!;
      await waitFor(() => lead().runtime === 'quota_blocked', 'blocked');
      const reason = lead().statusReason;
      const cards = () =>
        env.store.board.page(taskId, undefined, 200).filter((e) => (e.payload as { type?: string } | null)?.type === 'quota_blocked');
      assert.equal(cards().length, 1);
      if (answer === 'wait') env.orch.decideQuotaBlocked({ taskId, gateSeq: cards()[0]!.seq, decision: 'wait' });

      await env.orch.compactSession(taskId, leadId);
      env.claude.finish(handle, stop);
      await flush();
      assert.deepEqual([lead().runtime, lead().statusReason], ['quota_blocked', reason]);
      assert.equal(cards().length, 1);
      await waitFor(() => env.claude.sent.length === 3, 'retried at the reset');
      assert.match(env.claude.sent[2]!.input.text, /关键派工/);
    });

for (const [stop, runtime] of [
  ['end_turn', 'idle'],
  ['interrupted', 'idle'],
  ['error', 'idle'],
  ['quota_exhausted', 'quota_blocked'],
] as const)
  test(`without a quota block a compaction ending with ${stop} leaves the seat ${runtime}, as before`, async (t) => {
    const { env, taskId, leadId, handle } = await idleLead(t);
    await env.orch.compactSession(taskId, leadId);
    env.claude.finish(handle, stop);
    await flush();
    assert.equal(env.store.tasks.getSeat(taskId, leadId)!.runtime, runtime);
  });
