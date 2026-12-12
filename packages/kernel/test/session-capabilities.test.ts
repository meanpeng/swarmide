import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import type { AbsPath, BackendKind, BoardSeq, QuotaSnapshot, SlashCommandItem } from '@swarmide/shared';
import { waitFor, withFakeCapabilities } from './helpers/adapters';
import { send, useEnv } from './helpers/flow';

const quota = (backend: BackendKind, fetchedAt: number): QuotaSnapshot => ({
  backend,
  fetchedAt,
  group: null,
  plan: null,
  windows: [],
  provenance: 'reported',
});

test('quota refresh reads a shared source once, applies adapter policy, and retains cached data on failure', async (t) => {
  const { agy, claude, codex, orch } = useEnv(t);
  const codexSupplemental = quota('codex', 20);
  const claudeNative = quota('claude-code', 30);
  let sourceReads = 0;
  withFakeCapabilities(agy, {
    supplementalQuotaSource: {
      backends: ['codex', 'claude-code'],
      async read() {
        sourceReads++;
        return { codex: [codexSupplemental], 'claude-code': [quota('claude-code', 10)] };
      },
    },
  });
  withFakeCapabilities(codex, {
    async refreshQuota(extra) {
      return [...extra];
    },
  });
  withFakeCapabilities(claude, {
    async refreshQuota(extra) {
      assert.equal(extra[0]?.fetchedAt, 10);
      return [claudeNative];
    },
  });
  assert.deepEqual(await orch.sessions.refreshQuota('antigravity'), []);
  assert.equal(sourceReads, 0);
  assert.deepEqual(await orch.sessions.refreshQuota(), [claudeNative, codexSupplemental]);
  assert.equal(sourceReads, 1);
  withFakeCapabilities(claude, {
    async refreshQuota() {
      throw new Error('offline');
    },
  });
  assert.deepEqual(await orch.sessions.refreshQuota('claude-code'), [claudeNative]);
});

test('slash command discovery forwards the project directory and preserves builtin priority', (t) => {
  const { claude, codex, orch } = useEnv(t);
  const projectDir = '/fake/project' as AbsPath;
  const command = (name: string, description: string): SlashCommandItem => ({ name, description, source: 'claude', action: 'prompt' });
  withFakeCapabilities(claude, { listSlashCommands: () => [command('format', 'Claude format')] });
  withFakeCapabilities(codex, {
    listSlashCommands: (dir) => {
      assert.equal(dir, projectDir);
      return [command('compact', 'shadowed'), command('format', 'Codex format'), command('recheck', 'Codex recheck')];
    },
  });
  assert.equal(orch.sessions.listSlashCommands(projectDir).find((entry) => entry.name === 'format')?.description, 'Claude format');
  const codexCommands = orch.sessions.listSlashCommands(projectDir, 'codex');
  assert.equal(codexCommands.find((entry) => entry.name === 'compact')?.source, 'builtin');
  assert.equal(codexCommands.find((entry) => entry.name === 'format')?.description, 'Codex format');
  assert.equal(codexCommands.at(-1)?.name, 'recheck');
});

test('sandbox support and session reuse follow adapter configuration', async (t) => {
  const env = useEnv(t);
  let revision = 'initial';
  withFakeCapabilities(env.codex, {
    supportsNativeSandbox: () => true,
    sessionConfigFingerprint: () => revision,
  });
  const { task } = await env.orch.createTask({
    projectDir: null,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  assert.equal(env.orch.sessions.getPermissionSettings().sandboxAvailable.codex, true);
  send(env, task.id, '第一次', 'first');
  await waitFor(() => env.codex.sent.length === 1, 'first turn');
  const first = env.codex.sent[0]!.handle;
  assert.equal(env.codex.opened[0]!.opts.sandbox, true);
  env.codex.finish(first);

  send(env, task.id, '第二次', 'second');
  await waitFor(() => env.codex.sent.length === 2, 'second turn');
  assert.equal(env.codex.sent[1]!.handle, first);
  env.codex.finish(first);

  revision = 'changed';
  send(env, task.id, '第三次', 'third');
  await waitFor(() => env.codex.sent.length === 3, 'third turn');
  assert.notEqual(env.codex.sent[2]!.handle.sessionId, first.sessionId);
  assert.equal(env.codex.opened[1]!.opts.resumeNativeId, first.nativeId);
  assert.equal(env.store.runtime.getSession(first.sessionId)?.state, 'closed');
});

test('pausing during experience recall cancels the prepared turn before adapter.send', async (t) => {
  const env = useEnv(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-paused-recall-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { task } = await env.orch.createTask({
    projectDir: dir as AbsPath,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'full_access',
  });
  const ask = (await env.orch.handleMcpTool({ taskId: task.id, seatId: task.leadSeatId, role: 'lead' }, 'ask_user', {
    questions: [{ question: '继续执行吗？', options: ['继续'] }],
  })) as { seq: BoardSeq };
  let entered = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.mock.method(env.orch.experience, 'recallForTurn', async () => {
    entered = true;
    await held;
    return null;
  });
  send(env, task.id, '等待经验召回', 'hold-recall');
  await waitFor(() => entered, 'experience recall entered');
  try {
    assert.equal((await env.orch.cancelAskUser({ taskId: task.id, gateSeq: ask.seq })).taskStatus, 'paused');
  } finally {
    release();
  }
  await setImmediate();
  assert.equal(env.claude.sent.length, 0);
  assert.equal(env.store.tasks.getSeat(task.id, task.leadSeatId)?.runtime, 'idle');
  assert.ok(env.store.board.deliveriesFor(task.id, task.leadSeatId, ['pending']).length > 0);
});
