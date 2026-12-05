import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type { ReviewCheckResult } from '@swarmide/shared';
import { augmentedPath, resolveNodeBin } from '../adapters/bins';
import { killGroup } from '../util/transport';
import { gitOrThrow } from '../worktree/git';

const SANDBOX = '/usr/bin/sandbox-exec';
const CHECK_TIMEOUT_MS = 120_000;
const OUTPUT_BYTES = 8_000;
const READY = 'swarmide-review-check-ready\n';
const TOOL_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const RUNTIME_READS = [
  ...TOOL_PATHS, '/usr/lib', '/usr/share', '/usr/local/lib', '/opt/homebrew/lib', '/opt/homebrew/Cellar',
  '/System/Library', '/System/Volumes/Preboot/Cryptexes/OS', '/Library/Apple', '/private/var/db/timezone',
];

function findNpm(): { node: string; cli: string } {
  const node = fs.realpathSync(resolveNodeBin());
  for (const dir of new Set([path.dirname(node), ...augmentedPath().split(path.delimiter).filter((d) => path.isAbsolute(d))])) {
    const npm = path.join(dir, 'npm');
    try { fs.accessSync(npm, fs.constants.X_OK); const cli = fs.realpathSync(npm); if (path.basename(cli) === 'npm-cli.js') return { node, cli }; } catch { /* next */ }
  }
  throw new Error('找不到 npm CLI，请先在本机安装 Node.js 和 npm。');
}

function sandboxProfile(root: string, node: string, npm: string): string {
  const tree = (dir: string) => `(subpath ${JSON.stringify(dir)})`;
  const readTrees = [root, ...RUNTIME_READS, path.dirname(path.dirname(npm))].map(tree).join(' ');
  const readFiles = ['/', node, '/dev/null', '/dev/random', '/dev/urandom', '/dev/zero', '/private/etc/localtime', '/private/etc/passwd'].map((f) => `(literal ${JSON.stringify(f)})`).join(' ');
  return [
    '(version 1)', '(deny default)', '(allow process-exec process-fork)', '(allow process-info* signal (target same-sandbox))',
    '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.hostname") (sysctl-name "kern.osrelease") (sysctl-name "kern.ostype") (sysctl-name "kern.version") (sysctl-name "kern.osproductversion") (sysctl-name "kern.osvariant_status"))',
    '(allow file-read-metadata file-test-existence)',
    `(allow file-read* file-map-executable ${readTrees} ${readFiles})`,
    `(allow file-write* ${tree(root)})`, '(allow file-write-data (literal "/dev/null"))',
  ].join('\n');
}

async function regularFile(file: string): Promise<Buffer | null> {
  try { return (await fsp.lstat(file)).isFile() ? await fsp.readFile(file) : null; }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; return null; }
}

async function hasMatchingDependencies(repo: string, snapshot: string): Promise<boolean> {
  let locked = false;
  for (const file of ['npm-shrinkwrap.json', 'package-lock.json']) {
    const [local, candidate] = await Promise.all([regularFile(path.join(repo, file)), regularFile(path.join(snapshot, file))]);
    if (local === null && candidate === null) continue;
    if (!local || !candidate || !local.equals(candidate)) return false;
    locked = true;
  }
  if (locked) return true;
  const [local, candidate] = await Promise.all([regularFile(path.join(repo, 'package.json')), regularFile(path.join(snapshot, 'package.json'))]);
  return Boolean(local && candidate && local.equals(candidate));
}

function excerpt(output: string): string {
  const clean = stripVTControlCharacters(output).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  return clean.length > 4_000 ? '…（仅保留末尾 4000 字符）\n' + clean.slice(-4_000) : clean;
}

