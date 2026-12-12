import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { payloadBudgetFor, payloadBytes, type MergePreviewResult, type ReviewCheckResult } from '@swarmide/shared';
import { gitOrThrow } from '../src/worktree/git';
import { makeEnv, newTask, useEnv } from './helpers/flow';

test('configured merge checks verify the combined commit and expire when the target advances', async (t) => {
  const env = makeEnv();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-integration-check-'));
  t.after(async () => {
    await env.cleanup();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const git = (cwd: string, args: string[]) => gitOrThrow(cwd, args);
  const head = async (cwd: string) => (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  const write = (cwd: string, file: string, text: string) => fs.writeFileSync(path.join(cwd, file), text);
  const commit = async (cwd: string) => {
    await git(cwd, ['add', '-A']);
    await git(cwd, ['commit', '-m', 'test change']);
  };
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', 'Test']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  write(repo, 'package.json', JSON.stringify({ scripts: { test: 'node check.cjs' } }));
  write(
    repo,
    'check.cjs',
    [
      "const fs = require('node:fs');",
      "const assert = require('node:assert/strict');",
      "assert.equal(fs.readFileSync('feature.txt', 'utf8'), 'feature ready');",
      "assert.equal(fs.readFileSync('target.txt', 'utf8'), 'target ready');",
      "console.log('both revisions checked');",
    ].join('\n'),
  );
  write(repo, 'feature.txt', 'initial feature');
  await commit(repo);

  const { task } = await env.orch.createTask({
    title: '集成检查',
    projectDir: repo,
    lead: { backend: 'codex', modelId: 'm', effort: null },
    permission: 'ask',
  });
  const lead = { taskId: task.id, seatId: task.leadSeatId, role: 'lead' as const };
  const setContract = (args: Record<string, unknown>) =>
    env.orch.handleMcpTool(lead, 'set_task_contract', { doneCriteria: ['功能可用'], ...args });
  await assert.rejects(setContract({ deliveryChecks: ['test && echo nope'] }), /检查脚本名/);
  await setContract({ deliveryChecks: ['test'] });
  await setContract({});
  const integration = (await env.worktrees.ensureIntegration(task.id))!;
  write(integration.path, 'feature.txt', 'feature ready');
  await commit(integration.path);
  write(repo, 'target.txt', 'target broken');
  await commit(repo);

  const preview = () => env.orch.mergePreview(task.id);
  const apply = (candidate: MergePreviewResult) => env.orch.mergeApply(task.id, candidate.targetHead, candidate.candidateSha);
  const check = async (candidate: MergePreviewResult) => {
    const events = new EventTarget();
    const off = env.orch.onEvent((event) => {
      if (event === 'merge/checkUpdated') events.dispatchEvent(new Event('finished'));
    });
    const finished = once(events, 'finished', { signal: AbortSignal.timeout(20_000) });
    try {
      assert.deepEqual(env.orch.mergeCheck(task.id, candidate.targetHead, candidate.candidateSha), { status: 'running' });
      assert.deepEqual(env.orch.mergeCheck(task.id, candidate.targetHead, candidate.candidateSha), { status: 'running' });
      await finished;
      return await preview();
    } finally {
      off();
    }
  };

  const initial = await preview();
  assert.equal(initial.verification?.status, 'pending');
  await assert.rejects(apply(initial), /请先通过/);

  const failed = await check(initial);
  assert.equal(failed.verification?.status, 'failed');
  assert.notEqual(failed.candidateSha, initial.candidateSha);
  assert.equal(await head(repo), initial.targetHead);
  if (process.platform !== 'darwin') {
    assert.equal(failed.verification?.results[0]?.status, 'unavailable');
    return;
  }
  assert.equal(failed.verification?.results[0]?.status, 'failed', failed.verification?.results[0]?.output);
  await assert.rejects(apply(failed), /请先通过/);

  write(repo, 'target.txt', 'target ready');
  await commit(repo);
  assert.equal((await preview()).verification?.status, 'pending');
  const passed = await check(await preview());
  assert.equal(passed.verification?.status, 'passed', passed.verification?.results[0]?.output);
  assert.match(passed.verification!.results[0]!.output, /both revisions checked/);

  write(repo, 'other.txt', 'target advances again');
  await commit(repo);
  assert.equal((await apply(passed)).status, 'stale');
  await assert.rejects(apply(await preview()), /请先通过/);
  const refreshed = await check(await preview());
  assert.equal(refreshed.verification?.status, 'passed');
  assert.equal((await apply(refreshed)).status, 'merged');
  assert.equal(await head(repo), refreshed.candidateSha);
});

test('removeDirTree removes directories containing nested Electron .asar files without ASAR deadlock', async () => {
  const { removeDirTree } = await import('../src/orchestrator/checks/review-check-runner');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-asar-rm-'));
  const asarDir = path.join(root, 'repo', 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'Resources');
  fs.mkdirSync(asarDir, { recursive: true });
  fs.writeFileSync(path.join(asarDir, 'default_app.asar'), Buffer.from('ASAR-DUMMY'));
  fs.symlinkSync('default_app.asar', path.join(asarDir, 'link.asar'));
  await removeDirTree(root);
  assert.equal(fs.existsSync(root), false);
});

test('large integration check excerpts preserve every status and persist a usable receipt', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'codex');
  const scripts = Array.from({ length: 8 }, (_, i) => `check:${i}`);
  await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'set_task_contract', {
    doneCriteria: ['核对检查结果'],
    deliveryChecks: scripts,
  });
  const targetHead = 'a'.repeat(40),
    candidateSha = 'b'.repeat(40);
  const log = ('🧪' + String.fromCharCode(0, 9, 10, 34, 92)).repeat(10_000) + 'end of check output';
  t.mock.method(env.worktrees, 'prepareMergeCheck', async () => {
    throw new Error(log);
  });
  const task = env.store.tasks.getTask(taskId)!;
  const events = new EventTarget();
  const unsubscribe = env.orch.onEvent((event) => {
    if (event === 'merge/checkUpdated') events.dispatchEvent(new Event('complete'));
  });
  t.after(unsubscribe);
  const finished = once(events, 'complete', { signal: AbortSignal.timeout(4000) });
  env.orch.mergeCheck(taskId, targetHead, candidateSha);
  await finished;
  const event = env.store.board.lastSystemEvent(taskId, 'integration_check_result')!;
  assert.ok(event);
  assert.ok(payloadBytes(event.payload) <= payloadBudgetFor('system:integration_check_result'));
  const { results } = event.payload as { results: ReviewCheckResult[] };
  assert.deepEqual(
    results.map((result) => result.command),
    scripts.map((script) => `npm run ${script}`),
  );
  for (const result of results) {
    assert.equal(result.status, 'unavailable');
    assert.match(result.output, /^….*end of check output$/s);
    assert.doesNotMatch(result.output, /[\uD800-\uDFFF]/u);
  }
  assert.throws(() => env.orch.integrationChecks.requirePassed(task, targetHead, candidateSha), /请先通过/);
});
