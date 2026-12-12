import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Seat } from '@swarmide/shared';
import { resolveSeatToolProfile, toolsForSeat } from '../src/mcp/tools';
import { listFiles } from '../src/util/list-files';
import { hireSeats, newTask, useEnv } from './helpers/flow';

function fixture(t: test.TestContext): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swm-list-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const f of ['a.txt', 'src/index.ts', 'src/lib/deep/x.js', 'node_modules/pkg/index.js', 'secret/key.pem']) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), '');
  }
  fs.symlinkSync(path.join(root, 'secret'), path.join(root, 'alias'));
  return root;
}

const base = { denyRead: [] as string[], home: os.homedir() };

test('listFiles: breadth-first tree, depth bound, opaque dirs not descended, symlinks not followed', (t) => {
  const root = fixture(t);
  const r = listFiles({ ...base, path: root, base: null });
  assert.equal(r.root, root);
  assert.deepEqual(r.entries, ['a.txt', 'alias@', 'node_modules/', 'secret/', 'src/', 'secret/key.pem', 'src/index.ts', 'src/lib/']);
  assert.equal(r.truncated, false);
  assert.ok(
    listFiles({ ...base, path: 'src', depth: 4, base: root }).entries.includes('lib/deep/x.js'),
    'relative path resolves against base',
  );
  assert.deepEqual(listFiles({ ...base, path: root, depth: 1, base: null, maxEntries: 2 }), {
    root,
    entries: ['a.txt', 'alias@'],
    truncated: true,
  });
});

test('listFiles: honours the read-deny list and rejects unusable paths', (t) => {
  const root = fixture(t);
  const deny = { ...base, denyRead: [path.join(root, 'secret')] };
  assert.ok(!listFiles({ ...deny, path: root, base: null }).entries.some((e) => e.startsWith('secret')));
  assert.throws(() => listFiles({ ...deny, path: path.join(root, 'secret'), base: null }), /受保护/);
  assert.throws(
    () => listFiles({ ...deny, path: path.join(root, 'alias'), base: null }),
    /受保护/,
    'a symlink into a denied path is denied',
  );
  assert.throws(() => listFiles({ ...base, path: 'src', base: null }), /绝对路径/);
  assert.throws(() => listFiles({ ...base, path: path.join(root, 'nope'), base: null }), /不存在/);
  assert.throws(() => listFiles({ ...base, path: path.join(root, 'a.txt'), base: null }), /不是目录/);
});

test('list_files is visible only to seats whose CLI cannot list directories', () => {
  const seat = (over: Partial<Seat>) => ({
    id: 's' as Seat['id'],
    role: 'member' as const,
    access: 'read' as const,
    checks: [],
    permission: 'read_only' as const,
    model: { backend: 'antigravity' as const, modelId: 'm', effort: null },
    ...over,
  });
  const has = (s: Parameters<typeof resolveSeatToolProfile>[0]) =>
    toolsForSeat(resolveSeatToolProfile(s, [])).some((t) => t.name === 'list_files');
  assert.equal(has(seat({})), true, 'read-only antigravity member');
  assert.equal(has(seat({ role: 'lead', access: 'write' })), true, 'read-only antigravity lead');
  assert.equal(has(seat({ access: 'write', permission: 'auto_edit' })), false, 'writable antigravity member runs commands');
  assert.equal(has(seat({ model: { backend: 'claude-code', modelId: 'm', effort: null } })), false, 'claude has Glob');
  assert.equal(has(seat({ model: { backend: 'codex', modelId: 'm', effort: null } })), false, 'codex has a sandboxed shell');
  assert.equal(
    toolsForSeat({ role: 'lead' }).some((t) => t.name === 'list_files'),
    false,
  );
});

test('list_files over MCP: an eligible seat lists, any other seat is refused', async (t) => {
  const env = useEnv(t);
  const root = fixture(t);
  const { taskId, leadId } = await newTask(env, 'claude-code');
  const [scout, coder] = await hireSeats(env.orch, taskId, leadId, [
    { handle: '侦查', access: 'read', backend: 'antigravity', modelId: 'm' },
    { handle: '实现', access: 'write', backend: 'antigravity', modelId: 'm' },
  ]);
  const listed = (await env.orch.handleMcpTool({ taskId, seatId: scout!.id, role: 'member' }, 'list_files', { path: root, depth: 1 })) as {
    entries: string[];
  };
  assert.ok(listed.entries.includes('src/'));
  await assert.rejects(env.orch.handleMcpTool({ taskId, seatId: coder!.id, role: 'member' }, 'list_files', { path: root }), /仅供/);
  await assert.rejects(env.orch.handleMcpTool({ taskId, seatId: leadId, role: 'lead' }, 'list_files', { path: root }), /仅供/);
});
