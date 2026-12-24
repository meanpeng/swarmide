import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  batchCheckTimeoutMs,
  hasMatchingDependencies,
  isSafeReviewCheckFilter,
  MAX_BATCH_CHECK_TIMEOUT_MS,
  PER_CHECK_TIMEOUT_MS,
  reviewCheckCommand,
  runReviewCheck,
} from '../src/orchestrator/checks/review-check-runner';
import { gitOrThrow } from '../src/worktree/git';
import { kernelPkgDir } from './helpers/replay';

const pkg = (version: string) => ({ version, resolved: `https://registry.example.invalid/pkg-${version}.tgz` });
const kept = { '': { name: 'example', version: '1.0.0' }, 'node_modules/keep': pkg('1.0.0') };
const full = { ...kept, 'node_modules/removed': pkg('1.0.0') };
const manifest = {
  name: 'example',
  version: '1.0.0',
  scripts: {
    test: 'review-fixture-check',
    'test:missing': 'review-fixture-does-not-exist',
    'test:pty': 'node pty-error.cjs',
  },
};

function writeLock(dir: string, packages: Record<string, unknown>, file = 'package-lock.json'): void {
  fs.writeFileSync(path.join(dir, file), JSON.stringify({ lockfileVersion: 3, packages }));
}

function install(dir: string, name: string, version: string): string {
  const dest = path.join(dir, 'node_modules', name);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({ name, version }));
  return dest;
}

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-reuse-test-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'local'),
    snapshot = path.join(root, 'snapshot');
  for (const dir of [repo, snapshot]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
  }
  return { repo, snapshot };
}

async function reuseRejection(repo: string, snapshot: string): Promise<string> {
  const match = await hasMatchingDependencies(repo, snapshot);
  assert.ok('reason' in match, 'expected dependency reuse to be rejected');
  return match.reason;
}

test('dependency reuse accepts a lockfile subset and checks locked source and actual installed version', async (t) => {
  const { repo, snapshot } = fixture(t);
  writeLock(repo, full);
  install(repo, 'keep', '1.0.0');
  writeLock(snapshot, kept);
  assert.deepEqual(await hasMatchingDependencies(repo, snapshot), { roots: [''] });

  writeLock(snapshot, { ...kept, 'node_modules/added': pkg('1.0.0') });
  assert.match(await reuseRejection(repo, snapshot), /新增、升级/);
  writeLock(snapshot, { ...kept, 'node_modules/keep': pkg('2.0.0') });
  assert.match(await reuseRejection(repo, snapshot), /新增、升级/);
  writeLock(snapshot, { ...kept, 'node_modules/keep': { ...pkg('1.0.0'), resolved: 'https://mirror.example.invalid/pkg.tgz' } });
  assert.match(await reuseRejection(repo, snapshot), /锁定来源变化/);

  writeLock(snapshot, kept);
  install(repo, 'keep', '0.9.0');
  assert.match(await reuseRejection(repo, snapshot), /已安装版本不匹配/);
  fs.rmSync(path.join(repo, 'node_modules', 'keep'), { recursive: true });
  assert.match(await reuseRejection(repo, snapshot), /缺少候选所需的包/);
});

test('dependency reuse validates workspace links and permits omitted optional packages from the same lock', async (t) => {
  const { repo, snapshot } = fixture(t);
  const packages = {
    ...kept,
    'node_modules/optional': { ...pkg('1.0.0'), optional: true, os: ['openbsd'] },
    'node_modules/workspace': { resolved: 'packages/workspace', link: true },
    'packages/workspace': { version: '1.0.0' },
    'packages/workspace/node_modules/nested': pkg('2.0.0'),
  };
  for (const dir of [repo, snapshot]) {
    fs.mkdirSync(path.join(dir, 'packages', 'workspace'), { recursive: true });
    writeLock(dir, packages, 'npm-shrinkwrap.json');
  }
  install(repo, 'keep', '1.0.0');
  install(path.join(repo, 'packages', 'workspace'), 'nested', '2.0.0');
  const link = path.join(repo, 'node_modules', 'workspace');
  fs.symlinkSync('../packages/workspace', link);
  assert.deepEqual(await hasMatchingDependencies(repo, snapshot), { roots: ['', 'packages/workspace'] });
  fs.unlinkSync(link);
  fs.symlinkSync(path.join(repo, 'packages', 'workspace'), link);
  assert.match(await reuseRejection(repo, snapshot), /无法复用/);
});

