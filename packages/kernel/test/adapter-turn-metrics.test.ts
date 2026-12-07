import assert from 'node:assert/strict';
import test from 'node:test';
import type { TokenTotals } from '@swarmide/shared';
import { waitFor, withFakeCapabilities } from './helpers/adapters';
import { newTask, send, useEnv } from './helpers/flow';

const totals: TokenTotals = { inputTokens: 100, cachedInputTokens: 25, cacheWriteTokens: 5, outputTokens: 10, reasoningTokens: null };

test('turn duration provenance and input-cache updates follow adapter capabilities', async (t) => {
  const env = useEnv(t);
  withFakeCapabilities(env.codex, { turnMetrics: { durationReported: true, inputCacheSource: 'turn_end' } });
  withFakeCapabilities(env.claude, { turnMetrics: { durationReported: false, inputCacheSource: 'usage' } });

  for (const adapter of [env.codex, env.claude]) {
    const { taskId } = await newTask(env, adapter.backend);
    send(env, taskId, '计算回合指标', 'metrics');
    await waitFor(() => adapter.sent.length === 1, 'turn sent');
    const { handle } = adapter.sent[0]!;
    adapter.finish(handle, 'end_turn', totals);
    const session = env.store.runtime.getSession(handle.sessionId);
    assert.deepEqual(session?.inputCache, adapter === env.codex ? { inputTokens: 100, cachedInputTokens: 25 } : null);
    assert.equal(session?.rate?.provenance, adapter === env.codex ? 'reported' : 'estimated');
  }
});
