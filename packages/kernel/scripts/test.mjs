#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TEST_TIMEOUT_MS = 120_000;
// Node.js `--test` and preload options that consume the next argv token when passed without `=`.
const VALUE_FLAGS = new Set([
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--experimental-test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
  '--conditions',
  '-C',
  '--import',
  '--require',
  '-r',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
]);

function splitArgs(rawArgs) {
  const extraFlags = [];
  const filters = [];
  let afterDashDash = false;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (!afterDashDash && arg === '--') {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && arg.startsWith('-')) {
      extraFlags.push(arg);
      if (VALUE_FLAGS.has(arg) && i + 1 < rawArgs.length) {
        extraFlags.push(rawArgs[++i]);
      }
      continue;
    }
    filters.push(arg);
  }
  return { extraFlags, filters };
}

function globToRegExp(pattern) {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  re += '$';
  return new RegExp(re);
}

function normalizeFilterToken(token) {
  let norm = token.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  for (const prefix of ['dist/packages/kernel/test/', 'packages/kernel/test/', 'test/']) {
    if (norm.startsWith(prefix)) {
      norm = norm.slice(prefix.length);
      break;
    }
  }
  return norm;
}

function matchKernelTests(allTestRel, token) {
  const norm = normalizeFilterToken(token);
  if (!norm) return [];
  const hasSlash = norm.includes('/');
  const hasExt = /(?:\.test)?\.(?:ts|js)$/.test(norm);
  const stem = hasExt ? norm.replace(/(?:\.test)?\.(?:ts|js)$/, '') : norm;
  if (!stem) return [];

  if (/[*?]/.test(norm)) {
    const targetPattern = hasExt ? `${stem}.test.js` : stem;
    const re = globToRegExp(targetPattern);
    return allTestRel.filter((rel) => {
      const candidate = hasExt
        ? hasSlash
          ? rel
          : path.posix.basename(rel)
        : hasSlash
          ? rel.replace(/\.test\.js$/, '')
          : path.posix.basename(rel).replace(/\.test\.js$/, '');
      return re.test(candidate);
    });
  }

  return allTestRel.filter((rel) => {
    const relStem = rel.replace(/\.test\.js$/, '');
    return hasSlash ? relStem === stem : path.posix.basename(relStem) === stem;
  });
}

function resolveKernelTestTargets(testDistRoot, rawArgs = []) {
  if (!fs.existsSync(testDistRoot)) {
    return { ok: false, error: `[kernel test] 编译后的测试目录不存在：${testDistRoot}（请先执行 build）` };
  }
  const allTestRel = fs
    .globSync('**/*.test.js', { cwd: testDistRoot })
    .map((p) => p.split(path.sep).join('/'))
    .sort();
  if (allTestRel.length === 0) {
    return { ok: false, error: `[kernel test] 未在 ${testDistRoot} 找到任何测试文件` };
  }

  const { extraFlags, filters } = splitArgs(rawArgs);
  if (filters.length === 0) {
    return {
      ok: true,
      extraFlags,
      targets: [path.join(testDistRoot, '**/*.test.js')],
    };
  }

  const matched = new Set();
  for (const token of filters) {
    const hits = matchKernelTests(allTestRel, token);
    if (hits.length === 0) {
      const clean = normalizeFilterToken(token)
        .replace(/(?:\.test)?\.(?:ts|js)$/, '')
        .toLowerCase();
      const hints = clean
        ? allTestRel
            .map((r) => r.replace(/\.test\.js$/, ''))
            .filter((s) => s.toLowerCase().includes(clean))
            .slice(0, 6)
        : [];
      const hintMsg = hints.length > 0 ? `；相近测试：${hints.join(', ')}` : '';
      return { ok: false, error: `[kernel test] filter 未匹配到任何测试文件：${token}${hintMsg}` };
    }
    for (const h of hits) matched.add(h);
  }

  const ordered = allTestRel.filter((rel) => matched.has(rel)).map((rel) => path.join(testDistRoot, rel));
  return { ok: true, extraFlags, targets: ordered };
}

export function runKernelTests({ distDir, args = [], env = process.env, cwd = PKG } = {}) {
  const resolvedDist =
    distDir ?? (process.env.SWARMIDE_KERNEL_DIST_DIR ? path.resolve(process.env.SWARMIDE_KERNEL_DIST_DIR) : path.join(PKG, 'dist'));
  const testDistRoot = path.join(resolvedDist, 'packages/kernel/test');
  const resolved = resolveKernelTestTargets(testDistRoot, args);
  if (!resolved.ok) {
    console.error(resolved.error);
    return 1;
  }
  const has = (flag) => resolved.extraFlags.some((f) => f === flag || f.startsWith(`${flag}=`));
  // A test that leaks a live handle (a PTY shell, a child process) would otherwise keep its file's process — and
  // the whole run — alive forever: force-exit ends each file once its tests are done, and the default per-test
  // timeout turns a hung test into a failure. Tests that legitimately run longer set their own `timeout`.
  const nodeArgs = [
    '--test',
    '--test-force-exit',
    ...(has('--test-concurrency') ? [] : ['--test-concurrency=4']),
    ...(has('--test-timeout') ? [] : [`--test-timeout=${DEFAULT_TEST_TIMEOUT_MS}`]),
    ...resolved.extraFlags,
    ...resolved.targets,
  ];
  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;
  delete childEnv.NODE_TEST_WORKER_ID;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-kernel-tests-'));
  try {
    childEnv.SWARMIDE_DATA_DIR = path.join(tmp, 'data');
    childEnv.SWARMIDE_WORKTREE_ROOT = path.join(tmp, 'worktrees');
    const res = spawnSync(process.execPath, nodeArgs, { cwd, stdio: 'inherit', env: childEnv });
    if (res.error) {
      console.error(res.error.message);
      return 1;
    }
    return res.status ?? 1;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
  }
}

const isMain =
  process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  process.exitCode = runKernelTests({ args: process.argv.slice(2) });
}
