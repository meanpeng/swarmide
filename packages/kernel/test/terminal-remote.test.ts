import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test, type TestContext } from 'node:test';
import type { AbsPath, RpcEvents, SeatId, TaskId } from '@swarmide/shared';
import { memoryKernel } from './helpers/kernel';
import { ownProcessGroup, signalGroup } from '../src/terminal/pty-node';
import { TerminalManager, type PtyProcess, type PtySpawner } from '../src/terminal/manager';
import { gitOrThrow, type GitResult } from '../src/worktree/git';
import { ghChecks, ghPrCreate, gitPush, redact, remoteOwner, type GhRunner } from '../src/worktree/remote';

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const taskA = 'task_a' as TaskId;

function fakeSpawner(): {
  spawner: PtySpawner;
  ptys: Array<
    PtyProcess & { written: string[]; killed: boolean; sizes: Array<[number, number]>; emit(d: string): void; exit(c: number | null): void }
  >;
} {
  const ptys: ReturnType<typeof fakeSpawner>['ptys'] = [];
  const spawner: PtySpawner = () => {
    const data: Array<(d: string) => void> = [],
      exits: Array<(c: number | null) => void> = [];
    const p = {
      written: [] as string[],
      killed: false,
      write(d: string) {
        p.written.push(d);
      },
      resize(c: number, r: number) {
        p.sizes.push([c, r]);
      },
      sizes: [] as Array<[number, number]>,
      kill() {
        p.killed = true;
      },
      onData(cb: (d: string) => void) {
        data.push(cb);
      },
      onExit(cb: (c: number | null) => void) {
        exits.push(cb);
      },
      emit(d: string) {
        data.forEach((c) => c(d));
      },
      exit(c: number | null) {
        exits.forEach((x) => x(c));
      },
    };
    ptys.push(p);
    return p;
  };
  return { spawner, ptys };
}

test('terminal manager: open/write/history/exit/close lifecycle and per-task cap (fake pty)', async () => {
  const events: Array<[string, unknown]> = [];
  const { spawner, ptys } = fakeSpawner();
  const m = new TerminalManager((e, p) => {
    events.push([e, p]);
  }, spawner);
  const cwd = tmp('term-cwd-') as AbsPath;
  const t = m.open({ taskId: taskA, seatId: null, cwd });
  assert.equal(t.exited, false);
  assert.equal(t.endOffset, 0);
  m.write(t.id, 'ls\r');
  assert.deepEqual(ptys[0]!.written, ['ls\r']);
  ptys[0]!.emit('hel');
  ptys[0]!.emit('lo');
  assert.deepEqual(m.history(t.id), { data: 'hello', startOffset: 0, endOffset: 5 }, 'history is updated immediately');
  assert.equal(events.length, 0, 'output is coalesced, not sent per chunk');
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events, [['terminal/output', { terminalId: t.id, data: 'hello', offset: 0, endOffset: 5 }]], 'one event for the burst');
  m.resize(t.id, 120, 40);
  assert.deepEqual(ptys[0]!.sizes, [[120, 40]]);
  ptys[0]!.exit(0);
  assert.equal(m.list(taskA)[0]!.exited, true);
  assert.deepEqual(events.at(-1), ['terminal/exit', { terminalId: t.id, exitCode: 0 }]);
  assert.throws(() => m.write(t.id, 'x'), /已退出/);
  await m.close(t.id);
  assert.equal(m.list().length, 0);
  assert.throws(() => m.history(t.id), /不存在/);
  assert.throws(() => m.open({ taskId: taskA, seatId: null, cwd: '/nonexistent/dir' as AbsPath }), /不存在/);
  for (let i = 0; i < 8; i++) m.open({ taskId: taskA, seatId: null, cwd });
  assert.throws(() => m.open({ taskId: taskA, seatId: null, cwd }), /最多/);
  await m.shutdown();
  assert.equal(ptys.filter((p) => p.killed).length, 8);
});

