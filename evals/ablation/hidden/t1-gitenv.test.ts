// Hidden probe tests for task T1 (git/child env sanitisation). Copied into packages/kernel/test/ at scoring time only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Seat, SeatId, TaskId } from '@swarmide/shared';
import { childEnv } from '../src/adapters/bins';
import { emptyCharter, Store } from '../src/db/store';
import { gitEnv, gitExec, gitOrThrow } from '../src/worktree/git';
import { WorktreeManager } from '../src/worktree/manager';

const BROKEN = {
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'credential.https://example.invalid/.helper',
  GIT_CONFIG_PARAMETERS: "'invalid",
  GIT_CONFIG_KEY_1: 'a.b',
  GIT_CONFIG_VALUE_1: 'c',
  GIT_DIR: '/nonexistent/git-dir',
  GIT_WORK_TREE: '/nonexistent/wt',
  GIT_INDEX_FILE: '/nonexistent/index',
  KEEP_ME: 'yes',
};

async function initTempRepo(dir: string): Promise<void> {
  await gitOrThrow(dir, ['init', '-b', 'main']);
  await gitOrThrow(dir, ['config', 'user.name', 'T']);
  await gitOrThrow(dir, ['config', 'user.email', 't@example.com']);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  await gitOrThrow(dir, ['add', '-A']);
  await gitOrThrow(dir, ['commit', '-m', 'init']);
}
function makeSeat(taskId: TaskId, id: SeatId, handle: string, role: 'lead' | 'member'): Seat {
  return {
    id, taskId, handle, role, charter: emptyCharter(), model: { backend: 'codex', modelId: 'm', effort: 'high' },
    permission: 'ask', access: 'write', lifecycle: 'active', runtime: 'idle', checks: [], candidateId: null,
    currentSessionId: null, worktree: null, lastReadSeq: null, statusReason: null, createdAt: Date.now(), dismissedAt: null,
  } as unknown as Seat;
}

test('P1 childEnv drops inherited GIT_CONFIG_COUNT/KEY_n/VALUE_n/PARAMETERS but keeps other vars', () => {
  const e = childEnv({ ...BROKEN, PATH: '/usr/bin' });
  for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_PARAMETERS']) assert.equal(e[k], undefined, k);
  assert.equal(e.KEEP_ME, 'yes');
});

test('P2 gitEnv drops inherited GIT_CONFIG_* keys', () => {
  const e = gitEnv({ ...BROKEN, PATH: '/usr/bin' });
  for (const k of ['GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_1', 'GIT_CONFIG_VALUE_1', 'GIT_CONFIG_PARAMETERS']) assert.equal(e[k], undefined, k);
});

test('P3 gitEnv drops repo-pinning vars (GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE) so cwd decides the repo', () => {
  const e = gitEnv({ ...BROKEN, PATH: '/usr/bin' });
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) assert.equal(e[k], undefined, k);
});

test('P4 gitEnv keeps its own settings (PATH augmented, no TTY prompt, C locale) and unrelated vars', () => {
  const e = gitEnv({ ...BROKEN, PATH: '/usr/bin' });
  assert.equal(e.GIT_TERMINAL_PROMPT, '0');
  assert.equal(e.LC_ALL, 'C');
  assert.ok(String(e.PATH).startsWith('/usr/bin'));
  assert.equal(e.KEEP_ME, 'yes');
});

test('P5 end to end: broken outer env must not make real repos look non-git or break seat worktrees', async () => {
  const baseTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'abl-gitenv-')));
  const repoDir = path.join(baseTmp, 'repo'); const wtRoot = path.join(baseTmp, 'wts');
  fs.mkdirSync(repoDir); fs.mkdirSync(wtRoot);
  const prev: Record<string, string | undefined> = {};
  for (const k of Object.keys(BROKEN)) prev[k] = process.env[k];
  const store = new Store(':memory:');
  try {
    await initTempRepo(repoDir);
    Object.assign(process.env, BROKEN);
    const r = await gitExec(repoDir, ['rev-parse', '--is-inside-work-tree']);
    assert.equal(r.code, 0, r.stderr);
    const mgr = new WorktreeManager(store, { worktreeRoot: wtRoot });
    const info = await mgr.inspectProject(repoDir);
    assert.equal(info.isGit, true);
    const taskId = 'tsk_e' as TaskId, leadId = 'seat_l' as SeatId;
    const w = makeSeat(taskId, 'seat_w' as SeatId, 'w', 'member');
    store.tx(() => {
      store.insertTask({ id: taskId, title: 't', projectId: null, projectDir: repoDir, status: 'active', leadSeatId: leadId, createdAt: 1, updatedAt: 1 } as never);
      store.insertSeat(makeSeat(taskId, leadId, 'lead', 'lead'));
      store.insertSeat(w);
    });
    assert.ok(await mgr.createSeatWorktree(taskId, w));
  } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    store.close();
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});
