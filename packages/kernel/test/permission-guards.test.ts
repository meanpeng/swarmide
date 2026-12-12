/**
 * Defensive permission guards (docs/ORCHESTRATION_REBUILD.md §8): rows written before the member rule are clamped,
 * and native approval requests are classified so the kernel can settle them without the user.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApprovalRaw } from '../src/adapters/approval-raw';
import { webToolHost } from '../src/adapters/claude-launch';
import { codexApprovalRaw } from '../src/adapters/codex-sandbox';
import { emptyCharter } from '../src/db/store';
import { effectiveSeatPermission } from '../src/orchestrator/context';
import { evaluatePolicy } from '../src/orchestrator/policy';
import { waitFor } from './helpers/adapters';
import { hireSeats, newTask, send, useEnv } from './helpers/flow';
import { databaseForTest } from './helpers/kernel';

test('effective permission: a member is auto_edit or read_only whatever its row says; the lead keeps its profile', () => {
  for (const permission of ['ask', 'full_access', 'auto_edit'] as const) {
    assert.equal(effectiveSeatPermission({ role: 'member', access: 'write', permission }), 'auto_edit', permission);
    assert.equal(effectiveSeatPermission({ role: 'member', access: 'read', permission }), 'read_only', permission);
  }
  assert.equal(effectiveSeatPermission({ role: 'lead', access: 'write', permission: 'full_access' }), 'full_access');
  assert.equal(effectiveSeatPermission({ role: 'lead', access: 'write', permission: 'ask' }), 'ask');
});

test('a member row stored as full_access still opens its session as auto_edit', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [dev] = await hireSeats(env.orch, taskId, leadId, [{ handle: '成员', access: 'write', backend: 'antigravity', modelId: 'm' }]);
  databaseForTest(env.store).run("UPDATE seats SET permission = 'full_access' WHERE id = ?", dev!.id);

  send(env, taskId, '开工', 'perm-1', { focusSeatId: dev!.id });
  await waitFor(() => env.agy.opened.length === 1, 'member opened');
  assert.equal(
    env.agy.opened[0]!.opts.permission,
    'auto_edit',
    'the session permission is derived from role and access, not the stored row',
  );
  assert.equal(env.agy.opened[0]!.opts.unattended, false);
});

test('native classification: Codex network prompts and on-request escapes; Claude web tools', () => {
  const method = 'item/commandExecution/requestApproval';
  const net = codexApprovalRaw(
    method,
    'command',
    { command: 'curl x', networkApprovalContext: { host: 'registry.npmjs.org', protocol: 'https' } },
    'auto_edit',
  );
  assert.equal(net.networkHost, 'registry.npmjs.org');
  assert.equal(net.sandboxEscape, undefined);
  assert.equal(
    codexApprovalRaw(method, 'command', { command: 'npm i' }, 'auto_edit').sandboxEscape,
    true,
    'on-request asks only to leave the sandbox',
  );
  assert.equal(codexApprovalRaw(method, 'command', { command: 'npm i', kind: 'writeStdin' }, 'auto_edit').sandboxEscape, undefined);
  assert.equal(
    codexApprovalRaw(method, 'command', { command: 'npm i' }, 'ask').sandboxEscape,
    undefined,
    'the lead in ask mode is asked inside the sandbox',
  );
  assert.equal(codexApprovalRaw('item/fileChange/requestApproval', 'file_change', {}, 'auto_edit').sandboxEscape, undefined);

  assert.equal(webToolHost('WebFetch', { url: 'https://docs.example.com/a' }), 'docs.example.com');
  assert.equal(webToolHost('WebSearch', { query: 'x' }), 'web-search');
  assert.equal(webToolHost('WebFetch', { url: 'not a url' }), '');

  const base = {
    permission: 'auto_edit' as const,
    charter: emptyCharter(),
    writableRoot: '/wt',
    cwd: '/wt',
    command: null,
    paths: [] as string[],
  };
  const category = (raw: ApprovalRaw, command: string | null = null) => evaluatePolicy({ ...base, raw, command }).category;
  assert.equal(category(net, 'curl x'), 'network');
  assert.equal(category(codexApprovalRaw(method, 'command', { command: 'npm i' }, 'auto_edit'), 'npm i'), 'sandbox_escape');
  assert.equal(category({ tool: 'WebFetch', kind: 'other', swarmTool: false, input: {}, networkHost: 'docs.example.com' }), 'network');
  assert.equal(category({ tool: 'Bash', kind: 'command', swarmTool: false, input: {} }, 'git push origin main'), 'hard_gate');
  assert.equal(
    category({ tool: 'mcp__other__x', kind: 'mcp_tool', swarmTool: false, input: {} }),
    undefined,
    'unknown tools fall through to the default denial for members',
  );
});
