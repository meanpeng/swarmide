import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { SessionOpenOptions } from '@swarmide/shared';
import { AgyAdapter } from '../src/adapters/agy';
import {
  AGY_DENY_COMMIT,
  AGY_DENY_PUSH,
  AGY_MCP_SCHEMA_DIR,
  AGY_READ_ONLY_DENY,
  AGY_SANDBOX_SETTINGS,
  AGY_SHARED_STORE,
  agyHomeProfile,
  agyWorktreeGitGrants,
  prepareAgyHome,
} from '../src/adapters/agy-home';
import { kernelProtectedPaths } from '../src/util/deny-read';
import { openOpts, replayRig } from './helpers/adapters';

const base = { member: true, sandbox: false, unattended: false, cwd: '/work/ws', userHome: '/Users/me', tmpDir: '/private/tmp' };

function tempRoot(): string {
  return realpathSync(mkdtempSync(path.join(os.tmpdir(), 'swarmide-agy-home-')));
}

/** `<root>/repo/.git` with a linked worktree `<root>/ws` whose metadata sits in `.git/worktrees/ws`. */
function linkedWorktree(root: string): { ws: string; common: string; gitDir: string } {
  const common = path.join(root, 'repo', '.git'),
    gitDir = path.join(common, 'worktrees', 'ws'),
    ws = path.join(root, 'ws');
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(ws);
  writeFileSync(path.join(ws, '.git'), `gitdir: ${gitDir}\n`);
  writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  return { ws, common, gitDir };
}

test('agy home profiles mirror the kernel: hard read-only, fixed member denials, nothing extra for leads', () => {
  const ro = agyHomeProfile({ ...base, permission: 'read_only' });
  assert.equal(ro.key, 'read-only');
  for (const rule of AGY_READ_ONLY_DENY) assert.ok(ro.deny.includes(rule), rule);
  assert.ok(ro.deny.includes('read_file(/Users/me/.ssh)'), 'credential folders are unreadable');
  const guardedRo = agyHomeProfile({ ...base, permission: 'read_only', protectedPaths: ['/data/kernel.sqlite', '/data/codex-home'] });
  assert.ok(
    guardedRo.deny.includes('read_file(/data/kernel.sqlite)') && guardedRo.deny.includes('read_file(/data/codex-home)'),
    'kernel data is unreadable',
  );
  const sandboxed = agyHomeProfile({ ...base, permission: 'auto_edit', sandbox: true, protectedPaths: ['/data/kernel.sqlite'] });
  assert.ok(sandboxed.deny.includes('read_file(/data/kernel.sqlite)'));
  assert.equal(ro.userMcp, false);

  assert.deepEqual(agyHomeProfile({ ...base, permission: 'ask' }).deny, [AGY_DENY_COMMIT]);
  const lead = agyHomeProfile({ ...base, permission: 'auto_edit', member: false });
  assert.deepEqual([lead.key, lead.deny, lead.userMcp], ['standard-lead', [], true]);

  assert.deepEqual(
    agyHomeProfile({ ...base, permission: 'full_access', unattended: true }).deny,
    [],
    'lead full access: the kernel approves everything',
  );
  const guarded = agyHomeProfile({ ...base, permission: 'full_access' });
  assert.deepEqual([guarded.key, guarded.deny], ['full-member-guarded', [AGY_DENY_COMMIT]]);
});

