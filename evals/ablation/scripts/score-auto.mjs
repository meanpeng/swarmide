#!/usr/bin/env node
// Automated scoring of one working tree: typecheck/build, hidden probes, full kernel regression.
// usage: score-auto.mjs <task T1|T2> <dir> [out.json]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EVAL_DIR } from './lib.mjs';

const [task, dir, outFile] = process.argv.slice(2);
const HIDDEN = { T1: 't1-gitenv.test.ts', T2: 't2-leadslot.test.ts' }[task];
const PROBES = { T1: 5, T2: 5 }[task];
const kernel = path.join(dir, 'packages/kernel');
const run = (args, timeout = 600000) => spawnSync(process.execPath, args, { cwd: kernel, encoding: 'utf8', timeout, env: { ...process.env, NODE_NO_WARNINGS: '1' } });

const res = { task, build: false, probes: {}, probePass: 0, probeTotal: PROBES, regression: null };
fs.copyFileSync(path.join(EVAL_DIR, 'hidden', HIDDEN), path.join(kernel, 'test', HIDDEN));
const b = run(['scripts/build.mjs']);
res.build = b.status === 0;
if (!res.build) res.buildLog = (b.stdout + b.stderr).slice(-1500);
if (res.build) {
  const f = path.join('dist/packages/kernel/test', HIDDEN.replace(/\.ts$/, '.js'));
  const t = run(['--test', '--test-reporter=tap', f]);
  for (const m of (t.stdout || '').matchAll(/^(not ok|ok) \d+ - (P\d)\b/gm)) res.probes[m[2]] = m[1] === 'ok';
  res.probePass = Object.values(res.probes).filter(Boolean).length;
  // regression: every other kernel test file, hidden probe file excluded
  fs.rmSync(path.join(kernel, 'dist/packages/kernel/test', HIDDEN.replace(/\.ts$/, '.js')));
  // Six tests fail on the pristine baseline in this environment (unix sockets / nested git under the harness);
  // regression = no failing test outside that known set (re-run once to filter flakes).
  const KNOWN = [/^verified candidates preserve exact SHA/, /^configured merge checks verify the combined commit/, /^swarm-mcp: 0600 unix socket/, /^in-place seat rename updates seat/, /^headless stdio NDJSON RPC E2E/, /^entry-electron\.js boots without Electron/];
  const failing = () => {
    const r = run(['--test', '--test-concurrency=4', '--test-reporter=tap', 'dist/packages/kernel/test/**/*.test.js'], 900000);
    const names = [...r.stdout.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m[1].replace(/ # .*$/, '')).filter((n) => !KNOWN.some((k) => k.test(n)));
    const total = Number((r.stdout.match(/^# tests (\d+)/m) || [])[1] ?? 0);
    return { names, total };
  };
  let fr = failing();
  if (fr.names.length) { const f2 = failing(); fr = { names: fr.names.filter((n) => f2.names.includes(n)), total: f2.total }; }
  res.regression = { newFailures: fr.names, totalTests: fr.total, ok: fr.names.length === 0 && fr.total > 100 };
}
fs.rmSync(path.join(kernel, 'test', HIDDEN), { force: true });
if (outFile) fs.writeFileSync(outFile, JSON.stringify(res, null, 2));
console.log(JSON.stringify(res));
