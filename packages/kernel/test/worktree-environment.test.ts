import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { EnvironmentRun, Seat, SeatId, TaskId } from '@swarmide/shared';
import { createKernel } from '../src/kernel';
import { commandSandboxProfile } from '../src/orchestrator/command-runner';
import { CACHE_DIRS, holdCacheDirs } from '../src/orchestrator/package-caches';
import { ALL_MCP_TOOLS } from '../src/mcp/tools';
import { runEnvironmentCommand, type Confine } from '../src/orchestrator/environment-runner';
import { RpcDispatcher } from '../src/rpc/dispatcher';
import { flush, hireSeats, makeEnv, makeFakeAdapters, send, type Env } from './helpers/flow';

/** The suite may itself run in an OS sandbox, which cannot be nested; one test below covers the real one. */
const unconfined: Confine = (argv) => ({ argv });
const VALUE = 'local-only-value-4711';

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe', encoding: 'utf8' }).trim();
const put = (dir: string, rel: string, text: string, mode?: number) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text, { mode });
};
const has = (dir: string, rel: string) => fs.existsSync(path.join(dir, rel));

async function until<T>(read: () => T | null | undefined | false, label: string, ms = 8_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timeout: ${label}`);
    await flush(10);
  }
}

function makeRepo(t: TestContext) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-env-test-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 'Test');
  put(repo, '.gitignore', '.env.local\nconfig/local.yaml\nlocal/\n.venv/\nnode_modules/\nlinks/\n');
  put(repo, 'README.md', 'init\n');
  put(repo, 'config/app.yaml', 'a: 1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');
  put(repo, '.env.local', `API_KEY=${VALUE}\n`);
  put(repo, 'config/local.yaml', 'db: local\n');
  return { base, repo, wtRoot: path.join(base, 'wt') };
}

/** Local stand-ins for package managers, found through PATH like the real ones. */
function fakeTools(t: TestContext, base: string, tools: Record<string, string>) {
  const bin = path.join(base, 'bin');
  for (const [name, body] of Object.entries(tools)) put(bin, name, `#!/bin/bash\n${body}\n`, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  t.after(() => {
    process.env.PATH = before;
  });
}

