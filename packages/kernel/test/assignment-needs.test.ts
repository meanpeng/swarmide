/**
 * Assignment-scoped capability grants (docs/CAPABILITY_GRANTS.md): declared on `assign`, checked before dispatch,
 * carried by the author's sandbox while the assignment is open, and dropped once it closes.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { AssignmentId } from '@swarmide/shared';
import { buildClaudeSandboxSettings } from '../src/adapters/claude-sandbox';
import { codexPermissionProfileConfig } from '../src/adapters/codex-sandbox';
import { grantGapsFor, sessionPermissionFingerprint } from '../src/adapters/types';
import { parseAssignmentNeeds, seatGrants } from '../src/orchestrator/assignments/assignment-needs';
import { waitFor } from './helpers/adapters';
import { hireSeats, newTask, useEnv } from './helpers/flow';

test('needs: exact hosts only, normalised; empty needs mean nothing', () => {
  assert.deepEqual(parseAssignmentNeeds({ hosts: [' Example.COM ', 'example.com', 'api.minimaxi.com'], localServer: true }), {
    hosts: ['example.com', 'api.minimaxi.com'],
    localServer: true,
  });
  assert.equal(parseAssignmentNeeds({ hosts: [], localServer: false }), undefined);
  assert.equal(parseAssignmentNeeds(undefined), undefined);
  for (const bad of ['*.example.com', 'https://example.com', 'example.com:443', '10.0.0.1', 'localhost', 'example.com/path']) {
    assert.throws(() => parseAssignmentNeeds({ hosts: [bad] }), /只接受完整域名/, bad);
  }
  assert.throws(() => parseAssignmentNeeds({ hosts: Array.from({ length: 11 }, (_, i) => `h${i}.example.com`) }), /最多 10 个/);
  assert.throws(() => parseAssignmentNeeds(['example.com']), /needs 应为对象/);
});

test('backends: grants reach each sandbox in the probed form; nothing granted means nothing added', () => {
  const grants = { hosts: ['example.com'], localServer: true };
  const claude = buildClaudeSandboxSettings({ cwd: '/wt', tmpDir: '/tmp', grants }) as { sandbox: { network: Record<string, unknown> } };
  assert.deepEqual(claude.sandbox.network, { allowedDomains: ['example.com'], allowLocalBinding: true });
  assert.deepEqual((buildClaudeSandboxSettings({ cwd: '/wt', tmpDir: '/tmp' }) as typeof claude).sandbox.network, { allowedDomains: [] });

  const codex = codexPermissionProfileConfig('workspace', { grants });
  assert.equal(codex['features.network_proxy'], true, 'network without the proxy would be fully open');
  assert.deepEqual(codex['permissions.swarmide_workspace.network.domains'], { 'example.com': 'allow' });
  assert.equal(codex['permissions.swarmide_workspace.network.allow_local_binding'], true);
  assert.equal(codex['permissions.swarmide_workspace.network.enabled'], true);
  for (const cfg of [codexPermissionProfileConfig('workspace'), codexPermissionProfileConfig('read-only', { grants })]) {
    assert.ok(!Object.keys(cfg).some((k) => k.includes('network')), 'no grant, no network keys; read-only never gets any');
  }

  assert.deepEqual(grantGapsFor('claude-code', grants), []);
  assert.deepEqual(grantGapsFor('codex', grants), []);
  assert.equal(grantGapsFor('antigravity', grants).length, 1, 'antigravity cannot filter hosts');
  assert.deepEqual(grantGapsFor('antigravity', { localServer: true }), [], 'antigravity binds locally by default');

  const base = { permission: 'auto_edit' as const, unattended: false };
  assert.notEqual(
    sessionPermissionFingerprint({ ...base, grants }),
    sessionPermissionFingerprint(base),
    'a grant change reopens the session',
  );
  assert.equal(sessionPermissionFingerprint({ ...base, grants: { hosts: [], localServer: false } }), sessionPermissionFingerprint(base));
});

test('assign: grants open with the author session, are refused up front when unsatisfiable, and end with the work', async (t) => {
  const env = useEnv(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [coder, agyCoder] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '实现', access: 'write', backend: 'codex', modelId: 'm' },
    { handle: '前端', access: 'write', backend: 'antigravity', modelId: 'm' },
    { handle: '旁观', access: 'read', backend: 'codex', modelId: 'm' },
  ]);
  const assign = (seatHandle: string, needs: unknown) =>
    env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'assign', {
      title: '渲染',
      seatHandle,
      brief: '起本地服务截帧',
      needs,
    }) as Promise<{ assignmentId: AssignmentId }>;

  await assert.rejects(assign('前端', { hosts: ['example.com'] }), /无法为 @前端 授予所需能力：Antigravity.*改派/);
  await assert.rejects(assign('旁观', { localServer: true }), /@旁观 不是可写成员/);
  assert.equal(env.store.workflow.assignmentsOf(taskId).length, 0, 'a refused dispatch leaves nothing behind');

  const { assignmentId } = await assign('实现', { hosts: ['example.com'], localServer: true });
  const ev = env.store.execution.kernelEventsOfType(taskId, 'assign').at(-1)!;
  assert.deepEqual(ev.payload.needs, { hosts: ['example.com'], localServer: true });
  assert.match(env.store.board.getEvent(taskId, ev.seq as never)!.body, /沙箱已授予：联网 example\.com；本机起服务/);
  await waitFor(() => env.codex.opened.some((o) => o.opts.grants), 'author session opened with grants');
  assert.deepEqual(env.codex.opened.find((o) => o.opts.grants)!.opts.grants, { hosts: ['example.com'], localServer: true });

  await assign('前端', { localServer: true });
  assert.deepEqual(seatGrants(env.store, taskId, agyCoder!.id), { hosts: [], localServer: true });

  await waitFor(() => env.codex.sent.length > 0, 'author turn');
  env.codex.finish(env.codex.sent.at(-1)!.handle);
  await waitFor(() => env.store.tasks.getSeat(taskId, coder!.id)?.runtime === 'idle', 'author idle');
  await env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'cancel_assignment', { assignmentId, reason: '换方案' });
  assert.equal(seatGrants(env.store, taskId, coder!.id), undefined, 'grants end with the assignment');
});