test('dependency reuse permits an omitted devOptional package only when both locks allow omission', async (t) => {
  const { repo, snapshot } = fixture(t);
  const devOptional = { ...kept, 'node_modules/maybe': { ...pkg('1.0.0'), devOptional: true } };
  const required = { ...kept, 'node_modules/maybe': pkg('1.0.0') };
  install(repo, 'keep', '1.0.0');
  writeLock(repo, devOptional);
  writeLock(snapshot, devOptional);
  assert.deepEqual(await hasMatchingDependencies(repo, snapshot), { roots: [''] });

  writeLock(snapshot, required);
  assert.match(await reuseRejection(repo, snapshot), /缺少候选所需的包/);
  writeLock(repo, required);
  writeLock(snapshot, devOptional);
  assert.match(await reuseRejection(repo, snapshot), /缺少候选所需的包/);
});

test(
  'sandbox reuses installed dependencies after a lockfile deletion and explains incompatible changes',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const { repo } = fixture(t);
    await gitOrThrow(repo, ['init', '-b', 'main']);
    await gitOrThrow(repo, ['config', 'user.name', 'Test']);
    await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    fs.writeFileSync(
      path.join(repo, 'pty-error.cjs'),
      "class UnixTerminal { constructor() { throw Error('posix_spawnp failed.'); } }\nnew UnixTerminal();\n",
    );
    writeLock(repo, full);
    await gitOrThrow(repo, ['add', '.']);
    await gitOrThrow(repo, ['commit', '-m', 'local dependencies']);
    const installed = install(repo, 'keep', '1.0.0');
    install(repo, 'removed', '1.0.0');
    fs.writeFileSync(path.join(installed, 'cli'), '#!/bin/sh\nprintf "fixture check passed\\n"\n', { mode: 0o755 });
    fs.mkdirSync(path.join(repo, 'node_modules', '.bin'));
    fs.symlinkSync('../keep/cli', path.join(repo, 'node_modules', '.bin', 'review-fixture-check'));
    const candidate = async (packages: Record<string, unknown>, label: string) => {
      writeLock(repo, packages);
      await gitOrThrow(repo, ['add', 'package-lock.json']);
      await gitOrThrow(repo, ['commit', '-m', label]);
      const sha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
      writeLock(repo, full);
      return sha;
    };
    const subset = await candidate(kept, 'removed package');
    const addedPackages = { ...kept, 'node_modules/added': pkg('1.0.0') };
    const added = await candidate(addedPackages, 'added package');
    const upgraded = await candidate({ ...kept, 'node_modules/keep': pkg('2.0.0') }, 'upgraded package');
    const copies: string[] = [];
    const run = (sha: string, script = 'test', depSources = [repo]) =>
      runReviewCheck(
        repo,
        sha,
        script,
        new AbortController().signal,
        async (src, dst) => {
          copies.push(src);
          await fsp.cp(path.join(src, 'node_modules'), path.join(dst, 'node_modules'), { recursive: true, verbatimSymlinks: true });
          await fsp.writeFile(path.join(dst, 'outside-dependencies.txt'), 'should not be in sandbox');
          return ['node_modules', 'outside-dependencies.txt'];
        },
        { depSources },
      );

    const passing = await run(subset);
    assert.equal(passing.status, 'passed', passing.output);
    assert.match(passing.output, /fixture check passed/);
    assert.deepEqual(copies, [repo]);
    for (const incompatible of [added, upgraded]) {
      const result = await run(incompatible);
      assert.equal(result.status, 'unavailable', result.output);
      assert.match(result.output, /新增、升级或锁定来源变化，无法复用本机 node_modules/);
    }
    assert.deepEqual(copies, [repo]);

    const integration = path.join(path.dirname(repo), 'integration');
    const author = path.join(path.dirname(repo), 'author');
    for (const dir of [integration, author]) {
      await fsp.mkdir(dir);
      writeLock(dir, addedPackages);
      const keep = install(dir, 'keep', '1.0.0');
      install(dir, 'added', '1.0.0');
      await fsp.writeFile(
        path.join(keep, 'cli'),
        `#!/bin/sh
test ! -e outside-dependencies.txt && printf '%s\\n' '${path.basename(dir)} dependencies used'
`,
        { mode: 0o755 },
      );
      await fsp.mkdir(path.join(dir, 'node_modules', '.bin'));
      await fsp.symlink('../keep/cli', path.join(dir, 'node_modules', '.bin', 'review-fixture-check'));
    }
    const depSources = [repo, path.join(path.dirname(repo), 'missing'), integration, author];
    const res = await run(added, 'test', depSources);
    assert.equal(res.status, 'passed', res.output);
    assert.match(res.output, /integration dependencies used/);
    assert.deepEqual(copies.splice(0), [repo, integration]);

    await fsp.rm(path.join(integration, 'node_modules', 'added'), { recursive: true });
    const fallback = await run(added, 'test', depSources);
    assert.equal(fallback.status, 'passed', fallback.output);
    assert.match(fallback.output, /author dependencies used/);
    const fromRoot = await run(subset, 'test', depSources);
    assert.equal(fromRoot.status, 'passed', fromRoot.output);
    assert.match(fromRoot.output, /fixture check passed/);
    assert.deepEqual(copies, [author, repo]);

    const missing = await run(subset, 'test:missing');
    assert.equal(missing.status, 'unavailable');
    assert.match(missing.output, /检查所需的命令或模块不可用/);
    assert.doesNotMatch(missing.output, /无法复用|未复用/);

    const pty = await run(subset, 'test:pty');
    assert.equal(pty.status, 'failed', 'a check the sandbox blocks is reported as failed, without guessing why');
  },
);

