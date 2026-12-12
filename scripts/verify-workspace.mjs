import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
let logDir = null;
try {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-verify-'));
} catch (err) {
  const code = err && typeof err === 'object' ? err.code : null;
  if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EROFS') throw err;
}

const checks = [
  ['typecheck', ['run', 'typecheck']],
  ['size', ['run', 'check:size']],
  ['deadfiles', ['run', 'check:deadfiles']],
  ['lint', ['run', 'check:lint']],
  ['format', ['run', 'check:format']],
  // The kernel test script already does a clean kernel build into dist/ before running, so only the desktop is built here.
  ['test', ['test']],
  ['build', ['run', 'build', '--workspace=@swarmide/desktop']],
];

for (const [name, args] of checks) {
  const start = Date.now();
  const log = logDir ? path.join(logDir, `${name}.log`) : null;
  let result;
  let combinedOutput = '';
  if (log) {
    const fd = fs.openSync(log, 'wx', 0o600);
    try {
      console.log(`[verify] ${name} running · ${log}`);
      result = spawnSync('npm', args, { cwd: repo, env: { ...process.env, CI: 'true' }, stdio: ['ignore', fd, fd] });
    } finally {
      fs.closeSync(fd);
    }
    if (result.status !== 0) combinedOutput = fs.readFileSync(log, 'utf8');
  } else {
    console.log(`[verify] ${name} running · memory buffer (read-only sandbox)`);
    result = spawnSync('npm', args, {
      cwd: repo,
      env: { ...process.env, CI: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (result.status !== 0) combinedOutput = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  }
  if (result.status !== 0) {
    const lines = combinedOutput.trimEnd().split(/\r?\n/);
    const headerRe = /^(?:✖ |not ok |\s*FAIL\s|\s*×\s|.*error TS\d+:)/;
    const detailRe =
      /^\s*(?:Error:|AssertionError|TypeError|RangeError|ReferenceError|Timeout|Test timed out|Expected|Received|Actual|expected:|actual:|operator:|code:|err:|message:|→|❯|at )/;
    const snippets = [];
    const seen = new Set();
    for (let i = 0; i < lines.length && snippets.length < 40; i++) {
      const line = lines[i];
      if (!headerRe.test(line)) continue;
      if (!seen.has(line)) {
        seen.add(line);
        snippets.push(line);
      }
      // Capture up to 6 immediate reason/context lines after each failure header
      for (let j = i + 1; j < Math.min(lines.length, i + 10) && snippets.length < 40; j++) {
        const next = lines[j];
        if (!next.trim()) continue;
        if (headerRe.test(next)) break;
        if (detailRe.test(next)) {
          snippets.push(`  ${next.trimEnd()}`);
        }
      }
    }
    const preview = snippets.length > 0 ? snippets : lines.slice(-35);
    if (preview.length > 0) console.error(preview.join('\n'));
    console.error(
      `[verify] ${name} failed · ${result.error?.message ?? result.signal ?? `exit ${result.status}`}${log ? ` · ${log}` : ''}`,
    );
    process.exit(result.status || 1);
  }
  console.log(`[verify] ${name} passed in ${((Date.now() - start) / 1000).toFixed(1)}s`);
}

// Record a short-lived local stamp when verifying a clean git commit so `install:mac` can skip re-running verify immediately after.
try {
  const status = spawnSync('git', ['-C', repo, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8' });
  if (status.status === 0 && !status.stdout.trim()) {
    const head = spawnSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' });
    const gitDir = spawnSync('git', ['-C', repo, 'rev-parse', '--git-dir'], { encoding: 'utf8' });
    if (head.status === 0 && gitDir.status === 0 && head.stdout.trim() && gitDir.stdout.trim()) {
      const stampPath = path.resolve(repo, gitDir.stdout.trim(), 'swarmide-last-verify.json');
      fs.writeFileSync(stampPath, JSON.stringify({ commit: head.stdout.trim(), verifiedAt: Date.now() }) + '\n');
    }
  }
} catch {
  // Ignore in read-only sandboxes or non-git checkouts
}
