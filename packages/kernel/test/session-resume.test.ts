/**
 * Session resume across app restarts.
 *
 * Real-world failure (2026-12-04): the app was killed (not quit) while the lead's session row was still `ready`.
 * On the next message the resume itself succeeded, but handing the native id to the new row hit
 * UNIQUE(backend, native_id) because the stale row still held it; the turn failed, the new row stayed `starting`
 * without a native id, and the retry only looked at that row -> brand-new session, context back to zero.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BackendKind, EngineSessionId, RpcEvents, SessionHandle, SessionOpenOptions, TaskId } from '@swarmide/shared';
import { Coordinator as Orchestrator } from '../src/orchestrator/coordinator';
import { WorktreeManager } from '../src/worktree/manager';
import { Store } from '../src/db/store';
import { FlowAdapter } from './helpers/flow';
import { waitFor } from './helpers/adapters';

class ResumeAdapter extends FlowAdapter {
  readonly opens: SessionOpenOptions[] = [];
  /** Reject every open that tries to resume a native session (native session is gone). */
  failResume = false;
  /** When set, `open()` waits for this promise before answering. */
  gate: Promise<void> | null = null;

  override async open(opts: SessionOpenOptions): Promise<SessionHandle> {
    this.opens.push(opts);
    if (this.gate) await this.gate;
    if (this.failResume && opts.resumeNativeId) throw new Error(`native session ${opts.resumeNativeId} not found`);
    return super.open(opts);
  }
}

const BACKENDS: BackendKind[] = ['claude-code', 'codex', 'antigravity'];