test('kernel test runner script honors review-check filters, preserves unfiltered runs, and fails loudly on unmatched filters', async (t) => {
  const pkgDir = kernelPkgDir();
  const kernelPkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.equal(kernelPkg.scripts.test, 'node scripts/build.mjs && node scripts/test.mjs');
  assert.equal(kernelPkg.scripts['test:readonly'], 'node scripts/build.mjs --test-readonly');

  for (const safe of [
    'prompt-tool-budget',
    'prompt-tool-budget.test.ts',
    'test/prompt-tool-budget.test.ts',
    'packages/kernel/test/prompt-tool-budget.test.ts',
    'review-*.test.ts',
    'alpha nested/sub-case',
  ]) {
    assert.equal(isSafeReviewCheckFilter(safe), true, `expected safe filter: ${safe}`);
  }
  for (const unsafe of ['', '   ', '-p', '--test-name-pattern=x', '/etc/passwd', '~/x', '../x', 'a;whoami']) {
    assert.equal(isSafeReviewCheckFilter(unsafe), false, `expected unsafe filter rejected: ${unsafe}`);
  }
  assert.equal(
    reviewCheckCommand('test', { workspace: '@swarmide/kernel', filter: 'prompt-tool-budget' }),
    'npm run test --workspace=@swarmide/kernel -- prompt-tool-budget',
  );

  const testScript = path.join(pkgDir, 'scripts/test.mjs');
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-kernel-runner-test-'));
  t.after(() => fs.rmSync(distDir, { recursive: true, force: true }));
  const testDistRoot = path.join(distDir, 'packages/kernel/test');
  fs.mkdirSync(path.join(testDistRoot, 'nested'), { recursive: true });
  fs.writeFileSync(
    path.join(testDistRoot, 'prompt-tool-budget.test.js'),
    "import test from 'node:test';\ntest('budget pass', () => { console.log('ALPHA_BUDGET_OK'); });\n",
  );
  fs.writeFileSync(
    path.join(testDistRoot, 'nested/sub-case.test.js'),
    "import test from 'node:test';\ntest('nested pass', () => { console.log('NESTED_SUB_OK'); });\n",
  );
  fs.writeFileSync(
    path.join(testDistRoot, 'socket-e2e.test.js'),
    "import test from 'node:test';\ntest('full suite trap', () => { throw new Error('UNEXPECTED_FULL_SUITE_RUN'); });\n",
  );

  const runRunner = (args: string[]) =>
    spawnSync(process.execPath, [testScript, ...args], {
      cwd: pkgDir,
      encoding: 'utf8',
      env: { ...process.env, SWARMIDE_KERNEL_DIST_DIR: distDir },
    });

  // 1. Unfiltered runs all test files (hits socket-e2e trap -> non-zero)
  const full = runRunner([]);
  assert.notEqual(full.status, 0);
  assert.match(`${full.stdout}\n${full.stderr}`, /UNEXPECTED_FULL_SUITE_RUN/);

  // 1b. Space-separated Node CLI value flags without file filters must run the full suite (never treat flag value as a filter!)
  const fullWithConcurrency = runRunner(['--test-concurrency', '2']);
  assert.notEqual(fullWithConcurrency.status, 0);
  assert.doesNotMatch(`${fullWithConcurrency.stdout}\n${fullWithConcurrency.stderr}`, /未匹配到任何测试文件/);
  assert.match(`${fullWithConcurrency.stdout}\n${fullWithConcurrency.stderr}`, /UNEXPECTED_FULL_SUITE_RUN/);

  // Passing dist without the trap verifies space-separated value flags succeed end-to-end both alone and with a file filter
  const passingDist = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-kernel-runner-pass-'));
  t.after(() => fs.rmSync(passingDist, { recursive: true, force: true }));
  const passingTestRoot = path.join(passingDist, 'packages/kernel/test');
  fs.mkdirSync(passingTestRoot, { recursive: true });
  fs.writeFileSync(
    path.join(passingTestRoot, 'one.test.js'),
    "import test from 'node:test';\ntest('alpha check', () => { console.log('PASS_ONE_ALPHA'); });\ntest('beta check', () => { console.log('PASS_ONE_BETA'); });\n",
  );
  fs.writeFileSync(
    path.join(passingTestRoot, 'two.test.js'),
    "import test from 'node:test';\ntest('gamma check', () => { console.log('PASS_TWO_GAMMA'); });\n",
  );
  const runPassing = (args: string[]) =>
    spawnSync(process.execPath, [testScript, ...args], {
      cwd: pkgDir,
      encoding: 'utf8',
      env: { ...process.env, SWARMIDE_KERNEL_DIST_DIR: passingDist },
    });

  const concurrencyOnly = runPassing(['--test-concurrency', '2']);
  assert.equal(concurrencyOnly.status, 0, concurrencyOnly.stderr);
  assert.match(concurrencyOnly.stdout, /PASS_ONE_ALPHA/);
  assert.match(concurrencyOnly.stdout, /PASS_TWO_GAMMA/);

  const patternOnly = runPassing(['--test-concurrency', '1', '--test-name-pattern', 'alpha check']);
  assert.equal(patternOnly.status, 0, patternOnly.stderr);
  assert.match(patternOnly.stdout, /PASS_ONE_ALPHA/);
  assert.doesNotMatch(patternOnly.stdout, /PASS_ONE_BETA|PASS_TWO_GAMMA/);

  const concurrencyPlusFilter = runPassing(['--test-concurrency', '2', 'one']);
  assert.equal(concurrencyPlusFilter.status, 0, concurrencyPlusFilter.stderr);
  assert.match(concurrencyPlusFilter.stdout, /PASS_ONE_ALPHA/);
  assert.doesNotMatch(concurrencyPlusFilter.stdout, /PASS_TWO_GAMMA/);

  // 1c. A file that leaks a live handle still exits, and a hung test fails on the default timeout instead of hanging the run.
  const hangDist = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-kernel-runner-hang-'));
  t.after(() => fs.rmSync(hangDist, { recursive: true, force: true }));
  const hangRoot = path.join(hangDist, 'packages/kernel/test');
  fs.mkdirSync(hangRoot, { recursive: true });
  fs.writeFileSync(
    path.join(hangRoot, 'leak.test.js'),
    "import test from 'node:test';\ntest('leaks a handle', () => { setInterval(() => {}, 1000); });\n",
  );
  fs.writeFileSync(
    path.join(hangRoot, 'hang.test.js'),
    "import test from 'node:test';\ntest('never settles', () => new Promise(() => { setInterval(() => {}, 1000); }));\n",
  );
  const runHang = (args: string[]) =>
    spawnSync(process.execPath, [testScript, ...args], {
      cwd: pkgDir,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, SWARMIDE_KERNEL_DIST_DIR: hangDist },
    });
  const leak = runHang(['leak']);
  assert.equal(leak.signal, null, 'a leaked handle must not keep the run alive');
  assert.equal(leak.status, 0, leak.stderr);
  const hung = runHang(['--test-timeout=500', 'hang']);
  assert.equal(hung.signal, null, 'a hung test must not keep the run alive');
  assert.notEqual(hung.status, 0);
  assert.match(`${hung.stdout}\n${hung.stderr}`, /timed out after 500ms/);

  // 2. Single-filter forms run ONLY the matching file, never socket-e2e
  for (const filterArg of [
    'prompt-tool-budget',
    'prompt-tool-budget.test.ts',
    'prompt-tool-budget.test.js',
    'test/prompt-tool-budget.test.ts',
    'packages/kernel/test/prompt-tool-budget.test.ts',
    'dist/packages/kernel/test/prompt-tool-budget.test.js',
    'prompt-tool*',
  ]) {
    const res = runRunner([filterArg]);
    assert.equal(res.status, 0, `${filterArg} failed: ${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /ALPHA_BUDGET_OK/);
    assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /UNEXPECTED_FULL_SUITE_RUN|NESTED_SUB_OK/);
  }

  // 3. Nested path filter & multi-filter combination
  const nestedOnly = runRunner(['test/nested/sub-case.test.ts']);
  assert.equal(nestedOnly.status, 0, nestedOnly.stderr);
  assert.match(nestedOnly.stdout, /NESTED_SUB_OK/);
  assert.doesNotMatch(nestedOnly.stdout, /ALPHA_BUDGET_OK|UNEXPECTED_FULL_SUITE_RUN/);

  const multi = runRunner(['prompt-tool-budget', 'nested/sub-case']);
  assert.equal(multi.status, 0, multi.stderr);
  assert.match(multi.stdout, /ALPHA_BUDGET_OK/);
  assert.match(multi.stdout, /NESTED_SUB_OK/);
  assert.doesNotMatch(multi.stdout, /UNEXPECTED_FULL_SUITE_RUN/);

  // 4. Unmatched filter (alone or alongside a valid one) exits non-zero cleanly with explanation
  for (const badArgs of [['nonexistent-test'], ['prompt-tool-budget', 'nonexistent-test'], ['test/']]) {
    const bad = runRunner(badArgs);
    assert.notEqual(bad.status, 0, `expected failure for ${badArgs.join(' ')}`);
    assert.match(bad.stderr, /未匹配到任何测试文件/);
    assert.doesNotMatch(bad.stdout, /UNEXPECTED_FULL_SUITE_RUN/);
  }
});

test(
  'sandboxed review check honors kernel test filter on macOS',
  {
    skip: process.platform !== 'darwin',
  },
  async (t) => {
    const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' });
    if (probe.status !== 0 && /Operation not permitted|sandbox_apply/i.test(probe.stderr)) {
      t.skip('当前已处于禁用嵌套 sandbox-exec 的隔离沙箱中');
      return;
    }

    const testScript = path.join(kernelPkgDir(), 'scripts/test.mjs');
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-filter-sandbox-'));
    t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
    const wsDir = path.join(repo, 'packages/kernel');
    fs.mkdirSync(path.join(wsDir, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'dist/packages/kernel/test'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'root', private: true, workspaces: ['packages/kernel'] }));
    fs.writeFileSync(
      path.join(wsDir, 'package.json'),
      JSON.stringify({ name: '@swarmide/kernel', private: true, type: 'module', scripts: { test: 'node scripts/test.mjs' } }),
    );
    fs.copyFileSync(testScript, path.join(wsDir, 'scripts/test.mjs'));
    fs.writeFileSync(
      path.join(wsDir, 'dist/packages/kernel/test/alpha.test.js'),
      "import test from 'node:test';\ntest('isolated pass', () => { console.log('SANDBOX_ALPHA_PASS'); });\n",
    );
    fs.writeFileSync(
      path.join(wsDir, 'dist/packages/kernel/test/socket-fail.test.js'),
      "import test from 'node:test';\nimport net from 'node:net';\ntest('socket fails in sandbox', async () => { await new Promise((res, rej) => { const s = net.createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { s.close(); res(); }); }); });\n",
    );
    await gitOrThrow(repo, ['init', '-b', 'main']);
    await gitOrThrow(repo, ['config', 'user.name', 'Test']);
    await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
    await gitOrThrow(repo, ['add', '-A']);
    await gitOrThrow(repo, ['commit', '-m', 'fixture']);
    const sha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
    const noDeps = async () => [];

    const filteredPass = await runReviewCheck(repo, sha, 'test', new AbortController().signal, noDeps, {
      workspace: '@swarmide/kernel',
      filter: 'alpha',
    });
    assert.equal(filteredPass.status, 'passed', filteredPass.output);
    assert.match(filteredPass.output, /SANDBOX_ALPHA_PASS/);

    const filteredMissing = await runReviewCheck(repo, sha, 'test', new AbortController().signal, noDeps, {
      workspace: '@swarmide/kernel',
      filter: 'missing-case',
    });
    assert.equal(filteredMissing.status, 'failed', filteredMissing.output);
    assert.match(filteredMissing.output, /未匹配到任何测试文件/);

    const unfilteredFail = await runReviewCheck(repo, sha, 'test', new AbortController().signal, noDeps, {
      workspace: '@swarmide/kernel',
    });
    assert.equal(unfilteredFail.status, 'failed', unfilteredFail.output);
  },
);

test('spawn failure settles captured process without waiting for its timeout', { timeout: 1000 }, async () => {
  const { spawnCapturedProcess } = await import('../src/orchestrator/checks/review-check-runner');
  const result = await spawnCapturedProcess('/missing-swarmide-check-executable', [], {
    cwd: os.tmpdir(),
    env: process.env,
    timeoutMs: 60_000,
    outputBytes: 1024,
    signal: new AbortController().signal,
  });
  assert.match(result.startupError ?? '', /ENOENT/);
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, false);
});

test('batchCheckTimeoutMs scales per-check timeout up to the batch cap', () => {
  assert.equal(PER_CHECK_TIMEOUT_MS, 300_000);
  assert.equal(MAX_BATCH_CHECK_TIMEOUT_MS, 900_000);
  assert.equal(batchCheckTimeoutMs(1), 300_000);
  assert.equal(batchCheckTimeoutMs(2), 600_000);
  assert.equal(batchCheckTimeoutMs(3), 900_000);
  assert.equal(batchCheckTimeoutMs(6), 900_000);
});

test('runReviewCheck reports dynamic timeout seconds instead of hardcoded 120s', { skip: process.platform !== 'darwin' }, async (t) => {
  const { repo } = fixture(t);
  await gitOrThrow(repo, ['init', '-b', 'main']);
  await gitOrThrow(repo, ['config', 'user.name', 'Test']);
  await gitOrThrow(repo, ['config', 'user.email', 'test@example.invalid']);
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'timeout-fixture', version: '1.0.0', scripts: { slow: 'node -e "setTimeout(() => {}, 10000)"' } }),
  );
  await gitOrThrow(repo, ['add', '.']);
  await gitOrThrow(repo, ['commit', '-m', 'init']);
  const sha = (await gitOrThrow(repo, ['rev-parse', 'HEAD'])).trim();
  const res = await runReviewCheck(repo, sha, 'slow', new AbortController().signal, async () => [], { timeoutMs: 2_000 });
  assert.equal(res.status, 'timed_out', res.output);
  assert.match(res.output, /检查超时（2 秒）。/);
  assert.doesNotMatch(res.output, /120 秒/);
});
