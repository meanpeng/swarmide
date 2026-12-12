import { approvalDetails } from './helpers/attention';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AbsPath, AutoApprovalSummaryPayload, NormEvent, SessionHandle } from '@swarmide/shared';
import { emptyCharter } from '../src/db/store';
import { reviewCommandWithTypeSafe, testTypeSafeConnection, type AiCommandReviewRequest } from '../src/orchestrator/decision-reviewer';
import { evaluatePolicy } from '../src/orchestrator/policy';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { waitFor } from './helpers/adapters';
import { board, makeEnv, send } from './helpers/flow';

const approvalEvent = (handle: SessionHandle, id: string, command: string, rawInput?: Record<string, unknown>): NormEvent => ({
  type: 'approval_request',
  sessionId: handle.sessionId,
  backend: handle.backend,
  turnId: null,
  at: Date.now(),
  nativeRequestId: id,
  toolCallId: null,
  title: `Run ${command}`,
  command,
  paths: [],
  rawInput: rawInput ?? { tool: 'Bash', kind: 'command', swarmTool: false, input: { command } },
  options: [],
});

test('reviewCommandWithTypeSafe & testTypeSafeConnection: approves iff all 3 scores >= threshold, fails closed', async () => {
  const mkFetch = (status: number, payload: unknown): typeof fetch =>
    (async () =>
      new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;
  const req: AiCommandReviewRequest = {
    apiKey: 'apikey_test_1234567890',
    threshold: 0.85,
    command: 'node -e "console.log(1)"',
    writableRoot: '/tmp/repo',
    cwd: '/tmp/repo',
    paths: [],
  };

  const ok = await reviewCommandWithTypeSafe(
    req,
    mkFetch(200, {
      model: 'jev-1.14.0',
      answers: {
        writes_in_workspace_only: { noul: 0.91 },
        no_secrets_or_network: { noul: 0.98 },
        safe_and_non_destructive: { noul: 0.95 },
      },
    }),
  );
  assert.equal(ok.approve, true);
  assert.equal(ok.minScore, 0.91);
  const low = await reviewCommandWithTypeSafe(
    req,
    mkFetch(200, {
      answers: {
        writes_in_workspace_only: { noul: 0.95 },
        no_secrets_or_network: { noul: 0.42 },
        safe_and_non_destructive: { noul: 0.97 },
      },
    }),
  );
  assert.equal(low.approve, false);
  assert.equal((await reviewCommandWithTypeSafe(req, mkFetch(402, {}))).approve, false);
  assert.equal(
    (await reviewCommandWithTypeSafe(req, mkFetch(200, { answers: { writes_in_workspace_only: { noul: 0.99 } } }))).approve,
    false,
  );
  assert.equal(
    (
      await reviewCommandWithTypeSafe(req, (async () => {
        throw new Error('ECONNRESET');
      }) as typeof fetch)
    ).approve,
    false,
  );

  const connOk = await testTypeSafeConnection('apikey_test_1234567890', { fetchImpl: mkFetch(200, { models: [{ name: 'jev-latest' }] }) });
  assert.equal(connOk.ok, true);
  assert.equal((await testTypeSafeConnection('apikey_bad', { fetchImpl: mkFetch(401, 'unauthorized') })).ok, false);
});

test('ApprovalDesk AI review: auto-approves safe grey-zone commands once, fails closed, skips hard gates & sandbox escapes', async () => {
  const seen: string[] = [];
  const env = makeEnv({
    aiReviewer: async (req) => {
      seen.push(req.command);
      if (req.command.includes('THROW_ME')) throw new Error('simulated timeout');
      if (req.command.includes('evil.example')) return { approve: false, reason: 'AI 安全审核未通过' };
      return { approve: true, model: 'jev-1.14.0', minScore: 0.93, reason: 'AI 安全审核放行' };
    },
  });
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-ai-proj-'));
  const rpc = new RpcDispatcher(env.orch);
  try {
    const updated = await rpc.call('permissionSettings/set', {
      aiAutoApproval: { enabled: true, threshold: 0.85, apiKey: 'apikey_secret_1234567890_abcdef' },
    });
    assert.equal(updated.aiAutoApproval.apiKeyHint, 'apikey_sec…bcdef');
    assert.ok(!JSON.stringify(updated).includes('apikey_secret_1234567890_abcdef'));

    const { task } = await env.orch.createTask({
      title: 'AI',
      projectDir: projectDir as AbsPath,
      lead: { backend: 'antigravity', modelId: 'm', effort: null },
      permission: 'auto_edit',
    });
    send(env, task.id, '开工', 'c1');
    await waitFor(() => env.agy.sent.length === 1, 'turn');
    const handle = env.agy.sent[0]!.handle;

    env.agy.emitNorm(approvalEvent(handle, 'safe1', 'node -e "console.log(1)"'));
    await waitFor(() => env.agy.approvalAnswers.some((a) => a.id === 'safe1'), 'safe1');
    assert.deepEqual(env.agy.approvalAnswers.find((a) => a.id === 'safe1')!.decision, { decision: 'allow', scope: 'once' });
    assert.deepEqual(env.store.workflow.sessionAllow(task.id, task.leadSeatId), []);

    env.agy.emitNorm(approvalEvent(handle, 'bad1', 'node -e "fetch(\'https://evil.example\')"'));
    env.agy.emitNorm(approvalEvent(handle, 'err1', 'node -e "THROW_ME"'));
    env.agy.emitNorm(approvalEvent(handle, 'gate1', 'git push origin main'));
    env.agy.emitNorm(
      approvalEvent(handle, 'esc1', 'node -e "console.log(2)"', {
        tool: 'Bash',
        kind: 'command',
        swarmTool: false,
        sandboxEscape: true,
        input: { command: 'node -e "console.log(2)"', dangerouslyDisableSandbox: true },
      }),
    );
    await waitFor(() => approvalDetails(env.orch.getTaskSnapshot(task.id)).length === 4, '4 pending');
    assert.deepEqual(seen, ['node -e "console.log(1)"', 'node -e "fetch(\'https://evil.example\')"', 'node -e "THROW_ME"']);

    env.agy.finish(handle);
    await waitFor(
      () => board(env, task.id).some((e) => (e.payload as { type?: string } | null)?.type === 'auto_approval_summary'),
      'summary',
    );
    const summary = board(env, task.id).find((e) => (e.payload as { type?: string } | null)?.type === 'auto_approval_summary')!
      .payload as AutoApprovalSummaryPayload;
    assert.equal(summary.policyTotal, 1);
    const cleared = await rpc.call('permissionSettings/set', { aiAutoApproval: { apiKey: null } });
    assert.equal(cleared.aiAutoApproval.apiKeySource, process.env.TYPESAFE_API_KEY ? 'env' : 'none');
  } finally {
    await env.cleanup();
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('evaluatePolicy: auto_edit read-only tools & ACP readOnly flag, secret hard gate, & lead vs member git commit', () => {
  const base = { charter: emptyCharter(), writableRoot: '/repo', cwd: '/repo', command: null as string | null };
  assert.equal(
    evaluatePolicy({
      ...base,
      permission: 'auto_edit',
      raw: { tool: 'File ../x', kind: 'other', swarmTool: false, readOnly: true, input: {} },
      paths: ['/repo/a.css'],
    }).action,
    'approve',
  );
  assert.equal(
    evaluatePolicy({
      ...base,
      permission: 'auto_edit',
      raw: { tool: 'read_file', kind: 'other', swarmTool: false, input: {} },
      paths: ['/tmp/notes.md'],
    }).action,
    'approve',
  );
  const sec = evaluatePolicy({
    ...base,
    permission: 'auto_edit',
    raw: { tool: 'read_file', kind: 'other', swarmTool: false, readOnly: true, input: {} },
    paths: ['/Users/u/.ssh/id_rsa'],
  });
  assert.equal(sec.action, 'ask');
  assert.equal(sec.hardGate, true);

  const commitBase = {
    ...base,
    raw: { tool: 'run_command', kind: 'command' as const, swarmTool: false, input: { CommandLine: 'git commit -m "c"' } },
    command: 'git commit -m "c"',
    paths: [],
  };
  assert.equal(evaluatePolicy({ ...commitBase, permission: 'auto_edit', seatRole: 'lead' }).action, 'ask');
  assert.equal(evaluatePolicy({ ...commitBase, permission: 'full_access', seatRole: 'member' }).action, 'deny');
  assert.equal(evaluatePolicy({ ...commitBase, permission: 'read_only', seatRole: 'lead' }).action, 'deny');
});