test('agy sandbox profile: commands sandboxed, workspace, tmp and worktree git metadata writable, commit/push denied', () => {
  const root = tempRoot();
  try {
    const { ws, common, gitDir } = linkedWorktree(root);
    assert.deepEqual(agyWorktreeGitGrants(ws), [
      `read_file(${common})`,
      `write_file(${gitDir})`,
      `write_file(${path.join(common, 'objects')})`,
    ]);
    assert.deepEqual(agyWorktreeGitGrants(path.join(root, 'repo')), [], 'a main checkout keeps .git inside the workspace');

    const p = agyHomeProfile({ ...base, permission: 'auto_edit', sandbox: true, cwd: ws, tmpDir: root });
    assert.deepEqual(p.settings, AGY_SANDBOX_SETTINGS);
    assert.ok(p.key.startsWith('sandbox-member-'));
    assert.deepEqual(p.allow.slice(0, 2), [`write_file(${ws})`, `write_file(${root})`]);
    assert.ok(p.allow.includes(`write_file(${gitDir})`));
    assert.ok(p.deny.includes(AGY_DENY_COMMIT) && p.deny.includes(AGY_DENY_PUSH));
    const other = agyHomeProfile({ ...base, permission: 'auto_edit', sandbox: true, cwd: path.join(root, 'repo'), tmpDir: root });
    assert.notEqual(other.key, p.key, 'seats with different grants never share a process');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('prepareAgyHome writes grants where agy enforces them, keeps agy state and never touches ~/.gemini', () => {
  const root = tempRoot();
  try {
    const userHome = path.join(root, 'me'),
      homes = path.join(root, 'homes');
    mkdirSync(path.join(userHome, '.gemini', 'config'), { recursive: true });
    writeFileSync(path.join(userHome, '.gemini', 'GEMINI.md'), 'my rules');
    writeFileSync(path.join(userHome, '.gemini', 'config', 'mcp_config.json'), '{"mcpServers":{}}');
    writeFileSync(
      path.join(userHome, '.gemini', 'config', 'config.json'),
      '{"userSettings":{"globalPermissionGrants":{"allow":["command(git commit)"]}}}',
    );

    const sandbox = {
      key: 'sandbox-lead-x',
      allow: ['write_file(/w)'],
      deny: [AGY_DENY_PUSH],
      settings: { ...AGY_SANDBOX_SETTINGS },
      userMcp: true,
    };
    const dir = prepareAgyHome(homes, sandbox, userHome);
    assert.equal(dir, path.join(homes, 'sandbox-lead-x'));
    assert.ok(existsSync(path.join(dir, 'config', '.migrated')));
    const cfg = JSON.parse(readFileSync(path.join(dir, 'config', 'config.json'), 'utf8'));
    assert.deepEqual(cfg.userSettings.globalPermissionGrants, { allow: ['write_file(/w)'], deny: [AGY_DENY_PUSH] });
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'antigravity-cli', 'settings.json'), 'utf8')), AGY_SANDBOX_SETTINGS);
    assert.equal(readFileSync(path.join(dir, 'GEMINI.md'), 'utf8'), 'my rules');
    assert.equal(readFileSync(path.join(dir, 'config', 'mcp_config.json'), 'utf8'), '{"mcpServers":{}}');

    // agy adds its own keys; a refresh with another profile replaces only what SwarmIDE owns.
    writeFileSync(path.join(dir, 'config', 'config.json'), JSON.stringify({ ...cfg, plugins: { swarm: { enabled: true } } }));
    writeFileSync(path.join(dir, 'antigravity-cli', 'settings.json'), JSON.stringify({ ...AGY_SANDBOX_SETTINGS, colorScheme: 'dark' }));
    prepareAgyHome(homes, { ...sandbox, allow: [], deny: [], settings: {} }, userHome);
    const after = JSON.parse(readFileSync(path.join(dir, 'config', 'config.json'), 'utf8'));
    assert.deepEqual(after.plugins, { swarm: { enabled: true } });
    assert.deepEqual(after.userSettings.globalPermissionGrants, { allow: [], deny: [] });
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'antigravity-cli', 'settings.json'), 'utf8')), { colorScheme: 'dark' });

    const member = prepareAgyHome(
      homes,
      { key: 'standard-member', allow: [], deny: [AGY_DENY_COMMIT], settings: {}, userMcp: false },
      userHome,
    );
    assert.equal(existsSync(path.join(member, 'config', 'mcp_config.json')), false, "members do not get the person's MCP servers");
    assert.equal(
      readFileSync(path.join(userHome, '.gemini', 'config', 'config.json'), 'utf8'),
      '{"userSettings":{"globalPermissionGrants":{"allow":["command(git commit)"]}}}',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy adapter with homes: one --gemini-dir per profile and native read-only / sandbox capabilities', async () => {
  const root = tempRoot();
  try {
    let next = 0;
    const synthetic = ({ method }: { method: string }) => (method === 'session/new' ? { sessionId: `native-${++next}` } : {});
    const rigs = [replayRig([], 'jsonrpc', { pid: 1, synthetic }), replayRig([], 'jsonrpc', { pid: 2, synthetic })];
    const spawned: string[][] = [];
    const adapter = new AgyAdapter(
      {
        ...rigs[0]!.deps,
        env: { PATH: '/usr/bin:/bin', HOME: path.join(root, 'me'), TMPDIR: root },
        spawn: (cmd, args, opts) => {
          spawned.push(args);
          return rigs[spawned.length - 1]!.deps.spawn(cmd, args, opts);
        },
      },
      { homeDirectory: path.join(root, 'homes') },
    );
    assert.equal(adapter.capabilities.readOnlyEnforcement, 'cli');
    assert.equal(adapter.capabilities.sandbox, process.platform === 'win32' ? 'none' : 'cli');

    const ro = await adapter.open(openOpts({ permission: 'read_only', trimUserExtensions: true }));
    const ro2 = await adapter.open(
      openOpts({ sessionId: 'es_ro2' as SessionOpenOptions['sessionId'], permission: 'read_only', trimUserExtensions: true }),
    );
    const member = await adapter.open(
      openOpts({ sessionId: 'es_member' as SessionOpenOptions['sessionId'], permission: 'auto_edit', trimUserExtensions: true }),
    );
    assert.equal(spawned.length, 2, 'same profile shares a process, another profile gets its own');
    assert.deepEqual(spawned[0], ['acp', '--stdio', '--process-per-session', '--gemini-dir', path.join(root, 'homes', 'read-only')]);
    assert.deepEqual(spawned[1], ['acp', '--stdio', '--process-per-session', '--gemini-dir', path.join(root, 'homes', 'standard-member')]);
    const grants = JSON.parse(readFileSync(path.join(root, 'homes', 'read-only', 'config', 'config.json'), 'utf8')).userSettings
      .globalPermissionGrants;
    assert.ok(grants.deny.includes('command(*)') && grants.deny.includes('write_file(*)'));
    await Promise.all([adapter.close(ro), adapter.close(ro2), adapter.close(member)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy homes share one conversation store, so a seat keeps its native session across profiles', () => {
  const root = tempRoot();
  try {
    const homes = path.join(root, 'homes'),
      userHome = path.join(root, 'me');
    // A home from before sharing: its own conversation already on disk.
    const legacy = path.join(homes, 'standard-member', 'antigravity-cli', 'conversations');
    mkdirSync(legacy, { recursive: true });
    writeFileSync(path.join(legacy, 'old.db'), 'old');
    const a = prepareAgyHome(homes, { key: 'standard-member', allow: [], deny: [], settings: {}, userMcp: false }, userHome);
    const b = prepareAgyHome(homes, { key: 'read-only', allow: [], deny: [...AGY_READ_ONLY_DENY], settings: {}, userMcp: false }, userHome);
    for (const name of AGY_SHARED_STORE) {
      assert.ok(lstatSync(path.join(a, 'antigravity-cli', name)).isSymbolicLink(), name);
      assert.equal(realpathSync(path.join(a, 'antigravity-cli', name)), realpathSync(path.join(b, 'antigravity-cli', name)));
    }
    assert.equal(
      readFileSync(path.join(b, 'antigravity-cli', 'conversations', 'old.db'), 'utf8'),
      'old',
      'existing conversations are folded in',
    );
    writeFileSync(path.join(b, 'antigravity-cli', 'conversations', 'new.db'), 'new');
    assert.equal(readFileSync(path.join(a, 'antigravity-cli', 'conversations', 'new.db'), 'utf8'), 'new');
    prepareAgyHome(homes, { key: 'read-only', allow: [], deny: [], settings: {}, userMcp: false }, userHome);
    assert.equal(readFileSync(path.join(b, 'antigravity-cli', 'conversations', 'new.db'), 'utf8'), 'new', 'refresh keeps the link');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy homes link only the swarm MCP schemas outside the read-denied homes, moving nothing out of a home', () => {
  const root = tempRoot();
  try {
    const data = path.join(root, 'data'),
      homes = path.join(data, 'agy-home'),
      userHome = path.join(root, 'me');
    const schemas = path.join(data, AGY_MCP_SCHEMA_DIR);
    // A home from before the link: agy's own swarm cache (plus a non-schema file) and another server's schemas.
    const mcp = path.join(homes, 'read-only', 'antigravity-cli', 'mcp');
    mkdirSync(path.join(mcp, 'swarm'), { recursive: true });
    mkdirSync(path.join(mcp, 'userprobe'), { recursive: true });
    writeFileSync(path.join(mcp, 'swarm', 'report_done.json'), 'OLD_SCHEMA');
    writeFileSync(path.join(mcp, 'swarm', 'notes.txt'), 'PRIVATE_NOTE');
    // The schema directory already holds a same-named file with other content: it must not be overwritten.
    mkdirSync(path.join(schemas, 'read-only', 'swarm'), { recursive: true });
    writeFileSync(path.join(schemas, 'read-only', 'swarm', 'report_done.json'), 'PUBLISHED');
    const profile = agyHomeProfile({
      permission: 'read_only',
      member: true,
      sandbox: false,
      unattended: false,
      cwd: root,
      userHome,
      tmpDir: root,
      protectedPaths: kernelProtectedPaths(data),
    });
    const dir = prepareAgyHome(homes, profile, userHome);
    const swarm = path.join(dir, 'antigravity-cli', 'mcp', 'swarm'),
      target = path.join(schemas, 'read-only', 'swarm');
    assert.ok(lstatSync(swarm).isSymbolicLink());
    assert.equal(realpathSync(swarm), realpathSync(target));
    assert.deepEqual(readdirSync(target), ['report_done.json'], 'nothing from the home is moved out');
    assert.equal(readFileSync(path.join(target, 'report_done.json'), 'utf8'), 'PUBLISHED');
    const aside = readdirSync(mcp).filter((n) => n.startsWith('.swarm-local-'));
    assert.equal(aside.length, 1, 'the old cache is renamed aside inside the private home');
    assert.equal(readFileSync(path.join(mcp, aside[0]!, 'report_done.json'), 'utf8'), 'OLD_SCHEMA');
    assert.equal(readFileSync(path.join(mcp, aside[0]!, 'notes.txt'), 'utf8'), 'PRIVATE_NOTE');
    assert.ok(lstatSync(path.join(mcp, 'userprobe')).isDirectory(), 'other MCP servers stay inside the home');
    const denied = profile.deny.filter((d) => d.startsWith('read_file(')).map((d) => d.slice('read_file('.length, -1));
    assert.ok(denied.includes(homes), 'the homes stay read-denied');
    assert.ok(!denied.some((d) => target === d || target.startsWith(`${d}/`)), 'the schema target is outside every denied path');
    prepareAgyHome(homes, profile, userHome);
    assert.equal(realpathSync(swarm), realpathSync(target), 'refresh keeps the link');
    assert.equal(readdirSync(mcp).filter((n) => n.startsWith('.swarm-local-')).length, 1, 'refresh moves nothing');

    // A foreign link is replaced (it is only a link); its target is left alone.
    const foreign = path.join(root, 'foreign');
    mkdirSync(foreign);
    writeFileSync(path.join(foreign, 'keep.txt'), 'keep');
    rmSync(swarm);
    symlinkSync(foreign, swarm);
    prepareAgyHome(homes, profile, userHome);
    assert.equal(realpathSync(swarm), realpathSync(target));
    assert.equal(readFileSync(path.join(foreign, 'keep.txt'), 'utf8'), 'keep');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('agy homes skip the schema link on an ownership doubt, and in every profile that loads user MCP', () => {
  const root = tempRoot();
  try {
    const data = path.join(root, 'data'),
      homes = path.join(data, 'agy-home'),
      userHome = path.join(root, 'me');
    const schemas = path.join(data, AGY_MCP_SCHEMA_DIR);
    // A symlink planted where the kernel's schema directory should be: no link to it.
    mkdirSync(path.join(schemas, 'read-only'), { recursive: true });
    const elsewhere = path.join(root, 'elsewhere');
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, path.join(schemas, 'read-only', 'swarm'));
    const ro = prepareAgyHome(homes, { key: 'read-only', allow: [], deny: [], settings: {}, userMcp: false }, userHome);
    assert.equal(existsSync(path.join(ro, 'antigravity-cli', 'mcp', 'swarm')), false);

    // Member profiles never load user MCP: all of them publish (the sandboxed one also denies the homes).
    const input = { member: true, unattended: false, cwd: root, userHome, tmpDir: root };
    for (const p of [
      agyHomeProfile({ ...input, permission: 'auto_edit', sandbox: true }),
      agyHomeProfile({ ...input, permission: 'full_access', sandbox: false }),
      agyHomeProfile({ ...input, permission: 'ask', sandbox: false }),
    ]) {
      assert.equal(p.userMcp, false, p.key);
      const dir = prepareAgyHome(homes, p, userHome);
      assert.equal(
        realpathSync(path.join(dir, 'antigravity-cli', 'mcp', 'swarm')),
        realpathSync(path.join(schemas, p.key, 'swarm')),
        p.key,
      );
    }

    // Lead profiles load the user's MCP config: no link, and their swarm cache is left exactly as it is.
    for (const permission of ['auto_edit', 'full_access', 'ask'] as const) {
      const lead = agyHomeProfile({ ...input, member: false, permission, sandbox: permission === 'auto_edit' });
      assert.equal(lead.userMcp, true, lead.key);
      const cache = path.join(homes, lead.key, 'antigravity-cli', 'mcp', 'swarm');
      mkdirSync(cache, { recursive: true });
      writeFileSync(path.join(cache, 'tool.json'), 'USER_SWARM');
      prepareAgyHome(homes, lead, userHome);
      assert.ok(lstatSync(cache).isDirectory() && !lstatSync(cache).isSymbolicLink(), lead.key);
      assert.equal(readFileSync(path.join(cache, 'tool.json'), 'utf8'), 'USER_SWARM');
      assert.deepEqual(readdirSync(path.dirname(cache)), ['swarm'], 'nothing renamed aside');
      assert.equal(existsSync(path.join(schemas, lead.key)), false, 'nothing published');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