function makeRig() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-resume-'));
  const store = new Store(':memory:');
  const adapters = {
    'claude-code': new ResumeAdapter('claude-code', 'native'),
    codex: new ResumeAdapter('codex', 'native'),
    antigravity: new ResumeAdapter('antigravity', 'queued_next_turn'),
  };
  const orchs: Orchestrator[] = [];
  const notices: string[] = [];
  /** A fresh orchestrator on the same database: what the kernel looks like after the app process restarts. */
  const boot = () => {
    const worktrees = new WorktreeManager(store, { worktreeRoot: path.join(tmpDir, 'wt') });
    const orch = new Orchestrator(store, adapters, worktrees, null, { maxGlobalConcurrent: 3, maxPerBackendConcurrent: 2 });
    orch.onEvent((event, payload) => {
      if (event === 'kernel/notice') notices.push((payload as RpcEvents['kernel/notice']).message);
    });
    orchs.push(orch);
    return orch;
  };
  return {
    store,
    adapters,
    notices,
    boot,
    cleanup: async () => {
      for (const o of orchs) await o.shutdown().catch(() => undefined);
      store.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

type Rig = ReturnType<typeof makeRig>;

async function firstTurn(rig: Rig, orch: Orchestrator, backend: BackendKind) {
  const snap = await orch.createTask({ title: '续聊', projectDir: null, lead: { backend, modelId: 'm', effort: null }, permission: 'ask' });
  const taskId = snap.task.id;
  const leadId = snap.task.leadSeatId;
  const adapter = rig.adapters[backend];
  const before = adapter.sent.length;
  orch.sendMessage({ taskId, text: '第一句', mentions: [], focusSeatId: null, clientMessageId: `c1-${backend}` });
  await waitFor(() => adapter.sent.length === before + 1, 'first turn sent');
  const { handle, turnId } = adapter.sent.at(-1)!;
  const base = { backend, sessionId: handle.sessionId, turnId, at: 1 };
  const totals = {
    inputTokens: backend === 'codex' ? 100 : 20,
    cachedInputTokens: 70,
    cacheWriteTokens: 10,
    outputTokens: 5,
    reasoningTokens: null,
  };
  if (backend === 'codex') {
    const usage = {
      ...base,
      type: 'usage' as const,
      turnTotals: null,
      sessionTotals: totals,
      context: {
        usedTokens: null,
        windowTokens: null,
        fraction: null,
        updatedAt: 1,
        usedProvenance: 'unknown' as const,
        windowProvenance: 'unknown' as const,
      },
    };
    adapter.emitNorm(usage);
    adapter.emitNorm(usage);
  }
  adapter.finish(handle, 'end_turn', totals);
  await waitFor(() => rig.store.tasks.getSeat(taskId, leadId)!.runtime === 'idle', 'first turn ended');
  // The CLI reported real usage for that session.
  rig.store.runtime.updateSession(handle.sessionId, {
    context: {
      usedTokens: 448_000,
      windowTokens: 1_000_000,
      fraction: 0.448,
      usedProvenance: 'reported',
      windowProvenance: 'reported',
      updatedAt: 1,
    },
  });
  return { taskId, leadId, firstSession: handle.sessionId, nativeId: handle.nativeId };
}

async function nextTurn(rig: Rig, orch: Orchestrator, backend: BackendKind, taskId: TaskId, text: string) {
  const adapter = rig.adapters[backend];
  const before = adapter.sent.length;
  orch.sendMessage({ taskId, text, mentions: [], focusSeatId: null, clientMessageId: `c-${text}-${backend}` });
  await waitFor(() => adapter.sent.length === before + 1, `turn sent: ${text}`);
  return adapter.sent[adapter.sent.length - 1]!;
}

test('a live session receives each changed contract once and retries an unconsumed update', async (t) => {
  const rig = makeRig();
  t.after(() => rig.cleanup());
  const orch = rig.boot();
  const backend = 'codex';
  const { taskId, leadId } = await firstTurn(rig, orch, backend);
  const adapter = rig.adapters[backend];
  const setContract = (criterion: string) =>
    orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'set_task_contract', {
      doneCriteria: [criterion],
      constraints: ['硬限制'],
      outOfScope: ['不覆盖'],
    });
  await setContract('验收一');
  const changed = await nextTurn(rig, orch, backend, taskId, '继续');
  assert.match(changed.input.text, /验收一.*硬限制.*不覆盖/s);
  adapter.finish(changed.handle, 'error');
  await waitFor(() => adapter.sent.length === 3, 'retry');
  const retry = adapter.sent.at(-1)!;
  assert.match(retry.input.text, /验收一/);
  adapter.finish(retry.handle, 'end_turn');
  await waitFor(() => rig.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'consumed');
  const same = await nextTurn(rig, orch, backend, taskId, '接着做');
  assert.doesNotMatch(same.input.text, /验收一|硬限制/);
  adapter.finish(same.handle, 'end_turn');
  await waitFor(() => rig.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'same version');
  await setContract('验收二');
  const changedAgain = await nextTurn(rig, orch, backend, taskId, '新要求');
  assert.match(changedAgain.input.text, /验收二/);
  assert.doesNotMatch(changedAgain.input.text, /验收一/);
  adapter.finish(changedAgain.handle, 'end_turn');
});

for (const backend of BACKENDS) {
  test(`[${backend}] a killed app (session row still "ready") resumes the same native session and keeps its context`, async () => {
    const rig = makeRig();
    try {
      const first = rig.boot();
      const { taskId, leadId, firstSession, nativeId } = await firstTurn(rig, first, backend);
      assert.equal(rig.store.runtime.getSession(firstSession)!.state, 'ready', 'no clean shutdown: the row is left ready');

      const restarted = rig.boot();
      await restarted.reconcileOnStartup();
      assert.equal(rig.store.runtime.getSession(firstSession)!.state, 'closed', 'startup closes rows of dead processes');

      const sent = await nextTurn(rig, restarted, backend, taskId, '重启后第一句');
      const open = rig.adapters[backend].opens.at(-1)!;
      assert.equal(open.resumeNativeId, nativeId, 'resumes the original native session');
      const resumed = rig.store.runtime.getSession(sent.handle.sessionId as EngineSessionId)!;
      assert.equal(resumed.nativeId, nativeId);
      assert.equal(resumed.state, 'ready');
      assert.equal(resumed.context?.usedTokens, 448_000, 'context usage carries over instead of dropping to zero');
      assert.deepEqual(resumed.inputCache, { inputTokens: 100, cachedInputTokens: 70 });
      const totals = { inputTokens: 25, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: null };
      rig.adapters[backend].finish(sent.handle, 'end_turn', totals);
      assert.deepEqual(rig.store.runtime.getSession(resumed.id)?.inputCache, {
        inputTokens: backend === 'codex' ? 100 : 125,
        cachedInputTokens: 70,
      });
      assert.doesNotMatch(sent.input.text, /摘要接力/, 'a real resume needs no summary relay');
      assert.notEqual(rig.store.tasks.getSeat(taskId, leadId)!.runtime, 'failed');
    } finally {
      await rig.cleanup();
    }
  });

  test(`[${backend}] a half-open row left by a failed attempt does not hide the resumable session`, async () => {
    const rig = makeRig();
    try {
      const first = rig.boot();
      const { taskId, leadId, firstSession, nativeId } = await firstTurn(rig, first, backend);
      const prev = rig.store.runtime.getSession(firstSession)!;
      // What the broken run left behind: a newer row stuck in `starting` with no native id.
      rig.store.runtime.insertSession({
        ...prev,
        id: 'es_stuck' as EngineSessionId,
        nativeId: null,
        state: 'starting',
        previousSessionId: prev.id,
        createdAt: prev.createdAt + 1,
        closedAt: null,
        context: null,
      });

      const restarted = rig.boot();
      await restarted.reconcileOnStartup();
      assert.equal(rig.store.runtime.getSession('es_stuck' as EngineSessionId)!.state, 'crashed');

      const sent = await nextTurn(rig, restarted, backend, taskId, '继续');
      assert.equal(rig.adapters[backend].opens.at(-1)!.resumeNativeId, nativeId);
      assert.equal(rig.store.runtime.getSession(sent.handle.sessionId as EngineSessionId)!.nativeId, nativeId);
      assert.notEqual(rig.store.tasks.getSeat(taskId, leadId)!.runtime, 'failed');
    } finally {
      await rig.cleanup();
    }
  });

  test(`[${backend}] when the native session cannot be resumed, a fresh session gets a summary relay and the user is told`, async () => {
    const rig = makeRig();
    try {
      const first = rig.boot();
      const { taskId, leadId } = await firstTurn(rig, first, backend);
      const restarted = rig.boot();
      await restarted.reconcileOnStartup();
      rig.adapters[backend].failResume = true;

      const sent = await nextTurn(rig, restarted, backend, taskId, '还记得吗');
      const opens = rig.adapters[backend].opens;
      assert.ok(opens.at(-2)!.resumeNativeId, 'tried to resume first');
      assert.equal(opens.at(-1)!.resumeNativeId, null, 'then opened a fresh session');
      assert.match(sent.input.text, /摘要接力/);
      assert.equal(rig.store.runtime.getSession(sent.handle.sessionId)?.inputCache, null);
      assert.equal(sent.input.text.split('还记得吗').length, 2);
      assert.doesNotMatch(sent.input.text, /^- \[#\d+\]\s*$/m);
      assert.match(sent.input.text, /第一句/, 'the relay carries recent board history');
      assert.ok(
        rig.notices.some((m) => m.includes('上下文无法恢复')),
        'the user is told the context could not be restored',
      );
      assert.notEqual(rig.store.tasks.getSeat(taskId, leadId)!.runtime, 'failed');
    } finally {
      await rig.cleanup();
    }
  });
}

test('two concurrent opens for the same seat share one session (no competing fresh session)', async () => {
  const rig = makeRig();
  try {
    const orch = rig.boot();
    const { taskId, leadId, nativeId } = await firstTurn(rig, orch, 'antigravity');
    const restarted = rig.boot();
    await restarted.reconcileOnStartup();

    let release!: () => void;
    rig.adapters.antigravity.gate = new Promise<void>((r) => (release = r));
    const seat = rig.store.tasks.getSeat(taskId, leadId)!;
    const ensure = (
      restarted as unknown as { ensureSessionHandle(s: typeof seat): Promise<{ handle: SessionHandle }> }
    ).ensureSessionHandle.bind(restarted);
    const opensBefore = rig.adapters.antigravity.opens.length;
    const a = ensure(seat);
    const b = ensure(seat);
    release();
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(ra.handle.sessionId, rb.handle.sessionId);
    assert.equal(rig.adapters.antigravity.opens.length, opensBefore + 1, 'only one open() call');
    assert.equal(ra.handle.nativeId, nativeId);
  } finally {
    rig.adapters.antigravity.gate = null;
    await rig.cleanup();
  }
});

test('streamed speed stays visible across tool calls, counts thought deltas, and persists turn_avg on turn end', async () => {
  const rig = makeRig();
  try {
    const orch = rig.boot();
    const { taskId } = await firstTurn(rig, orch, 'codex');
    const { handle } = await nextTurn(rig, orch, 'codex', taskId, '测速');
    const { codex } = rig.adapters;
    codex.emitNorm({
      sessionId: handle.sessionId,
      backend: 'codex',
      turnId: null,
      at: codex.clock,
      type: 'thought_delta',
      messageId: null,
      text: '先思考方案',
    });
    codex.clock += 300;
    codex.emitNorm({
      sessionId: handle.sessionId,
      backend: 'codex',
      turnId: null,
      at: codex.clock,
      type: 'thought_delta',
      messageId: null,
      text: '继续分析边界',
    });
    assert.equal(rig.store.runtime.getSession(handle.sessionId)?.rate?.basis, 'live');

    // 工具执行期间不闪烁清零，保持上一刻速率
    codex.tool(handle, 'tool', 'in_progress');
    assert.equal(rig.store.runtime.getSession(handle.sessionId)?.rate?.basis, 'live');
    codex.tool(handle, 'tool', 'completed');
    codex.clock += 300;
    codex.text(handle, 'resumed');
    codex.clock += 300;
    codex.text(handle, 'more output');
    assert.equal(rig.store.runtime.getSession(handle.sessionId)?.rate?.basis, 'live');

    // 回合结束后持久化为 turn_avg（不再清空为 unknown）
    codex.finish(handle);
    const ended = rig.store.runtime.getSession(handle.sessionId)?.rate;
    assert.equal(ended?.basis, 'turn_avg');
    assert.ok((ended?.tokensPerSecond ?? 0) > 0);
  } finally {
    await rig.cleanup();
  }
});

test('context_reset persists across failed open + retry and across restart: never resumes pre-reset nativeId', async () => {
  const rig = makeRig();
  try {
    const orch = rig.boot();
    const { taskId, leadId, nativeId } = await firstTurn(rig, orch, 'claude-code');
    const adapter = rig.adapters['claude-code'];

    // Explicitly reset seat context
    await orch.resetSeatSession(taskId, leadId);
    await new Promise((r) => setTimeout(r, 5));

    // Next open transiently fails (consumes in-memory freshSessionPending)
    const origOpen = adapter.open.bind(adapter);
    let failOnce = true;
    adapter.open = async (opts) => {
      if (failOnce) {
        failOnce = false;
        adapter.opens.push(opts);
        throw new Error('transient auth failure after reset');
      }
      return origOpen(opts);
    };

    const opensBefore = adapter.opens.length;
    orch.sendMessage({ taskId, text: '重置后首条消息', mentions: [], focusSeatId: null, clientMessageId: 'reset-fail-1' });
    await waitFor(() => rig.store.tasks.getSeat(taskId, leadId)?.runtime === 'failed', 'seat failed after open error');

    // Retry in-process must STILL pass resumeNativeId=null (persisted context_reset truncates pre-reset nativeId!)
    await orch.retrySeat(taskId, leadId);
    await waitFor(() => adapter.sent.length === 2, 'retried turn sent');
    const postResetOpens = adapter.opens.slice(opensBefore);
    assert.deepEqual(
      postResetOpens.map((o) => o.resumeNativeId),
      [null, null],
      'both failed post-reset open and retry open must pass resumeNativeId=null',
    );
    assert.notEqual(adapter.sent[1]!.handle.nativeId, nativeId);
    assert.equal(adapter.sent[1]!.input.text.includes('摘要接力包'), false, 'retry after reset must not relay pre-reset summary');
    adapter.finish(adapter.sent[1]!.handle, 'end_turn');
    await waitFor(() => rig.store.tasks.getSeat(taskId, leadId)?.runtime === 'idle', 'retried turn idle');

    // Now test the exact same flow ACROSS A SIMULATED PROCESS RESTART (fresh Coordinator + reconcileOnStartup)
    const preRestartNativeId = adapter.sent[1]!.handle.nativeId;
    await orch.resetSeatSession(taskId, leadId);
    await new Promise((r) => setTimeout(r, 5));

    failOnce = true;
    const opensBeforeRestartCase = adapter.opens.length;
    orch.sendMessage({ taskId, text: '跨重启重置后首条消息', mentions: [], focusSeatId: null, clientMessageId: 'reset-fail-restart-2' });
    await waitFor(() => rig.store.tasks.getSeat(taskId, leadId)?.runtime === 'failed', 'seat failed before restart');

    // Boot a brand-new Coordinator on the same shared SQLite Store (in-memory freshSessionPending is empty!)
    await orch.shutdown();
    const restarted = rig.boot();
    await restarted.reconcileOnStartup();
    await restarted.retrySeat(taskId, leadId);
    await waitFor(() => adapter.sent.length === 3, 'restarted retry turn sent');

    const restartOpens = adapter.opens.slice(opensBeforeRestartCase);
    assert.deepEqual(
      restartOpens.map((o) => o.resumeNativeId),
      [null, null],
      'failed open before restart and retry open after restart must both pass resumeNativeId=null',
    );
    assert.notEqual(adapter.sent[2]!.handle.nativeId, preRestartNativeId);
    assert.equal(adapter.sent[2]!.input.text.includes('摘要接力包'), false, 'restarted retry after reset must not relay pre-reset summary');
  } finally {
    await rig.cleanup();
  }
});