const missingTool = (logs: string) => /(?:^|\n)(?:sh: .*: (?:command )?not found|Error: Cannot find (?:module|package) ['"](?:@?[\w][\w./-]*)['"])/m.test(logs);

function execute(root: string, cwd: string, env: NodeJS.ProcessEnv, node: string, npm: string, script: string, signal: AbortSignal): Promise<ReviewCheckResult> {
  const command = 'npm run ' + script;
  return new Promise((resolve) => {
    const child = spawn(SANDBOX, ['-p', sandboxProfile(root, node, npm), '/bin/sh', '-c', 'printf "%s" "$1"; shift; exec "$@"', 'review-check', READY, node, npm, 'run', script], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output: Buffer<ArrayBufferLike> = Buffer.alloc(0), prefix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let ready = false, timedOut = false, startupError: string | null = null;
    const capture = (data: Buffer) => { output = Buffer.concat([output, data]).subarray(-OUTPUT_BYTES); };
    child.stdout.on('data', (data: Buffer) => {
      if (ready || prefix.length >= READY.length) return capture(data);
      prefix = Buffer.concat([prefix, data]);
      if (prefix.length < READY.length) return;
      ready = prefix.subarray(0, READY.length).toString() === READY;
      capture(ready ? prefix.subarray(READY.length) : prefix);
    });
    child.stderr.on('data', capture);
    const stop = () => killGroup(child.pid, 'SIGKILL');
    const timer = setTimeout(() => { timedOut = true; stop(); }, CHECK_TIMEOUT_MS);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.on('error', (error) => { startupError = error.message; });
    child.on('exit', stop);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      const logs = excerpt(output.toString('utf8'));
      if (timedOut) resolve({ command, status: 'timed_out', exitCode: null, output: ['检查超时（120 秒）。', logs].filter(Boolean).join('\n') });
      else if (!ready || signal.aborted || exitCode === null || exitCode === 126 || exitCode === 127 || (exitCode !== 0 && missingTool(logs)))
        resolve({ command, status: 'unavailable', exitCode: ready ? exitCode : null, output: [signal.aborted ? '检查已取消。' : startupError ?? '沙箱或检查命令未能正常运行。', logs].filter(Boolean).join('\n') });
      else resolve({ command, status: exitCode === 0 ? 'passed' : 'failed', exitCode, output: logs });
    });
  });
}

/** Remove a temp tree bypassing Electron's ASAR fs interceptor (which can deadlock on node_modules/.../*.asar). */
export async function removeDirTree(dir: string): Promise<void> {
  if (process.platform !== 'win32') {
    const ok = await new Promise<boolean>((resolve) => {
      execFile('/bin/rm', ['-rf', '--', dir], { timeout: 30_000 }, (err) => resolve(!err));
    });
    if (ok) return;
  }
  const proc = process as { noAsar?: boolean };
  const prev = proc.noAsar;
  proc.noAsar = true;
  try { await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2 }); }
  finally { proc.noAsar = prev; }
}

export async function runReviewCheck(repo: string, sha: string, script: string, signal: AbortSignal, cloneDependencies: (repo: string, snapshot: string) => Promise<string[]>): Promise<ReviewCheckResult> {
  const command = 'npm run ' + script;
  let root: string | undefined;
  try {
    if (process.platform !== 'darwin') throw new Error('审查复跑需要 macOS 沙箱。');
    await fsp.access(SANDBOX, fs.constants.X_OK);
    const { node, cli } = findNpm();
    root = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'swarmide-review-'));
    const cwd = path.join(root, 'repo'), home = path.join(root, 'home'), tmp = path.join(root, 'tmp');
    await Promise.all([cwd, home, tmp].map((d) => fsp.mkdir(d)));
    const env: NodeJS.ProcessEnv = {
      PATH: [...new Set([path.dirname(node), ...TOOL_PATHS])].join(path.delimiter),
      HOME: home, TMPDIR: tmp, CI: 'true', LC_ALL: 'C', NO_COLOR: '1',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
      npm_config_globalconfig: '/dev/null', npm_config_offline: 'true',
    };
    const gitOptions = { env, signal };
    await gitOrThrow(cwd, ['init', '--quiet', '--template='], 15_000, gitOptions);
    await gitOrThrow(cwd, ['fetch', '--quiet', '--no-tags', '--depth=1', pathToFileURL(repo).href, sha], 45_000, gitOptions);
    await gitOrThrow(cwd, ['checkout', '--quiet', '--detach', sha], 30_000, gitOptions);
    signal.throwIfAborted();
    const reused = await hasMatchingDependencies(repo, cwd) ? await cloneDependencies(repo, cwd) : [];
    signal.throwIfAborted();
    const result = await execute(root, cwd, env, node, cli, script, signal);
    if (result.status !== 'passed' && reused.length === 0) result.output += '\n未复用本机依赖。若日志提示依赖缺失，请先在项目目录准备与这次提交匹配的依赖。';
    return result;
  } catch (error) {
    return { command, status: 'unavailable', exitCode: null, output: excerpt((error as Error).message) };
  } finally {
    if (root) await removeDirTree(root).catch(() => {});
  }
}
