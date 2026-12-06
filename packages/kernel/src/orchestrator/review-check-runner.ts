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
  '/System/Library', '/System/Volumes/Preboot/Cryptexes/OS', '/Library/Apple', '/Library/Developer/CommandLineTools',
  '/private/var/db/timezone',
];

export interface ExtendedReviewCheckResult extends ReviewCheckResult {
  sandboxLimited?: true;
  sandboxNotice?: string;
}

const SAFE_FILTER_TOKEN = /^[\w@.+:,/*-]+$/;

export function splitReviewCheckFilter(filter?: string): string[] {
  if (typeof filter !== 'string') return [];
  return filter.trim().split(/\s+/).filter(Boolean);
}

export function isSafeReviewCheckFilter(filter: string): boolean {
  if (typeof filter !== 'string') return false;
  const trimmed = filter.trim();
  if (!trimmed || trimmed.length > 200 || /[\r\n\0]/.test(trimmed)) return false;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) return false;
  return tokens.every((tok) =>
    !tok.startsWith('-') && !tok.startsWith('/') && !tok.startsWith('~') &&
    !tok.split(/[\\/]/).includes('..') && SAFE_FILTER_TOKEN.test(tok));
}

const XCRUN_SANDBOX_RE = /(?:libxcrun\.dylib.*(?:not permitted|sandbox|blocked|failed|cannot)|xcrun:\s*error:.*(?:sandbox|not permitted|dlopen|CommandLineTools|unable to find utility)|dlopen\([^)]*(?:libxcrun|CommandLineTools)[^)]*\))/i;
const LOCALHOST_SANDBOX_RE = /(?:getaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)\s+localhost\b|\bENOTFOUND\s+localhost\b|\b(?:EACCES|EPERM)\b.*\b(?:127\.0\.0\.1|::1|localhost)\b|\blisten\s+(?:EACCES|EPERM)\b)/i;

export function detectSandboxLimitation(logs: string): { sandboxLimited: true; sandboxNotice: string } | null {
  if (!logs) return null;
  const reasons: string[] = [];
  if (XCRUN_SANDBOX_RE.test(logs)) reasons.push('隔离沙箱屏蔽了 macOS CommandLineTools / libxcrun（例如用例调用了 git）');
  if (LOCALHOST_SANDBOX_RE.test(logs)) reasons.push('隔离沙箱禁用了网络与 localhost 解析（例如 vitest 或本地端口用例）');
  if (reasons.length === 0) return null;
  return {
    sandboxLimited: true,
    sandboxNotice: `检测到隔离沙箱环境限制（${reasons.join('；')}），此类失败通常属沙箱限制而非代码回归；可用 filter 参数定向复跑无沙箱依赖的用例，或结合源码与作者验证日志综合判断。`,
  };
}

export function findNpm(): { node: string; cli: string } {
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

export function excerpt(output: string): string {
  const clean = stripVTControlCharacters(output).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  return clean.length > 4_000 ? '…（仅保留末尾 4000 字符）\n' + clean.slice(-4_000) : clean;
}

const missingTool = (logs: string) => /(?:^|\n)(?:sh: .*: (?:command )?not found|Error: Cannot find (?:module|package) ['"](?:@?[\w][\w./-]*)['"])/m.test(logs);

function withSandboxNotice(result: ExtendedReviewCheckResult, logs: string): ExtendedReviewCheckResult {
  if (result.status === 'passed') return result;
  const limit = detectSandboxLimitation(logs);
  if (!limit) return result;
  const output = result.output.includes(limit.sandboxNotice)
    ? result.output
    : [result.output, `[沙箱环境限制] ${limit.sandboxNotice}`].filter(Boolean).join('\n');
  return { ...result, ...limit, output };
}

export interface CapturedProcessResult {
  exitCode: number | null;
  logs: string;
  timedOut: boolean;
  ready: boolean;
  startupError: string | null;
}

export function spawnCapturedProcess(
  bin: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; outputBytes: number; signal: AbortSignal; readyMarker?: string },
): Promise<CapturedProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const marker = opts.readyMarker;
    let output: Buffer<ArrayBufferLike> = Buffer.alloc(0), prefix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let ready = !marker, timedOut = false, startupError: string | null = null;
    const capture = (data: Buffer) => { output = Buffer.concat([output, data]).subarray(-opts.outputBytes); };
    child.stdout.on('data', (data: Buffer) => {
      if (!marker || ready || prefix.length >= marker.length) return capture(data);
      prefix = Buffer.concat([prefix, data]);
      if (prefix.length < marker.length) return;
      ready = prefix.subarray(0, marker.length).toString() === marker;
      capture(ready ? prefix.subarray(marker.length) : prefix);
    });
    child.stderr.on('data', capture);
    const stop = () => killGroup(child.pid, 'SIGKILL');
    const timer = setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs);
    opts.signal.addEventListener('abort', stop, { once: true });
    if (opts.signal.aborted) stop();
    child.on('error', (error) => { startupError = error.message; });
    child.on('exit', stop);
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', stop);
      resolve({ exitCode, logs: excerpt(output.toString('utf8')), timedOut, ready, startupError });
    });
  });
}

async function execute(root: string, cwd: string, env: NodeJS.ProcessEnv, node: string, npm: string, script: string, filterTokens: string[], signal: AbortSignal): Promise<ExtendedReviewCheckResult> {
  const npmArgs = filterTokens.length > 0 ? ['run', script, '--', ...filterTokens] : ['run', script];
  const command = filterTokens.length > 0 ? `npm run ${script} -- ${filterTokens.join(' ')}` : `npm run ${script}`;
  const { exitCode, logs, timedOut, ready, startupError } = await spawnCapturedProcess(
    SANDBOX,
    ['-p', sandboxProfile(root, node, npm), '/bin/sh', '-c', 'printf "%s" "$1"; shift; exec "$@"', 'review-check', READY, node, npm, ...npmArgs],
    { cwd, env, timeoutMs: CHECK_TIMEOUT_MS, outputBytes: OUTPUT_BYTES, signal, readyMarker: READY },
  );
  if (timedOut) return { command, status: 'timed_out', exitCode: null, output: ['检查超时（120 秒）。', logs].filter(Boolean).join('\n') };
  if (!ready || signal.aborted || exitCode === null || exitCode === 126 || exitCode === 127 || (exitCode !== 0 && missingTool(logs))) {
    const base: ExtendedReviewCheckResult = {
      command, status: 'unavailable', exitCode: ready ? exitCode : null,
      output: [signal.aborted ? '检查已取消。' : startupError ?? '沙箱或检查命令未能正常运行。', logs].filter(Boolean).join('\n'),
    };
    return signal.aborted ? base : withSandboxNotice(base, logs);
  }
  return withSandboxNotice({ command, status: exitCode === 0 ? 'passed' : 'failed', exitCode, output: logs }, logs);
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

export async function runReviewCheck(repo: string, sha: string, script: string, signal: AbortSignal, cloneDependencies: (repo: string, snapshot: string) => Promise<string[]>, filter?: string): Promise<ExtendedReviewCheckResult> {
  if (filter !== undefined && !isSafeReviewCheckFilter(filter)) {
    return { command: 'npm run ' + script, status: 'unavailable', exitCode: null, output: '无效的 filter 参数。' };
  }
  const filterTokens = splitReviewCheckFilter(filter);
  const command = filterTokens.length > 0 ? `npm run ${script} -- ${filterTokens.join(' ')}` : `npm run ${script}`;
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
    const result = await execute(root, cwd, env, node, cli, script, filterTokens, signal);
    if (result.status !== 'passed' && reused.length === 0) result.output += '\n未复用本机依赖。若日志提示依赖缺失，请先在项目目录准备与这次提交匹配的依赖。';
    return result;
  } catch (error) {
    return { command, status: 'unavailable', exitCode: null, output: excerpt((error as Error).message) };
  } finally {
    if (root) await removeDirTree(root).catch(() => {});
  }
}