test('terminal manager: archive/shutdown join an in-flight close instead of returning early', async () => {
  const gates: Array<() => void> = [];
  let ptyKills = 0;
  const spawner: PtySpawner = () => ({
    write() {},
    resize() {},
    onData() {},
    onExit() {},
    kill: () => {
      ptyKills++;
      return new Promise<void>((r) => gates.push(r));
    },
  });
  const m = new TerminalManager(() => {}, spawner);
  const cwd = tmp('term-join-') as AbsPath;
  const t = m.open({ taskId: taskA, seatId: null, cwd });
  const closing = m.close(t.id);
  assert.equal(m.list(taskA).length, 0, 'hidden from the UI while closing');
  let taskDone = false,
    shutDone = false,
    closeDone = false;
  const p1 = m.closeTask(taskA).then(() => {
    taskDone = true;
  });
  const p2 = m.shutdown().then(() => {
    shutDone = true;
  });
  const p3 = m.close(t.id).then(() => {
    closeDone = true;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual([taskDone, shutDone, closeDone], [false, false, false]);
  gates[0]!();
  await Promise.all([closing, p1, p2, p3]);
  assert.equal(ptyKills, 1, 'one kill no matter how many callers');
  assert.deepEqual([taskDone, shutDone, closeDone], [true, true, true]);
});

test('signalGroup never signals pgid 0/1, NaN or our own group (killpg(0) guard)', async () => {
  const own = await ownProcessGroup();
  assert.ok(own > 1);
  for (const bad of [0, 1, -5, Number.NaN, process.pid, own]) signalGroup(bad, 'SIGTERM', own); // would terminate this test run if it leaked
  assert.ok(true);
});

test('terminal manager: exited records are capped per task and their history trimmed', () => {
  const { spawner, ptys } = fakeSpawner();
  const m = new TerminalManager(() => {}, spawner);
  const cwd = tmp('term-cap-') as AbsPath;
  for (let i = 0; i < 12; i++) {
    const t = m.open({ taskId: taskA, seatId: null, cwd });
    ptys[i]!.emit('x'.repeat(100 * 1024));
    ptys[i]!.exit(0);
    assert.ok(m.history(t.id).data.length <= 16 * 1024, 'exited history is trimmed');
  }
  const left = m.list(taskA);
  assert.equal(left.length, 4, 'only the newest exited records are kept');
  assert.ok(left.every((t) => t.exited));
  // a live terminal is never evicted and opening still works at the cap
  const live = m.open({ taskId: taskA, seatId: null, cwd });
  assert.ok(m.list(taskA).some((t) => t.id === live.id));
});

const hasPty = (() => {
  try {
    createRequire(import.meta.url).resolve('node-pty');
    return true;
  } catch {
    return false;
  }
})();

test('terminal manager: real node-pty PTY runs interactive shell in cwd and handles Ctrl-C', { skip: !hasPty }, async () => {
  const cwd = fs.realpathSync(tmp('term-real-'));
  let out = '';
  const m = new TerminalManager((e, p) => {
    if (e === 'terminal/output') out += (p as RpcEvents['terminal/output']).data;
  });
  const t = m.open({ taskId: taskA, seatId: null, cwd: cwd as AbsPath, shell: '/bin/sh' });
  const waitFor = async (re: RegExp) => {
    for (let i = 0; i < 100; i++) {
      if (re.test(out)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`timeout waiting ${re}; got ${JSON.stringify(out)}`);
  };
  try {
    m.write(t.id, 'pwd; echo M$((1+2))K\n');
    await waitFor(/M3K/);
    assert.ok(out.includes(cwd), 'shell starts in the requested cwd');
    m.resize(t.id, 123, 45);
    m.write(t.id, 'stty size\n');
    await waitFor(/45 123/);
    m.write(t.id, 'sleep 30\n');
    await new Promise((r) => setTimeout(r, 200));
    m.write(t.id, '\x03');
    m.write(t.id, 'echo AFTER$((2+2))\n');
    await waitFor(/AFTER4/);
  } finally {
    await m.close(t.id);
  }
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Finding jobs that left the shell's process group needs `ps`; sandboxes such as Codex's deny running it. */
const psUsable = spawnSync('/bin/ps', ['-o', 'pid=', '-p', String(process.pid)]).status === 0;

test(
  'terminal close/shutdown kills the whole shell session, including jobs that ignore HUP',
  { skip: !hasPty ? 'node-pty missing' : !psUsable && '/bin/ps cannot run here (sandbox)' },
  async (tc) => {
    const cwd = fs.realpathSync(tmp('term-orphan-'));
    const pidFile = path.join(cwd, 'job.pid');
    const managers: TerminalManager[] = [];
    const jobs: number[] = [];
    // A failed assertion must not leave the shell or its HUP-immune jobs behind.
    tc.after(async () => {
      await Promise.allSettled(managers.map((m) => m.shutdown()));
      for (const pid of jobs) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
      fs.rmSync(cwd, { recursive: true, force: true });
    });
    for (const mode of ['close', 'shutdown'] as const) {
      fs.rmSync(pidFile, { force: true });
      const m = new TerminalManager(() => {});
      managers.push(m);
      const t = m.open({ taskId: taskA, seatId: null, cwd: cwd as AbsPath, shell: '/bin/sh' });
      m.write(t.id, `sh -c 'trap "" HUP; echo $$ > job.pid; exec sleep 300' &\n`);
      m.write(t.id, `sh -c 'trap "" HUP; echo $$ > fg.pid; exec sleep 300'\n`);
      for (let i = 0; i < 100 && !(fs.existsSync(pidFile) && fs.existsSync(path.join(cwd, 'fg.pid'))); i++)
        await new Promise((r) => setTimeout(r, 50));
      const bg = Number(fs.readFileSync(pidFile, 'utf8').trim()),
        fg = Number(fs.readFileSync(path.join(cwd, 'fg.pid'), 'utf8').trim());
      jobs.push(bg, fg);
      assert.ok(alive(bg) && alive(fg) && bg !== fg);
      if (mode === 'close') await m.close(t.id);
      else await m.shutdown();
      await new Promise((r) => setTimeout(r, 100));
      assert.equal(alive(bg), false, `${mode}: background job gone`);
      assert.equal(alive(fg), false, `${mode}: foreground job gone`);
      fs.rmSync(path.join(cwd, 'fg.pid'), { force: true });
    }
  },
);

async function repoWithRemote(t: TestContext) {
  const base = tmp('git-remote-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const bare = path.join(base, 'bare.git'),
    work = path.join(base, 'work');
  fs.mkdirSync(work);
  await gitOrThrow(base, ['init', '--bare', '-b', 'main', bare]);
  await gitOrThrow(work, ['init', '-b', 'main']);
  await gitOrThrow(work, ['config', 'user.name', 'T']);
  await gitOrThrow(work, ['config', 'user.email', 't@example.com']);
  fs.writeFileSync(path.join(work, 'a.txt'), '1\n');
  await gitOrThrow(work, ['add', '-A']);
  await gitOrThrow(work, ['commit', '-m', 'init']);
  return { base, bare, work: work as AbsPath };
}

test('git push: sets upstream first time, plain push afterwards, refuses missing remote / detached HEAD', async (t) => {
  const { bare, work } = await repoWithRemote(t);
  await assert.rejects(gitPush(work), /没有名为 origin/);
  await gitOrThrow(work, ['remote', 'add', 'origin', bare]);
  await assert.rejects(gitPush(work, '--evil'), /非法远端名/);
  const first = await gitPush(work);
  assert.deepEqual(
    { remote: first.remote, branch: first.branch, setUpstream: first.setUpstream },
    { remote: 'origin', branch: 'main', setUpstream: true },
  );
  assert.equal((await gitOrThrow(bare, ['rev-parse', 'main'])).trim(), (await gitOrThrow(work, ['rev-parse', 'HEAD'])).trim());
  fs.writeFileSync(path.join(work, 'b.txt'), '2\n');
  await gitOrThrow(work, ['add', '-A']);
  await gitOrThrow(work, ['commit', '-m', 'second']);
  const second = await gitPush(work);
  assert.equal(second.setUpstream, false);
  assert.equal((await gitOrThrow(bare, ['rev-parse', 'main'])).trim(), (await gitOrThrow(work, ['rev-parse', 'HEAD'])).trim());
  await gitOrThrow(work, ['checkout', '--detach']);
  await assert.rejects(gitPush(work), /游离 HEAD/);
});

test('git push never force-pushes: diverged remote is rejected', async (t) => {
  const { bare, work, base } = await repoWithRemote(t);
  await gitOrThrow(work, ['remote', 'add', 'origin', bare]);
  await gitPush(work);
  const other = path.join(base, 'other');
  await gitOrThrow(base, ['clone', bare, other]);
  await gitOrThrow(other, ['config', 'user.name', 'T']);
  await gitOrThrow(other, ['config', 'user.email', 't@example.com']);
  fs.writeFileSync(path.join(other, 'x.txt'), 'x');
  await gitOrThrow(other, ['add', '-A']);
  await gitOrThrow(other, ['commit', '-m', 'remote-only']);
  await gitOrThrow(other, ['push', 'origin', 'main']);
  fs.writeFileSync(path.join(work, 'y.txt'), 'y');
  await gitOrThrow(work, ['add', '-A']);
  await gitOrThrow(work, ['commit', '-m', 'local-only']);
  await assert.rejects(gitPush(work), /git push 失败/);
});

const res = (over: Partial<GitResult>): GitResult => ({ code: 0, stdout: '', stderr: '', ...over });

test('gh pr create: explicit REST coordinates from the real push target and the real PR base (fork / mismatch / same repo / ambiguity)', async (t) => {
  const posts: string[][] = [];
  let baseRepo = 'o/r';
  let defaultBranch = 'trunk';
  const ok: GhRunner = async (_c, args) => {
    if (args[0] === 'repo')
      return res({ stdout: baseRepo ? `${baseRepo}\n` : '', stderr: baseRepo ? '' : 'no default repository has been set' });
    if (args[0] === 'api' && args[1] !== '-X') return res({ stdout: `${defaultBranch}\n` });
    posts.push(args);
    return res({ stdout: 'https://github.com/o/r/pull/7\n' });
  };
  const lastPost = () => posts.at(-1)!;
  assert.equal(redact('fatal: https://user:ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r'), 'fatal: https://***@github.com/o/r');
  assert.equal(remoteOwner('https://github.com/up/stream.git'), 'up');
  assert.equal(remoteOwner('/tmp/bare.git'), null);
  const { work } = await repoWithRemote(t);
  await assert.rejects(ghPrCreate(work, { title: 't' }, ok), /还没有推送/);
  await gitOrThrow(work, ['remote', 'add', 'origin', 'git@github.com:me/fork.git']);
  await gitOrThrow(work, ['remote', 'add', 'upstream', 'https://github.com/up/stream.git']);
  await gitOrThrow(work, ['checkout', '-q', '-b', 'feature']);
  // feature was created from upstream/main (tracks it) but only pushed to origin/feature
  await gitOrThrow(work, ['update-ref', 'refs/remotes/upstream/main', 'HEAD']);
  await gitOrThrow(work, ['config', 'branch.feature.remote', 'upstream']);
  await gitOrThrow(work, ['config', 'branch.feature.merge', 'refs/heads/main']);
  await assert.rejects(ghPrCreate(work, { title: 't' }, ok), /还没有推送/); // no refs/remotes/*/feature yet
  fs.writeFileSync(path.join(work, 'f.txt'), 'f');
  await gitOrThrow(work, ['add', '-A']);
  await gitOrThrow(work, ['commit', '-m', 'feat']);
  await gitOrThrow(work, ['update-ref', 'refs/remotes/origin/feature', 'HEAD']);

  // fork workflow: base = upstream (gh default), pushed to origin -> owner:branch, default branch fetched explicitly
  baseRepo = 'up/stream';
  const r = await ghPrCreate(work, { title: ' Add x ', body: '@why', draft: true }, ok);
  assert.equal(r.url, 'https://github.com/o/r/pull/7');
  assert.deepEqual(lastPost(), [
    'api',
    '-X',
    'POST',
    '--hostname',
    'github.com',
    'repos/up/stream/pulls',
    '-f',
    'title=Add x',
    '-f',
    'body=@why',
    '-f',
    'head=me:feature',
    '-f',
    'base=trunk',
    '-F',
    'draft=true',
    '--jq',
    '.html_url',
  ]);
  // explicit base branch wins and no default-branch lookup is needed
  await ghPrCreate(work, { title: 't', base: 'release' }, ok);
  assert.ok(lastPost().includes('base=release') && lastPost().includes('draft=false'));
  // base is the fork itself (e.g. ME/Fork, any case, org repos too): bare branch, no owner: prefix
  baseRepo = 'ME/Fork';
  await ghPrCreate(work, { title: 't' }, ok);
  assert.ok(lastPost().includes('head=feature') && lastPost().includes('repos/ME/Fork/pulls'));
  // pushed to both remotes, default = origin although upstream sorts later/first: the base-equal remote wins
  await gitOrThrow(work, ['update-ref', 'refs/remotes/upstream/feature', 'HEAD']);
  await ghPrCreate(work, { title: 't' }, ok);
  assert.ok(lastPost().includes('head=feature'));
  baseRepo = 'up/stream';
  await ghPrCreate(work, { title: 't' }, ok);
  assert.ok(lastPost().includes('head=feature') && lastPost().includes('repos/up/stream/pulls'));
  await gitOrThrow(work, ['update-ref', '-d', 'refs/remotes/upstream/feature']);

  // no default repo and two distinct repos: refuse to guess
  baseRepo = '';
  const before = posts.length;
  await assert.rejects(ghPrCreate(work, { title: 't' }, ok), /gh repo set-default/);
  assert.equal(posts.length, before, 'nothing was posted');
  // a single repo behind all remotes needs no default
  await gitOrThrow(work, ['remote', 'remove', 'upstream']);
  await ghPrCreate(work, { title: 't' }, ok);
  assert.ok(lastPost().includes('head=feature') && lastPost().includes('repos/me/fork/pulls'));
  await gitOrThrow(work, ['remote', 'add', 'upstream', 'https://github.com/up/stream.git']);

  // stale remote ref (pushed commit != HEAD) does not count as pushed
  fs.writeFileSync(path.join(work, 'g.txt'), 'g');
  await gitOrThrow(work, ['add', '-A']);
  await gitOrThrow(work, ['commit', '-m', 'unpushed']);
  baseRepo = 'up/stream';
  await assert.rejects(ghPrCreate(work, { title: 't' }, ok), /还没有推送/);
  await gitOrThrow(work, ['update-ref', 'refs/remotes/origin/feature', 'HEAD']);

  // failures are surfaced, never swallowed into a guessed head
  await assert.rejects(ghPrCreate(work, { title: '  ' }, ok), /标题不能为空/);
  await assert.rejects(ghPrCreate(work, { title: 't', base: '--web' }, ok), /非法目标分支/);
  await assert.rejects(
    ghPrCreate(work, { title: 't' }, async () => res({ code: 1, enoent: true })),
    /没有找到 gh/,
  );
  await assert.rejects(
    ghPrCreate(work, { title: 't' }, async (_c, a) =>
      a[0] === 'repo' ? res({ stdout: 'up/stream' }) : res({ code: 1, stderr: 'HTTP 404 Not Found' }),
    ),
    /读取目标仓库默认分支失败.*404/,
  );
  await assert.rejects(
    ghPrCreate(work, { title: 't', base: 'main' }, async (_c, a) =>
      a[0] === 'repo'
        ? res({ stdout: 'up/stream' })
        : res({ code: 1, stderr: 'To get started with GitHub CLI, please run: gh auth login' }),
    ),
    /gh auth login/,
  );
  await assert.rejects(
    ghPrCreate(work, { title: 't', base: 'main' }, async (_c, a) =>
      a[0] === 'repo' ? res({ stdout: 'up/stream' }) : res({ code: 1, stderr: 'HTTP 422: A pull request already exists for me:feature.' }),
    ),
    /already exists/,
  );
  // unparseable fork remote URL cannot yield an owner: explicit error
  await gitOrThrow(work, ['remote', 'set-url', 'origin', '/tmp/not-hosted.git']);
  await assert.rejects(ghPrCreate(work, { title: 't', base: 'main' }, ok), /无法识别远端 origin/);
});

test('gh pr checks: parses JSON even on non-zero exit, summarizes buckets, maps no-PR / missing gh', async (t) => {
  const { work } = await repoWithRemote(t);
  const json = JSON.stringify([
    { name: 'build', state: 'SUCCESS', bucket: 'pass', workflow: 'CI', link: 'https://github.com/o/r/actions/runs/1' },
    { name: 'lint', state: 'FAILURE', bucket: 'fail', workflow: '', link: 'javascript:alert(1)' },
    { name: 'e2e', state: 'IN_PROGRESS', bucket: 'pending', workflow: 'CI', link: '' },
  ]);
  const r = await ghChecks(work, async () => res({ code: 8, stdout: json }));
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.branch, 'main');
    assert.deepEqual(r.summary, { pass: 1, fail: 1, pending: 1, skipping: 0, cancel: 0 });
    assert.equal(r.items[1]!.link, null, 'non-http links are dropped');
    assert.equal(r.items[1]!.workflow, null);
  }
  for (const [response, reason] of [
    [{ code: 1, stderr: 'no pull requests found for branch "x"' }, 'no_pr'],
    [{ code: 1, enoent: true }, 'gh_missing'],
    [{ code: 4, stderr: 'gh: To get started with GitHub CLI, please run:  gh auth login' }, 'not_authenticated'],
  ] as const) {
    const checked = await ghChecks(work, async () => res(response));
    assert.deepEqual(checked.ok ? null : checked.reason, reason);
  }
});

test('kernel RPC: terminal/open resolves cwd, rejects unbound/archived tasks; archive and shutdown kill terminals', async (context) => {
  const dir = fs.realpathSync(tmp('term-task-'));
  const { spawner, ptys } = fakeSpawner();
  const k = await memoryKernel(context, undefined, { orchestrator: { terminalSpawner: spawner } });
  const lead = { backend: 'claude-code' as const, modelId: 'sonnet', effort: null };
  const snap = await k.orchestrator.createTask({ title: 'T', projectDir: dir as AbsPath, lead, permission: 'auto_edit' });
  const t = k.orchestrator.openTerminal({ taskId: snap.task.id });
  assert.equal(t.cwd, dir);
  assert.equal(k.orchestrator.terminals.list(snap.task.id).length, 1);
  assert.throws(() => k.orchestrator.openTerminal({ taskId: snap.task.id, seatId: 'nope' as never }), /成员不存在/);
  const bare = await k.orchestrator.createTask({ title: 'chat', projectDir: null, lead, permission: 'auto_edit' });
  assert.throws(() => k.orchestrator.openTerminal({ taskId: bare.task.id }), /没有绑定项目目录/);
  await k.orchestrator.archiveTask(snap.task.id);
  assert.equal(ptys[0]!.killed, true, 'archive stops the task terminals');
  assert.equal(k.orchestrator.terminals.list(snap.task.id).length, 0);
  assert.throws(() => k.orchestrator.openTerminal({ taskId: snap.task.id }), /已归档/);
  const live = k.orchestrator.openTerminal({
    taskId:
      bare.task.id === snap.task.id
        ? snap.task.id
        : (await k.orchestrator.createTask({ title: 'T2', projectDir: dir as AbsPath, lead, permission: 'auto_edit' })).task.id,
  });
  assert.ok(live.id);
  await k.orchestrator.shutdown();
  assert.equal(ptys[1]!.killed, true);
});

test('git push cannot be turned into a force push by remote.<name>.push config', async (t) => {
  const { bare, work, base } = await repoWithRemote(t);
  await gitOrThrow(work, ['remote', 'add', 'origin', bare]);
  await gitPush(work);
  const other = path.join(base, 'other');
  await gitOrThrow(base, ['clone', bare, other]);
  await gitOrThrow(other, ['config', 'user.name', 'T']);
  await gitOrThrow(other, ['config', 'user.email', 't@example.com']);
  fs.writeFileSync(path.join(other, 'x.txt'), 'x');
  await gitOrThrow(other, ['add', '-A']);
  await gitOrThrow(other, ['commit', '-m', 'remote-only']);
  await gitOrThrow(other, ['push', 'origin', 'main']);
  const remoteHead = (await gitOrThrow(bare, ['rev-parse', 'main'])).trim();
  fs.writeFileSync(path.join(work, 'y.txt'), 'y');
  await gitOrThrow(work, ['add', '-A']);
  await gitOrThrow(work, ['commit', '-m', 'local-only']);
  await gitOrThrow(work, ['config', 'remote.origin.push', '+refs/heads/main:refs/heads/main']);
  await gitOrThrow(work, ['config', 'push.default', 'matching']);
  await assert.rejects(gitPush(work), /git push 失败/);
  assert.equal((await gitOrThrow(bare, ['rev-parse', 'main'])).trim(), remoteHead, 'remote untouched');
});

test('git push works when a tag shares the branch name (full ref, no --short ambiguity)', async (t) => {
  const { bare, work } = await repoWithRemote(t);
  await gitOrThrow(work, ['remote', 'add', 'origin', bare]);
  await gitOrThrow(work, ['tag', 'main']);
  const r = await gitPush(work);
  assert.equal(r.branch, 'main');
  assert.equal(
    (await gitOrThrow(bare, ['rev-parse', 'refs/heads/main'])).trim(),
    (await gitOrThrow(work, ['rev-parse', 'refs/heads/main'])).trim(),
  );
  fs.writeFileSync(path.join(work, 'z.txt'), 'z');
  await gitOrThrow(work, ['add', '-A']);
  await gitOrThrow(work, ['commit', '-m', 'z']);
  assert.equal((await gitPush(work)).setUpstream, false);
});

test('gh pr create: Enterprise hosts, failed default lookups and push URLs (fork pushurl) are handled explicitly', async (t) => {
  const calls: string[][] = [];
  let setDefault: GitResult = res({ stdout: 'team/app\n' });
  const gh: GhRunner = async (_c, args) => {
    calls.push(args);
    if (args[0] === 'repo') return setDefault;
    if (args[0] === 'api' && args[1] !== '-X') return res({ stdout: 'main\n' });
    return res({ stdout: 'https://ghe.corp.com/team/app/pull/3\n' });
  };
  const { work } = await repoWithRemote(t);
  await gitOrThrow(work, ['remote', 'add', 'origin', 'git@ghe.corp.com:team/app.git']);
  await gitOrThrow(work, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  // Enterprise: host comes from the remote that points at the default repo, and every REST call names it
  const r = await ghPrCreate(work, { title: 't' }, gh);
  assert.equal(r.url, 'https://ghe.corp.com/team/app/pull/3');
  const apis = calls.filter((c) => c[0] === 'api');
  assert.equal(apis.length, 2);
  for (const c of apis) assert.deepEqual(c.slice(c.indexOf('--hostname'), c.indexOf('--hostname') + 2), ['--hostname', 'ghe.corp.com']);
  assert.ok(apis[1]!.includes('head=main'));

  // a failed default lookup stops everything (single remote included) and surfaces the redacted error
  for (const failure of [
    res({ code: 1, stderr: 'HTTP 502 from https://user:ghp_abcdefghijklmnopqrstuvwxyz0123@ghe.corp.com' }),
    res({ code: 0, stdout: '' }),
  ]) {
    setDefault = failure;
    const before = calls.length;
    await assert.rejects(
      ghPrCreate(work, { title: 't' }, gh),
      (e: Error) => /读取 gh 默认仓库失败/.test(e.message) && !/ghp_/.test(e.message),
    );
    assert.equal(calls.slice(before).filter((c) => c[0] === 'api').length, 0, 'nothing was requested after a failed lookup');
  }
  // a default repo living on no known remote and an ambiguous host is refused
  await gitOrThrow(work, ['remote', 'add', 'other', 'https://github.com/x/y.git']);
  setDefault = res({ stdout: 'up/stream\n' });
  await assert.rejects(ghPrCreate(work, { title: 't' }, gh), /无法确定它所在的 GitHub 主机/);
  await gitOrThrow(work, ['remote', 'remove', 'other']);
  // same owner/repo on two hosts, both with this HEAD pushed: ambiguous, refuse instead of taking the first match
  await gitOrThrow(work, ['remote', 'add', 'dotcom', 'https://github.com/team/app.git']);
  await gitOrThrow(work, ['update-ref', 'refs/remotes/dotcom/main', 'HEAD']);
  setDefault = res({ stdout: 'team/app\n' });
  const beforeAmbiguous = calls.length;
  await assert.rejects(ghPrCreate(work, { title: 't' }, gh), /多个主机/);
  assert.equal(calls.slice(beforeAmbiguous).filter((c) => c[0] === 'api').length, 0);
  await gitOrThrow(work, ['remote', 'remove', 'dotcom']);

  // pushurl: git pushes origin to the fork although it fetches from upstream; the PR head must follow the push URL
  await gitOrThrow(work, ['remote', 'set-url', 'origin', 'git@ghe.corp.com:team/app.git']);
  await gitOrThrow(work, ['remote', 'set-url', '--push', 'origin', 'git@ghe.corp.com:me/fork.git']);
  await gitOrThrow(work, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  setDefault = res({ stdout: 'team/app\n' });
  calls.length = 0;
  await ghPrCreate(work, { title: 't' }, gh);
  assert.ok(calls.find((c) => c[1] === '-X')!.includes('head=me:main'));
  // several different push URLs behind one remote are ambiguous
  await gitOrThrow(work, ['remote', 'set-url', '--add', '--push', 'origin', 'git@ghe.corp.com:other/fork.git']);
  await assert.rejects(ghPrCreate(work, { title: 't' }, gh), /多个不同的推送地址/);
});

test('terminal stream cursor: history + live terminal/output handoff has zero duplicates and zero gaps across coalescing & eviction', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-term-cursor-'));
  try {
    let emitData!: (d: string) => void;
    let emitExit!: (code: number | null) => void;
    const spawner: PtySpawner = () => ({
      onData: (cb) => {
        emitData = cb;
      },
      onExit: (cb) => {
        emitExit = cb;
      },
      write: () => {},
      resize: () => {},
      kill: () => {},
    });

    const liveEvents: Array<RpcEvents['terminal/output']> = [];
    const tm = new TerminalManager((ev, payload) => {
      if (ev === 'terminal/output') liveEvents.push(payload as RpcEvents['terminal/output']);
    }, spawner);

    const session = tm.open({ taskId: 'tsk_term' as TaskId, seatId: null as SeatId | null, cwd: base as AbsPath });
    assert.equal(session.endOffset, 0);

    // Emit chunk 1 and wait for flush
    emitData('line-1\n');
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(liveEvents.length, 1);
    assert.deepEqual(liveEvents[0], { terminalId: session.id, data: 'line-1\n', offset: 0, endOffset: 7 });

    // Simulate client attaching mid-burst:
    // chunk 2 arrives (buffered in 2ms coalescer), client reads history() BEFORE flush, then chunk 3 arrives BEFORE flush!
    emitData('line-2\n');
    const snap = tm.history(session.id);
    assert.deepEqual(snap, { data: 'line-1\nline-2\n', startOffset: 0, endOffset: 14 });
    emitData('line-3\n');
    await new Promise((r) => setTimeout(r, 15));

    // Coalesced live event covers [7, 21) = "line-2\nline-3\n"
    assert.equal(liveEvents.length, 2);
    assert.deepEqual(liveEvents[1], { terminalId: session.id, data: 'line-2\nline-3\n', offset: 7, endOffset: 21 });

    // Cursor-based client stitcher: start from history snapshot, apply buffered/live event using offset/endOffset
    let rendered = snap.data;
    let cursor = snap.endOffset;
    const applyLive = (ev: RpcEvents['terminal/output']) => {
      const start = ev.offset ?? cursor;
      const end = ev.endOffset ?? start + ev.data.length;
      if (end <= cursor) return;
      const sliceFrom = Math.max(0, cursor - start);
      rendered += ev.data.slice(sliceFrom);
      cursor = end;
    };
    applyLive(liveEvents[0]!); // completely before cursor -> skipped
    applyLive(liveEvents[1]!); // partially overlaps [7, 14), appends only [14, 21) = "line-3\n"
    assert.equal(rendered, 'line-1\nline-2\nline-3\n', 'exact stitch with zero duplicates and zero gaps');
    assert.equal(cursor, 21);

    // Verify ring-buffer eviction advances startOffset while keeping startOffset + data.length === endOffset
    const bigChunk = 'Z'.repeat(300 * 1024);
    emitData(bigChunk);
    const afterBig = tm.history(session.id);
    assert.equal(afterBig.endOffset, 21 + bigChunk.length);
    assert.equal(afterBig.startOffset + afterBig.data.length, afterBig.endOffset);
    assert.ok(afterBig.startOffset > 0, 'startOffset must advance on history eviction');

    // Exit truncation keeps invariant
    emitExit(0);
    const afterExit = tm.history(session.id);
    assert.equal(afterExit.endOffset, 21 + bigChunk.length);
    assert.equal(afterExit.startOffset + afterExit.data.length, afterExit.endOffset);
    await tm.shutdown();
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