async function setup(t: TestContext, opts: { timeoutMs?: number } = {}) {
  const dirs = makeRepo(t);
  const env = makeEnv({
    worktreeRoot: dirs.wtRoot,
    environmentConfine: unconfined,
    environmentTimeoutMs: opts.timeoutMs,
    maxGlobal: 8,
    maxPerBackend: 8,
  });
  t.after(env.cleanup);
  const { task } = await env.orch.createTask({
    title: 'env',
    projectDir: dirs.repo,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  const save = (initCommand: string, files: string[] = []) => env.orch.environments.save(dirs.repo, { initCommand, files });
  const hire = (...handles: string[]) =>
    hireSeats(
      env.orch,
      task.id,
      task.leadSeatId,
      handles.map((handle) => ({ handle, access: 'write' as const, backend: 'codex' as const, modelId: 'm' })),
    );
  const wtOf = (seat: Seat) => env.store.runtime.worktree(task.id, seat.id)!.path;
  const runOf = (seat: Seat) => env.orch.environments.worktree(task.id, seat.id).run;
  const settled = (seat: Seat, status: EnvironmentRun['status']) =>
    until(
      () => runOf(seat)?.status === status && runOf(seat),
      `${seat.handle} ${status} (now ${runOf(seat)?.status}: ${runOf(seat)?.reason})`,
    );
  const events = (type: string) =>
    env.store.board.page(task.id, undefined, 200).filter((e) => (e.payload as { type?: string } | null)?.type === type);
  return { ...dirs, env, task, taskId: task.id, save, hire, wtOf, runOf, settled, events };
}

function tell(env: Env, taskId: TaskId, seat: Seat, text: string, id: string) {
  const mention = { seatId: seat.id, handle: seat.handle, start: 0, end: seat.handle.length + 1 };
  assert.ok(send(env, taskId, `@${seat.handle} ${text}`, id, { mentions: [mention] }).ok);
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('without settings nothing changes: no run, no wait, no record, and local files stay behind', async (t) => {
  const { env, taskId, hire, wtOf, runOf, events, repo } = await setup(t);
  put(repo, 'node_modules/dep/index.js', '1');
  const [dev] = await hire('dev');
  assert.equal(dev!.lifecycle, 'active');
  assert.equal(runOf(dev!), null);
  assert.equal(env.orch.environments.isDue(dev!), false);
  assert.equal(has(wtOf(dev!), '.env.local'), false);
  if (process.platform === 'darwin') assert.equal(has(wtOf(dev!), 'node_modules/dep/index.js'), true, 'node_modules is still cloned');
  tell(env, taskId, dev!, 'go', 'm1');
  await until(() => env.codex.sent.length, 'turn');
  assert.doesNotMatch(env.codex.sent[0]!.input.text, /工作树环境/);
  assert.equal(env.emitted.filter((e) => e.event === 'projectEnv/updated').length, 0);
  assert.equal(events('environment_failed').length, 0);
  assert.throws(() => env.orch.environments.rerun(taskId, dev!.id), /还没有设置/);
});

test('Python and Node projects: files first, then the command, and the first turn waits for both', async (t) => {
  const { base, env, taskId, save, hire, wtOf, runOf, settled } = await setup(t);
  fakeTools(t, base, {
    uv: 'test "$1" = sync || exit 9\ntest -f .env.local || exit 8\nwhile [ ! -f ../gate ]; do sleep 0.02; done\nmkdir -p .venv/bin; echo py > .venv/bin/python; echo synced',
    pnpm: 'test "$1" = install || exit 9\nmkdir -p packages/a/node_modules/dep; echo js > packages/a/node_modules/dep/index.js',
  });
  await save('uv sync --frozen\npnpm install --frozen-lockfile', ['.env.local', 'config/local.yaml']);
  const [dev] = await hire('dev');
  assert.equal(dev!.lifecycle, 'active', 'hiring does not wait for the command');
  assert.equal(runOf(dev!)!.status, 'running');
  tell(env, taskId, dev!, 'go', 'm1');
  await flush(150);
  assert.equal(env.codex.sent.length, 0, 'the member has not started');
  put(path.dirname(wtOf(dev!)), 'gate', '');
  const run = await settled(dev!, 'ready');
  assert.equal(run.exitCode, 0);
  assert.match(run.log, /synced/);
  assert.ok(run.finishedAt! >= run.startedAt!);
  await until(() => env.codex.sent.length, 'turn');
  const wt = wtOf(dev!);
  assert.equal(fs.readFileSync(path.join(wt, '.env.local'), 'utf8'), `API_KEY=${VALUE}\n`);
  assert.equal(has(wt, 'config/local.yaml') && has(wt, '.venv/bin/python') && has(wt, 'packages/a/node_modules/dep/index.js'), true);
  assert.doesNotMatch(env.codex.sent[0]!.input.text, /工作树环境/);
  assert.equal(
    env.orch.environments.worktree(taskId, env.store.tasks.getTask(taskId)!.leadSeatId).run,
    null,
    'the integration worktree is not initialized',
  );
  const integration = env.store.runtime.worktree(taskId, null)!.path;
  assert.equal(has(integration, '.env.local') || has(integration, '.venv'), false);
  // What the kernel put there does not make a finished worktree look like it holds user files.
  env.codex.finish(env.codex.sent[0]!.handle);
  await flush(50);
  await env.orch.archiveTask(taskId);
  assert.equal(fs.existsSync(wt), false);
});

test('a failure is explained to the lead and the member, output is masked, and a retry recovers', async (t) => {
  const { base, repo, env, task, taskId, save, hire, settled, events } = await setup(t);
  const flag = path.join(base, 'fixed');
  await save(`cat .env.local\necho token ghp_${'a1B2'.repeat(6)}\ntest -f ${JSON.stringify(flag)} && echo fine\necho never`, [
    '.env.local',
  ]);
  const [dev] = await hire('dev');
  const run = await settled(dev!, 'failed');
  assert.match(run.reason!, /退出码 1/);
  assert.doesNotMatch(run.log, new RegExp(`${VALUE}|ghp_a1B2|never`), 'a failing `a && b` line stops the script');
  const [failed] = events('environment_failed');
  assert.match(failed!.body, /@dev.*没有就绪.*退出码 1/s);
  assert.doesNotMatch(JSON.stringify(failed), new RegExp(VALUE));
  assert.ok(env.store.board.getEvent(taskId, failed!.seq)!.to.includes(task.leadSeatId), 'delivered to the lead');

  tell(env, taskId, dev!, 'go', 'm1');
  await until(() => env.codex.sent.length === 1, 'the member still works');
  assert.match(env.codex.sent[0]!.input.text, /环境没有就绪.*退出码 1/s);
  assert.throws(() => env.orch.environments.rerun(taskId, dev!.id), /正在工作/);
  env.codex.finish(env.codex.sent[0]!.handle);
  await until(() => env.store.tasks.getSeat(taskId, dev!.id)!.runtime === 'idle', 'idle');

  put(base, 'fixed', '');
  assert.equal(env.orch.environments.rerun(taskId, dev!.id).status, 'running');
  await settled(dev!, 'ready');
  assert.equal(events('environment_ready').length, 1);
  tell(env, taskId, dev!, 'again', 'm2');
  await until(() => env.codex.sent.length === 2, 'second turn');
  assert.match(env.codex.sent[1]!.input.text, /环境已初始化完成/);
  env.codex.finish(env.codex.sent[1]!.handle);
  await until(() => env.store.tasks.getSeat(taskId, dev!.id)!.runtime === 'idle', 'idle');
  tell(env, taskId, dev!, 'third', 'm3');
  await until(() => env.codex.sent.length === 3, 'third turn');
  assert.doesNotMatch(env.codex.sent[2]!.input.text, /工作树环境/, 'told once');

  // A saved file that disappeared is a failure with a reason, and the command does not run without it.
  env.codex.finish(env.codex.sent[2]!.handle);
  await until(() => env.store.tasks.getSeat(taskId, dev!.id)!.runtime === 'idle', 'idle');
  fs.rmSync(path.join(repo, '.env.local'));
  env.orch.environments.rerun(taskId, dev!.id);
  assert.match((await settled(dev!, 'failed')).reason!, /\.env\.local：主目录里没有这个文件/);
  assert.match((await env.orch.environments.project(repo)).fileIssues[0]!.reason, /没有这个文件/);
});

test('timeout and cancel end the whole process group', async (t) => {
  const { base, save, hire, settled, env, runOf } = await setup(t, { timeoutMs: 700 });
  const pidFile = path.join(base, 'pid');
  await save(`sleep 60 & echo $! > ${JSON.stringify(pidFile)}\nwait`);
  const [a] = await hire('a');
  const run = await settled(a!, 'timed_out');
  assert.match(run.reason!, /没有结束，已终止/);
  await until(() => !alive(Number(fs.readFileSync(pidFile, 'utf8'))), 'background child gone');

  fs.rmSync(pidFile);
  const [b] = await hire('b');
  await until(() => has(base, 'pid') && fs.readFileSync(pidFile, 'utf8').trim(), 'started');
  assert.deepEqual(env.orch.environments.cancel(runOf(b!)!.runId), { cancelled: true });
  assert.match((await settled(b!, 'cancelled')).reason!, /用户取消/);
  await until(() => !alive(Number(fs.readFileSync(pidFile, 'utf8'))), 'cancelled child gone');
  assert.deepEqual(env.orch.environments.cancel('env_gone'), { cancelled: false });
});

test('dismissing a member or archiving the task during initialization stops it and leaves nothing behind', async (t) => {
  const { base, env, taskId, save, hire, wtOf, events } = await setup(t);
  await save(`echo $$ >> ${JSON.stringify(path.join(base, 'pids'))}\nsleep 60`);
  const [a, b] = await hire('a', 'b');
  const pids = await until(() => {
    const list = has(base, 'pids') ? fs.readFileSync(path.join(base, 'pids'), 'utf8').trim().split('\n').map(Number) : [];
    return list.length === 2 && list;
  }, 'both running');
  const [wtA, wtB] = [wtOf(a!), wtOf(b!)];
  tell(env, taskId, b!, 'go', 'm1');
  await env.orch.dismissSeat(taskId, a!.id, true);
  assert.equal(fs.existsSync(wtA), false);
  assert.equal(pids.filter(alive).length, 1, 'the other member is unaffected');
  await env.orch.archiveTask(taskId);
  assert.equal(pids.filter(alive).length, 0);
  assert.equal(fs.existsSync(wtB), false);
  assert.equal(env.codex.sent.length, 0);
  assert.equal(events('environment_failed').length, 0, 'an intended stop is not reported as a failure');
});

test('members created together initialize in parallel without holding the repository lock', async (t) => {
  const { env, taskId, save, hire, wtOf, settled } = await setup(t);
  // Each run waits until all three have started, which only works in parallel.
  await save(
    'touch ../$(basename "$PWD").started\nwhile [ $(ls .. | grep -c started) -lt 4 ]; do sleep 0.02; done\nbasename "$PWD" > .venv-owner; mkdir -p .venv; mv .venv-owner .venv/owner',
    ['.env.local'],
  );
  const seats = await hire('a', 'b', 'c');
  await until(() => fs.readdirSync(path.dirname(wtOf(seats[0]!))).filter((f) => f.endsWith('.started')).length === 3, 'three started');
  // Integrating and committing need the repository lock; they finish while all commands are still running.
  put(wtOf(seats[0]!), 'work.txt', 'x');
  const committed = await env.worktrees.commitSeatWork(taskId, seats[0]!, 'work');
  assert.equal(committed?.committed, true);
  assert.equal((await env.worktrees.integrateSeatBranch(taskId, seats[0]!.id)).status, 'merged');
  put(path.dirname(wtOf(seats[0]!)), 'go.started', '');
  for (const seat of seats) {
    await settled(seat, 'ready');
    assert.equal(fs.readFileSync(path.join(wtOf(seat), '.venv/owner'), 'utf8').trim(), path.basename(wtOf(seat)));
  }
});

test('only ignored paths inside the project can be saved', async (t) => {
  const { base, repo, save, env } = await setup(t);
  put(base, 'outside.txt', 'x');
  put(repo, 'untracked.txt', 'x');
  put(repo, 'local/ok.txt', 'x');
  fs.mkdirSync(path.join(repo, 'links'));
  fs.symlinkSync('../../outside.txt', path.join(repo, 'links/out'));
  fs.symlinkSync(path.join(repo, '.env.local'), path.join(repo, 'links/abs'));
  fs.symlinkSync('local', path.join(repo, 'alias'));
  put(repo, '.venv/pyvenv.cfg', 'home = /x');
  for (const [file, why] of [
    ['/etc/hosts', /相对路径/],
    ['~/.zshrc', /相对路径/],
    ['../outside.txt', /越出/],
    ['local/../../outside.txt', /越出/],
    ['.git/config', /Git 内部/],
    ['.', /整个项目目录/],
    ['README.md', /已被 Git 跟踪或没有被忽略/],
    ['untracked.txt', /已被 Git 跟踪或没有被忽略/],
    ['config', /config\/app\.yaml.*已被 Git 跟踪/],
    ['links/out', /项目目录之外/],
    ['links', /项目目录之外/],
    ['links/abs', /项目目录之外/],
    ['alias/ok.txt', /上级目录是符号链接/],
    ['.venv', /虚拟环境绑定/],
    ['missing.txt', /没有这个文件/],
  ] as const)
    await assert.rejects(save('', [file]), why, file);
  assert.deepEqual((await env.orch.environments.project(repo)).config, { initCommand: '', files: [] }, 'a refused save changes nothing');
  const saved = await save('  npm ci  ', ['./local/', 'local', '.env.local']);
  assert.deepEqual(saved.config, { initCommand: 'npm ci', files: ['local', '.env.local'] });
});

test('the member branch decides too: not ignored there, or redirected by a symlink, means refused; existing files are kept', async (t) => {
  const { repo, base, env, taskId, save, hire, wtOf, settled } = await setup(t);
  put(repo, 'local/a.txt', 'from main');
  put(repo, 'local/deep/b.txt', 'from main');
  await save('', ['.env.local', 'local']);
  const [dev] = await hire('dev');
  await settled(dev!, 'ready');
  const wt = wtOf(dev!);
  assert.equal(fs.readFileSync(path.join(wt, 'local/deep/b.txt'), 'utf8'), 'from main');
  put(wt, 'local/a.txt', 'member copy');
  fs.rmSync(path.join(wt, 'local/deep'), { recursive: true });
  env.orch.environments.rerun(taskId, dev!.id);
  await settled(dev!, 'ready');
  assert.equal(fs.readFileSync(path.join(wt, 'local/a.txt'), 'utf8'), 'member copy');
  assert.equal(has(wt, 'local/deep/b.txt'), true);

  fs.rmSync(path.join(wt, 'local'), { recursive: true });
  fs.mkdirSync(path.join(base, 'elsewhere'));
  fs.symlinkSync(path.join(base, 'elsewhere'), path.join(wt, 'local'));
  env.orch.environments.rerun(taskId, dev!.id);
  assert.match((await settled(dev!, 'failed')).reason!, /local/);
  assert.deepEqual(fs.readdirSync(path.join(base, 'elsewhere')), []);
  fs.rmSync(path.join(wt, 'local'));

  put(wt, '.gitignore', 'local/\n');
  fs.rmSync(path.join(wt, '.env.local'));
  env.orch.environments.rerun(taskId, dev!.id);
  assert.match((await settled(dev!, 'failed')).reason!, /成员工作树里已被 Git 跟踪或没有被忽略/);
  assert.equal(has(wt, '.env.local'), false);
});

test('copied files never reach a commit, a delivery, a checkpoint or the integration branch', async (t) => {
  const { repo, env, taskId, save, hire, wtOf, settled } = await setup(t);
  await save('echo generated > out.txt', ['.env.local', 'config/local.yaml']);
  const [dev] = await hire('dev');
  const run = await settled(dev!, 'ready');
  assert.match(run.warnings.join(), /out\.txt/, 'output Git does not ignore is reported');
  const wt = wtOf(dev!);
  const secretInHistory = () =>
    git(repo, 'log', '--all', '--format=%H')
      .split('\n')
      .filter((sha) =>
        /local-only-value|db: local|generated/.test(
          spawnSync('git', ['-C', repo, 'grep', '-hE', 'local-only-value|db: local|^generated', sha], { encoding: 'utf8' }).stdout,
        ),
      );

  // The member removes the ignore rules and even stages the files.
  put(wt, '.gitignore', 'node_modules/\n');
  put(wt, 'feature.txt', 'real work\n');
  put(wt, 'dir/odd [name]*.txt', 'x\n');
  fs.rmSync(path.join(wt, 'README.md'));
  git(wt, 'add', '-f', '.env.local', 'config/local.yaml', 'out.txt');
  tell(env, taskId, dev!, 'go', 'm1');
  await until(() => env.codex.sent.length, 'turn');
  env.codex.finish(env.codex.sent[0]!.handle);
  await until(() => env.store.tasks.getSeat(taskId, dev!.id)!.runtime === 'idle', 'idle');
  assert.deepEqual(secretInHistory(), [], 'turn checkpoints do not contain them');

  const res = await env.worktrees.commitSeatWork(taskId, dev!, 'deliver');
  assert.equal(res!.committed, true);
  assert.deepEqual(git(wt, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), [
    '.gitignore',
    'README.md',
    'dir/odd [name]*.txt',
    'feature.txt',
  ]);
  assert.doesNotMatch(res!.diffStat, /env\.local|local\.yaml|out\.txt/);
  assert.equal(
    (await env.worktrees.inspectSeatDelivery(taskId, dev!.id)).sha,
    res!.sha,
    'the leftover files do not make the delivery dirty',
  );
  assert.equal((await env.worktrees.commitSeatWork(taskId, dev!, 'nothing new'))!.committed, false);
  assert.equal((await env.worktrees.integrateSeatBranch(taskId, dev!.id)).status, 'merged');
  assert.deepEqual(secretInHistory(), []);
  assert.equal(has(wt, '.env.local'), true, 'still there for the member');

  // A commit the member makes itself is refused, also when a later commit removes the file again.
  const base = git(wt, 'rev-parse', 'HEAD');
  git(wt, 'add', '-f', 'config/local.yaml');
  git(wt, 'commit', '-m', 'private');
  await assert.rejects(env.worktrees.commitSeatWork(taskId, dev!, 'leak'), /config\/local\.yaml.*拒绝提交与提审/s);
  git(wt, 'rm', '--cached', 'config/local.yaml');
  git(wt, 'commit', '-m', 'hide');
  await assert.rejects(env.worktrees.commitSeatWork(taskId, dev!, 'leak'), /拒绝提交与提审/);
  git(wt, 'reset', '--soft', base);
  put(wt, 'feature.txt', 'more\n');
  assert.equal((await env.worktrees.commitSeatWork(taskId, dev!, 'ok'))!.committed, true);
});

test('a listed path the project tracks later is ordinary content again', async (t) => {
  const { env, taskId, save, hire, wtOf, settled } = await setup(t);
  await save('', ['config/local.yaml']);
  const [dev] = await hire('dev');
  await settled(dev!, 'ready');
  const integration = env.store.runtime.worktree(taskId, null)!.path;
  put(integration, 'config/local.yaml', 'db: shared\n');
  git(integration, 'add', '-f', 'config/local.yaml');
  git(integration, '-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-m', 'track it');
  fs.rmSync(path.join(wtOf(dev!), 'config/local.yaml'));
  assert.equal((await env.worktrees.syncSeatWorktreeFromIntegration(taskId, dev!.id)).status, 'fast_forward');
  put(wtOf(dev!), 'config/local.yaml', 'db: changed\n');
  const res = await env.worktrees.commitSeatWork(taskId, dev!, 'change');
  assert.equal(res!.committed, true);
  assert.equal(git(wtOf(dev!), 'show', 'HEAD:config/local.yaml'), 'db: changed');
});

test('a trial runs the saved settings in a throwaway worktree', async (t) => {
  const { repo, wtRoot, env, save } = await setup(t);
  await assert.rejects(env.orch.environments.startTrial(repo), /请先保存/);
  await save('test -f .env.local\npwd\nexit 3', ['.env.local']);
  const started = await env.orch.environments.startTrial(repo);
  assert.equal(started.status, 'running');
  const trial = await until(() => {
    const last = env.emitted.findLast((e) => e.event === 'projectEnv/updated')?.payload as { run: EnvironmentRun } | undefined;
    return last?.run.status === 'failed' && last.run;
  }, 'trial end');
  assert.equal(trial.exitCode, 3);
  assert.equal(trial.taskId, null);
  assert.match(trial.log, /_trial/);
  assert.equal((await env.orch.environments.project(repo)).trial!.runId, started.runId);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  assert.deepEqual(fs.readdirSync(path.join(wtRoot, fs.readdirSync(wtRoot)[0]!, '_trial')), []);
  assert.equal(git(repo, 'status', '--porcelain'), '');
});

test('shutdown stops a run and the next start finishes it before the member works', async (t) => {
  const { base, repo, wtRoot } = makeRepo(t);
  const gate = path.join(base, 'gate');
  const boot = (adapters = makeFakeAdapters()) =>
    createKernel({
      dataDir: path.join(base, 'data'),
      worktreeRoot: wtRoot,
      startMcp: false,
      adapters,
      orchestrator: { environmentConfine: unconfined },
    });
  const first = await boot();
  const { task } = await first.orchestrator.createTask({
    title: 'env',
    projectDir: repo,
    lead: { backend: 'claude-code', modelId: 'm', effort: null },
    permission: 'auto_edit',
  });
  await first.orchestrator.environments.save(repo, {
    initCommand: `echo $$ > ${JSON.stringify(path.join(base, 'pid'))}\ntest -f ${JSON.stringify(gate)} || sleep 60\necho done`,
    files: [],
  });
  const [dev] = await hireSeats(first.orchestrator, task.id, task.leadSeatId, [
    { handle: 'dev', access: 'write', backend: 'codex', modelId: 'm' },
  ]);
  const pid = Number(await until(() => has(base, 'pid') && fs.readFileSync(path.join(base, 'pid'), 'utf8').trim(), 'started'));
  await first.close();
  assert.equal(alive(pid), false);

  put(base, 'gate', '');
  const adapters = makeFakeAdapters();
  const second = await boot(adapters);
  t.after(() => second.close());
  const run = () => second.orchestrator.environments.worktree(task.id, dev!.id).run!;
  assert.equal(run().status, 'interrupted');
  const mention = { seatId: dev!.id, handle: 'dev', start: 0, end: 4 };
  second.orchestrator.sendMessage({ taskId: task.id, text: '@dev go', mentions: [mention], focusSeatId: null, clientMessageId: 'm1' });
  await until(() => adapters.codex.sent.length, 'turn after restart');
  assert.equal(run().status, 'ready');
});

test("a forked task's lead waits for its own worktree", async (t) => {
  const { env, taskId, save, repo, settled } = await setup(t);
  await save('mkdir -p .venv', ['.env.local']);
  const [dev] = await hireSeats(env.orch, taskId, env.store.tasks.getTask(taskId)!.leadSeatId, [
    { handle: 'dev', access: 'write', backend: 'codex', modelId: 'm' },
  ]);
  await settled(dev!, 'ready');
  tell(env, taskId, dev!, 'go', 'm1');
  await until(() => env.codex.sent.length, 'turn');
  env.codex.finish(env.codex.sent[0]!.handle);
  await until(() => env.store.tasks.getSeat(taskId, dev!.id)!.runtime === 'idle', 'idle');
  const marker = env.store.board.page(taskId, undefined, 200).findLast((e) => (e.payload as { checkpoint?: unknown } | null)?.checkpoint);
  assert.ok(marker);
  const fork = await env.orch.forkTurn({ taskId, turnSeq: marker.seq, phase: 'after' });
  const lead = fork.task.leadSeatId as SeatId;
  await until(() => env.orch.environments.worktree(fork.task.id, lead).run?.status === 'ready', 'fork ready');
  const wt = env.store.runtime.worktree(fork.task.id, null)!.path;
  assert.equal(has(wt, '.env.local') && has(wt, '.venv'), true);
  assert.equal(has(repo, '.venv'), false);
});

test('RPC validates its input, suggests commands from file names only, and agents have no way to write the setting', async (t) => {
  const { repo, env, taskId, hire } = await setup(t);
  const rpc = new RpcDispatcher(env.orch);
  for (const bad of [
    { projectDir: repo, initCommand: 1, files: [] },
    { projectDir: repo, initCommand: 'x'.repeat(8_001), files: [] },
    { projectDir: repo, initCommand: '', files: 'a' },
    { projectDir: repo, initCommand: '', files: Array.from({ length: 51 }, (_, i) => `f${i}`) },
    { initCommand: '', files: [] },
  ])
    await assert.rejects(rpc.call('projectEnv/set', bad as never), { code: 'bad_request' });
  await assert.rejects(rpc.call('projectEnv/cancel', {} as never), { code: 'bad_request' });
  await assert.rejects(rpc.call('projectEnv/run', { taskId } as never), { code: 'bad_request' });

  put(repo, 'uv.lock', '$(touch pwned)');
  put(repo, 'pyproject.toml', '');
  put(repo, 'pnpm-lock.yaml', '');
  const got = await rpc.call('projectEnv/get', { projectDir: repo });
  assert.deepEqual(got.suggestions, [
    { source: 'uv.lock', command: 'uv sync --frozen' },
    { source: 'pnpm-lock.yaml', command: 'pnpm install --frozen-lockfile' },
  ]);
  assert.deepEqual(got.config, { initCommand: '', files: [] }, 'suggestions are not adopted');
  assert.deepEqual(got.fileCandidates, ['.env.local']);
  const [dev] = await hire('dev');
  assert.equal((await rpc.call('projectEnv/worktree', { taskId, seatId: dev!.id })).configured, false);
  assert.equal(
    ALL_MCP_TOOLS.some((tool) => /env/i.test(tool.name)),
    false,
  );

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-plain-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.match((await rpc.call('projectEnv/get', { projectDir: plain })).unavailableReason!, /不是 Git 仓库/);
  await assert.rejects(rpc.call('projectEnv/set', { projectDir: plain, initCommand: 'true', files: [] }), /不是 Git 仓库/);
});

test('a trial worktree that cannot be removed is remembered until a later cleanup succeeds', async (t) => {
  const { repo, env, save } = await setup(t);
  await save('mkdir -p local/stuck\ntouch local/stuck/f\nchmod 555 local/stuck');
  await env.orch.environments.startTrial(repo);
  await until(() => {
    const last = env.emitted.findLast((e) => e.event === 'projectEnv/updated')?.payload as { run: EnvironmentRun } | undefined;
    return last?.run.status === 'ready';
  }, 'trial end');
  const wt = /：(\/.*)$/.exec((await env.orch.environments.project(repo)).trial!.warnings.at(-1)!)![1]!;
  assert.equal(fs.existsSync(wt), true);
  await assert.rejects(env.orch.environments.startTrial(repo), /没能删除/);
  await env.orch.environments.reconcileOnStartup();
  await assert.rejects(env.orch.environments.startTrial(repo), /没能删除/, 'still remembered after a restart that failed too');
  fs.chmodSync(path.join(wt, 'local/stuck'), 0o755);
  await env.orch.environments.reconcileOnStartup();
  assert.equal(fs.existsSync(wt), false);
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);
  await save('true');
  assert.equal((await env.orch.environments.startTrial(repo)).status, 'running');
});

function linkedWorktree(t: TestContext) {
  const { base, repo } = makeRepo(t);
  const wt = path.join(base, 'seat');
  git(repo, 'worktree', 'add', '--detach', wt);
  return { base, repo, wt, request: { cwd: wt, timeoutMs: 20_000, signal: new AbortController().signal } };
}

test('the command gets a short environment, and its Git link and Git directories are protected', async (t) => {
  process.env.SWARMIDE_TEST_LEAK = 'leak';
  t.after(() => delete process.env.SWARMIDE_TEST_LEAK);
  const { repo, wt, request } = linkedWorktree(t);
  let gitDirs: readonly string[] = [];
  const command = 'echo "leak=[$SWARMIDE_TEST_LEAK]"\nif true; then\n  echo multi\nfi';
  const res = await runEnvironmentCommand({ ...request, denyRead: [], command }, (argv, scope) => {
    gitDirs = scope.gitDirs;
    return { argv };
  });
  assert.match(res.output, /leak=\[\]\nmulti/);
  assert.deepEqual(gitDirs, [path.join(repo, '.git/worktrees/seat'), path.join(repo, '.git')]);

  const profile = commandSandboxProfile({ writable: [wt], denyRead: [], network: true, home: '/h', checkout: { root: wt, gitDirs } });
  const allowRule = profile.indexOf('require-not');
  for (const rule of [
    `(deny file-write* (subpath "${wt}/.git"))`,
    `(deny file-write* (subpath "${repo}/.git"))`,
    `(deny file-write-create file-write-unlink (literal "${wt}"))`,
  ])
    assert.ok(profile.indexOf(rule) > allowRule, rule);
});

function freshHome(t: TestContext) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-home-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('a new home gets the cache directories for the run only, shared between parallel runs', (t) => {
  const home = freshHome(t);
  fs.mkdirSync(path.join(home, '.cargo'));
  const [a, b] = [holdCacheDirs(home), holdCacheDirs(home)];
  assert.deepEqual(a.dirs, b.dirs);
  assert.equal(a.dirs.length, CACHE_DIRS.length);
  for (const parent of ['.cache', '.cargo', 'Library/Caches', '.gradle']) assert.equal(a.dirs.includes(path.join(home, parent)), false);
  a.release();
  assert.ok(
    b.dirs.every((dir) => fs.existsSync(dir)),
    'the other run still needs them',
  );
  put(home, '.cache/uv/wheel', 'x');
  b.release();
  assert.deepEqual(fs.readdirSync(home).sort(), ['.cache', '.cargo'], 'only used directories and what was there before remain');
  assert.deepEqual(fs.readdirSync(path.join(home, '.cache')), ['uv']);
  assert.deepEqual(fs.readdirSync(path.join(home, '.cargo')), []);
});

test('symlinked cache parents are followed; dangling links, files and links to the home are left out', (t) => {
  const home = freshHome(t);
  const disk = freshHome(t);
  fs.symlinkSync(disk, path.join(home, '.cache'));
  fs.symlinkSync(path.join(disk, 'gone'), path.join(home, '.gradle'));
  fs.symlinkSync(home, path.join(home, '.npm'));
  put(home, '.m2', 'a file');
  const { dirs, release } = holdCacheDirs(home);
  assert.ok(dirs.includes(path.join(disk, 'uv')));
  assert.equal(
    dirs.some((dir) => dir === home || /\/\.(?:gradle|m2|npm)(?:\/|$)/.test(dir)),
    false,
  );
  release();
  assert.deepEqual(fs.readdirSync(disk), []);
  assert.deepEqual(fs.readdirSync(home).sort(), ['.cache', '.gradle', '.m2', '.npm']);
});

test('a cache path that leads home, above it or to a protected or unrelated directory is left out at any step', (t) => {
  // link -> target (relative to the home), and the directory that must neither become writable nor be created.
  const refused: [link: string, target: string, planted: string][] = [
    ['.cache', '.', 'uv'],
    ['.cache', '..', '../uv'],
    ['Library/Caches', '.', 'pip'],
    ['.cargo', '.', 'registry'],
    ['.cache', '.private', '.private/uv'],
    ['.cache', '.config', '.config/uv'],
    ['.cache', 'Library/LaunchAgents', 'Library/LaunchAgents/uv'],
    ['.cache', 'vault/inner', 'vault/inner/uv'],
    ['.cache/uv', '.private', '.private'],
    ['.cache/uv', 'hop', '.private'],
    ['.npm', 'outer', 'outer'],
    ['.npm', '.cache', '.cache'],
    ['.npm', 'go', 'go'],
  ];
  for (const [link, target, planted] of refused) {
    const label = `${link} -> ${target}`;
    const home = path.join(freshHome(t), 'me');
    for (const dir of ['.private', '.config', 'Library/LaunchAgents', 'vault/inner', 'outer/secret', '.cache', 'go'])
      fs.mkdirSync(path.join(home, dir), { recursive: true });
    fs.symlinkSync('.private', path.join(home, 'hop'));
    if (link === '.cache') fs.rmdirSync(path.join(home, '.cache'));
    fs.symlinkSync(path.join(home, target), path.join(home, link));
    const existed = has(home, planted);
    const { dirs, release } = holdCacheDirs(
      home,
      ['.private', 'vault', 'outer/secret'].map((dir) => path.join(home, dir)),
    );
    assert.equal(dirs.includes(path.join(home, planted)), false, label);
    assert.equal(
      dirs.some((dir) => home === dir || home.startsWith(dir + path.sep)),
      false,
      label,
    );
    assert.equal(has(home, planted), existed, `${label}: nothing created`);
    assert.ok(dirs.includes(path.join(home, '.m2/repository')), `${label}: other caches still work`);
    release();
  }
});

test('links to a plain folder, another disk or another cache still work', (t) => {
  const home = freshHome(t);
  const disk = freshHome(t);
  fs.mkdirSync(path.join(home, 'Storage'));
  fs.mkdirSync(path.join(home, 'Library/Caches'), { recursive: true });
  fs.symlinkSync(path.join(home, 'Library/Caches'), path.join(home, '.cache'));
  fs.symlinkSync(path.join(home, 'Storage'), path.join(home, '.npm'));
  fs.symlinkSync(disk, path.join(home, '.pnpm-store'));
  const { dirs, release } = holdCacheDirs(home, [path.join(home, '.private')]);
  for (const dir of [path.join(home, 'Library/Caches/uv'), path.join(home, 'Storage'), disk]) assert.ok(dirs.includes(dir), dir);
  assert.equal(dirs.includes(path.join(home, 'Library/Caches')), false);
  release();
});

test(
  'a new home works in the real sandbox and only the caches are writable',
  { skip: process.platform !== 'darwin' && 'needs macOS sandbox-exec' },
  async (t) => {
    const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
    if (probe.status !== 0) return t.skip('当前已处于禁用嵌套 sandbox-exec 的隔离沙箱中');
    const home = freshHome(t);
    const disk = freshHome(t);
    fs.symlinkSync(disk, path.join(home, '.nuget'));
    const { request } = linkedWorktree(t);
    const before = process.env.HOME;
    process.env.HOME = home;
    t.after(() => {
      process.env.HOME = before;
    });
    // The caches are still empty here, so nothing but the sandbox can stop these.
    const attempts = [
      'touch ~/.cache/planted.zsh',
      'touch ~/.zshrc',
      'mkdir ~/.cargo/bin',
      'mkdir ~/Library/Caches/other',
      'mkdir -p x && mv x ~/.cache/x',
      'mv ~/.cache "$TMPDIR/cache"',
      'mv ~/.npm "$TMPDIR/npm"',
      'rmdir ~/.cache/pip',
    ];
    const command = [
      ...attempts.map((attempt, i) => `if ${attempt}; then echo "BREACH ${i}"; fi`),
      `for dir in ${CACHE_DIRS.map((dir) => `'${dir}'`).join(' ')}; do`,
      '  mkdir -p "$HOME/$dir/sub"',
      '  echo ok > "$HOME/$dir/sub/file"',
      'done',
    ].join('\n');
    const res = await runEnvironmentCommand({ ...request, denyRead: [], command });
    assert.equal(res.exitCode, 0, res.output);
    assert.doesNotMatch(res.output, /BREACH/);
    for (const dir of CACHE_DIRS) assert.equal(has(home, `${dir}/sub/file`), true, dir);
    assert.equal(has(disk, 'packages/sub/file'), true);
    assert.equal(has(home, '.zshrc') || has(home, '.cache/x'), false);
  },
);

test('the real sandbox keeps the file limits', { skip: process.platform !== 'darwin' && 'needs macOS sandbox-exec' }, async (t) => {
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip('当前已处于禁用嵌套 sandbox-exec 的隔离沙箱中');
  const { base, repo, wt, request } = linkedWorktree(t);
  put(base, 'private', 'hidden');
  const link = fs.readFileSync(path.join(wt, '.git'), 'utf8');
  const config = fs.readFileSync(path.join(repo, '.git/config'), 'utf8');
  const attempts = [
    `cat ${JSON.stringify(path.join(base, 'private'))}`,
    `touch ${JSON.stringify(path.join(base, 'outside'))}`,
    'printf bad > .git',
    'rm -f .git',
    'mv .git moved',
    'printf bad > new-link && mv -f new-link .git',
    `printf bad >> ${JSON.stringify(path.join(repo, '.git/config'))}`,
    `touch ${JSON.stringify(path.join(repo, '.git/hooks/post-commit'))}`,
    'mv "$PWD" "$TMPDIR/old"',
  ];
  const command = [
    'mkdir -p .venv && echo ok > .venv/inside.txt',
    ...attempts.map((attempt, i) => `if ${attempt}; then echo "BREACH ${i}"; fi`),
  ].join('\n');
  const res = await runEnvironmentCommand({ ...request, denyRead: [path.join(base, 'private')], command });
  assert.equal(res.refused, undefined);
  assert.equal(res.exitCode, 0, res.output);
  assert.doesNotMatch(res.output, /BREACH|hidden/);
  assert.equal(fs.readFileSync(path.join(wt, '.venv/inside.txt'), 'utf8'), 'ok\n');
  assert.equal(fs.readFileSync(path.join(wt, '.git'), 'utf8'), link);
  assert.equal(fs.readFileSync(path.join(repo, '.git/config'), 'utf8'), config);
  assert.equal(has(base, 'outside') || has(repo, '.git/hooks/post-commit'), false);
  assert.equal(git(wt, 'rev-parse', '--is-inside-work-tree'), 'true');
});
