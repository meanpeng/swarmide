import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type { ReviewCheckResult } from '@swarmide/shared';
import { augmentedPath, resolveNodeBin } from '../../util/bins';
import { killGroup } from '../../util/transport';
import { execCmd, gitOrThrow } from '../../worktree/git';

const SANDBOX = '/usr/bin/sandbox-exec';
export const PER_CHECK_TIMEOUT_MS = 300_000;
export const MAX_BATCH_CHECK_TIMEOUT_MS = 900_000;
export function batchCheckTimeoutMs(
  scriptCount: number,
  perCheckMs = PER_CHECK_TIMEOUT_MS,
  maxBatchMs = MAX_BATCH_CHECK_TIMEOUT_MS,
): number {
  return Math.min(Math.max(perCheckMs, scriptCount * perCheckMs), maxBatchMs);
}
const OUTPUT_BYTES = 8_000;
const CLASSIFY_OUTPUT_BYTES = 256_000;
const READY = 'swarmide-review-check-ready\n';
const TOOL_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const RUNTIME_READS = [
  ...TOOL_PATHS,
  '/usr/lib',
  '/usr/share',
  '/usr/local/lib',
  '/opt/homebrew/lib',
  '/opt/homebrew/Cellar',
  '/System/Library',
  '/System/Volumes/Preboot/Cryptexes/OS',
  '/Library/Apple',
  '/Library/Developer/CommandLineTools',
  '/private/var/db/timezone',
];

/** A check failure is reported as a failure; nothing is inferred from its output (plan C §5). */
export type ExtendedReviewCheckResult = ReviewCheckResult;

const SAFE_FILTER_TOKEN = /^[\w@.+:,/*-]+$/;
const SAFE_WORKSPACE = /^[\w@.+-]+(?:\/[\w@.+-]+)*$/;

function isSafeReviewCheckWorkspace(workspace: string): boolean {
  return SAFE_WORKSPACE.test(workspace) && !workspace.startsWith('-') && !workspace.includes('..') && !workspace.split('/').includes('.');
}

function splitReviewCheckFilter(filter?: string): string[] {
  if (typeof filter !== 'string') return [];
  return filter.trim().split(/\s+/).filter(Boolean);
}

export function isSafeReviewCheckFilter(filter: string): boolean {
  if (typeof filter !== 'string') return false;
  const trimmed = filter.trim();
  if (!trimmed || trimmed.length > 200 || /[\r\n\0]/.test(trimmed)) return false;
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) return false;
  return tokens.every(
    (tok) =>
      !tok.startsWith('-') &&
      !tok.startsWith('/') &&
      !tok.startsWith('~') &&
      !tok.split(/[\\/]/).includes('..') &&
      SAFE_FILTER_TOKEN.test(tok),
  );
}

function findNpm(): { node: string; cli: string } {
  const node = fs.realpathSync(resolveNodeBin());
  for (const dir of new Set([
    path.dirname(node),
    ...augmentedPath()
      .split(path.delimiter)
      .filter((d) => path.isAbsolute(d)),
  ])) {
    const npm = path.join(dir, 'npm');
    try {
      fs.accessSync(npm, fs.constants.X_OK);
      const cli = fs.realpathSync(npm);
      if (path.basename(cli) === 'npm-cli.js') return { node, cli };
    } catch {
      /* next */
    }
  }
  throw new Error('找不到 npm CLI，请先在本机安装 Node.js 和 npm。');
}

function sandboxProfile(root: string, node: string, npm: string): string {
  const tree = (dir: string) => `(subpath ${JSON.stringify(dir)})`;
  const readTrees = [root, ...RUNTIME_READS, path.dirname(path.dirname(npm))].map(tree).join(' ');
  const readFiles = [
    '/',
    node,
    '/dev/null',
    '/dev/random',
    '/dev/urandom',
    '/dev/zero',
    '/private/etc/hosts',
    '/private/etc/localtime',
    '/private/etc/passwd',
  ]
    .map((f) => `(literal ${JSON.stringify(f)})`)
    .join(' ');
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    '(allow process-info* signal (target same-sandbox))',
    '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.hostname") (sysctl-name "kern.osrelease") (sysctl-name "kern.ostype") (sysctl-name "kern.version") (sysctl-name "kern.osproductversion") (sysctl-name "kern.osvariant_status"))',
    '(allow file-read-metadata file-test-existence)',
    `(allow file-read* file-map-executable ${readTrees} ${readFiles})`,
    `(allow file-write* ${tree(root)})`,
    '(allow file-write-data (literal "/dev/null"))',
  ].join('\n');
}

async function regularFile(file: string): Promise<Buffer | null> {
  try {
    return (await fsp.lstat(file)).isFile() ? await fsp.readFile(file) : null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return null;
  }
}

type DependencyReuse = { roots: string[] } | { reason: string };
const DEPENDENCIES_CHANGED = '候选依赖有新增、升级或锁定来源变化，无法复用本机 node_modules。';
const DEPENDENCIES_MISSING = '本机 node_modules 缺少候选所需的包或已安装版本不匹配，无法复用。';
const LOCK_NOT_COMPARABLE = '无法确认候选与本机依赖锁定信息一致，未复用本机 node_modules。';

function jsonObject(file: Buffer | null): Record<string, unknown> | null {
  if (!file) return null;
  try {
    return asObject(JSON.parse(file.toString('utf8')));
  } catch {
    return null;
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function portableParts(loc: string): string[] | null {
  const parts = loc.split('/');
  return parts.every((part) => part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f]/.test(part)) ? parts : null;
}

async function entryStat(file: string): Promise<fs.Stats | null> {
  try {
    return await fsp.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function installedPackageLocation(
  repo: string,
  snapshot: string,
  location: string,
  entry: Record<string, unknown>,
  mayBeOmitted: boolean,
): Promise<'present' | 'omitted' | 'mismatch'> {
  const dir = path.join(repo, location);
  const stat = await entryStat(dir);
  // npm may omit optional packages on this platform or when their install scripts are unavailable.
  if (!stat) return mayBeOmitted ? 'omitted' : 'mismatch';
  if (entry.link === true) {
    const target = entry.resolved;
    if (!stat.isSymbolicLink() || typeof target !== 'string' || !portableParts(target)) return 'mismatch';
    const link = await fsp.readlink(dir);
    if (path.isAbsolute(link) || path.resolve(path.dirname(dir), link) !== path.join(repo, target)) return 'mismatch';
    const local = await fsp.realpath(dir).catch(() => null);
    const candidate = await fsp.realpath(path.join(snapshot, target)).catch(() => null);
    return local === path.join(repo, target) && candidate === path.join(snapshot, target) ? 'present' : 'mismatch';
  }
  if (!stat.isDirectory() || (await fsp.realpath(dir)) !== dir) return 'mismatch';
  const manifest = jsonObject(await regularFile(path.join(dir, 'package.json')));
  return typeof entry.version === 'string' && manifest?.version === entry.version ? 'present' : 'mismatch';
}

/** The candidate may drop packages. Each remaining installed package must match its locked identity. */
export async function hasMatchingDependencies(repo: string, snapshot: string): Promise<DependencyReuse> {
  [repo, snapshot] = await Promise.all([fsp.realpath(repo), fsp.realpath(snapshot)]);
  const roots = new Set<string>();
  let locked = false;
  for (const file of ['npm-shrinkwrap.json', 'package-lock.json']) {
    const [local, candidate] = await Promise.all([regularFile(path.join(repo, file)), regularFile(path.join(snapshot, file))]);
    if (!local && !candidate) continue;
    if (!local || !candidate) return { reason: LOCK_NOT_COMPARABLE };
    locked = true;
    const localLock = jsonObject(local),
      candidateLock = jsonObject(candidate);
    const localPackages = asObject(localLock?.packages),
      candidatePackages = asObject(candidateLock?.packages);
    if (!localPackages || !candidatePackages) {
      // npm v1 lockfiles lack packages paths. Preserve exact-match reuse for those files.
      if (localLock?.lockfileVersion !== 1 || !local.equals(candidate)) return { reason: LOCK_NOT_COMPARABLE };
      roots.add('');
      continue;
    }

    const installed: Array<{ location: string; root: string; entry: Record<string, unknown>; mayBeOmitted: boolean }> = [];
    for (const [location, value] of Object.entries(candidatePackages)) {
      const parts = location === '' ? [] : portableParts(location);
      if (!parts) return { reason: LOCK_NOT_COMPARABLE };
      const entry = asObject(value),
        original = Object.hasOwn(localPackages, location) ? asObject(localPackages[location]) : null;
      if (!entry) return { reason: LOCK_NOT_COMPARABLE };
      if (
        !original ||
        entry.version !== original.version ||
        entry.resolved !== original.resolved ||
        entry.integrity !== original.integrity ||
        entry.link !== original.link
      )
        return { reason: DEPENDENCIES_CHANGED };
      const modules = parts.indexOf('node_modules');
      if (modules !== -1) {
        const mayBeOmitted =
          entry.link !== true &&
          (original.optional === true || original.devOptional === true) &&
          (entry.optional === true || entry.devOptional === true);
        installed.push({ location, root: parts.slice(0, modules).join('/'), entry, mayBeOmitted });
      }
    }
    for (const { location, root, entry, mayBeOmitted } of installed) {
      const state = await installedPackageLocation(repo, snapshot, location, entry, mayBeOmitted);
      if (state === 'mismatch') return { reason: DEPENDENCIES_MISSING };
      if (state === 'present') roots.add(root);
    }
  }
  if (locked) return { roots: [...roots] };
  const [local, candidate] = await Promise.all([
    regularFile(path.join(repo, 'package.json')),
    regularFile(path.join(snapshot, 'package.json')),
  ]);
  return local && candidate && local.equals(candidate) ? { roots: [''] } : { reason: LOCK_NOT_COMPARABLE };
}

async function reuseDependencies(
  sources: readonly string[],
  snapshot: string,
  clone: (repo: string, snapshot: string) => Promise<string[]>,
  signal: AbortSignal,
): Promise<string | null> {
  let reason = '本机 node_modules 不存在，未能复用依赖。';
  const tried = new Set<string>();
  for (const dir of sources) {
    signal.throwIfAborted();
    const source = await fsp.realpath(dir).catch(() => null);
    if (!source || tried.has(source)) continue;
    tried.add(source);
    let matching: DependencyReuse;
    try {
      if (!(await entryStat(path.join(source, 'node_modules')))?.isDirectory()) continue;
      matching = await hasMatchingDependencies(source, snapshot);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      continue;
    }
    if ('reason' in matching) {
      reason = matching.reason;
      continue;
    }
    return copyDependencyRoots(source, snapshot, matching.roots, clone, signal);
  }
  return reason;
}

async function copyDependencyRoots(
  source: string,
  snapshot: string,
  roots: string[],
  clone: (repo: string, snapshot: string) => Promise<string[]>,
  signal: AbortSignal,
): Promise<string | null> {
  if (roots.length === 0) return null;
  for (const relative of roots) {
    const target = path.join(snapshot, relative);
    if ((await fsp.realpath(target).catch(() => null)) !== target || (await entryStat(path.join(target, 'node_modules')))) {
      return '候选依赖目录无法安全写入，未复用本机 node_modules。';
    }
  }
  // The general worktree cloner can copy other configured directories. Only move node_modules into the snapshot.
  const staging = await fsp.mkdtemp(path.join(path.dirname(snapshot), 'dependencies-'));
  try {
    for (const relative of roots) {
      signal.throwIfAborted();
      const dst = path.join(staging, relative);
      await fsp.mkdir(dst, { recursive: true });
      const reused = await clone(path.join(source, relative), dst);
      if (!reused.includes('node_modules') || !(await entryStat(path.join(dst, 'node_modules')))?.isDirectory()) {
        return '本机 node_modules 不存在或复制失败，未能完整复用依赖。';
      }
    }
    signal.throwIfAborted();
    for (const relative of roots) {
      await fsp.rename(path.join(staging, relative, 'node_modules'), path.join(snapshot, relative, 'node_modules'));
    }
    return null;
  } finally {
    await removeDirTree(staging);
  }
}

const cleanOutput = (output: string): string =>
  stripVTControlCharacters(output)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();

function excerpt(output: string): string {
  const clean = cleanOutput(output);
  return clean.length > 4_000 ? '…（仅保留末尾 4000 字符）\n' + clean.slice(-4_000) : clean;
}

// Only recognize the runner's startup diagnostic; assertion failures may contain the same errno.
const viteNetworkStartupFailure = (logs: string) =>
  /Startup Error[^\n]*\n(?:[ \t]*\n)*Error: (?:getaddrinfo E(?:NOTFOUND|AI_AGAIN) localhost\b|(?:listen|connect|bind) EPERM\b)/.test(logs);
const missingTool = (logs: string) =>
  /(?:^|\n)(?:sh: .*: (?:command )?not found|Error: Cannot find (?:module|package) ['"](?:@?[\w][\w./-]*)['"])/m.test(logs);

export interface CapturedProcessResult {
  exitCode: number | null;
  logs: string;
  /** Full cleaned output kept separately for classification (not subject to the 4000-char display excerpt). */
  fullLogs: string;
  /** True when output exceeded the full classification buffer, so earlier failures may be missing. */
  fullLogsTruncated: boolean;
  timedOut: boolean;
  ready: boolean;
  startupError: string | null;
}

export function spawnCapturedProcess(
  bin: string,
  args: string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    outputBytes: number;
    classifyBytes?: number;
    signal: AbortSignal;
    readyMarker?: string;
  },
): Promise<CapturedProcessResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const marker = opts.readyMarker;
    const classifyLimit = Math.max(opts.outputBytes, opts.classifyBytes ?? opts.outputBytes);
    let output: Buffer<ArrayBufferLike> = Buffer.alloc(0),
      prefix: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let classifyBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let fullLogsTruncated = false;
    let ready = !marker,
      timedOut = false,
      settled = false;
    const capture = (data: Buffer) => {
      output = Buffer.concat([output, data]).subarray(-opts.outputBytes);
      if (classifyBuf.length + data.length > classifyLimit) {
        fullLogsTruncated = true;
        classifyBuf = Buffer.concat([classifyBuf, data]).subarray(-classifyLimit);
      } else {
        classifyBuf = Buffer.concat([classifyBuf, data]);
      }
    };
    child.stdout.on('data', (data: Buffer) => {
      if (!marker || ready || prefix.length >= marker.length) return capture(data);
      prefix = Buffer.concat([prefix, data]);
      if (prefix.length < marker.length) return;
      ready = prefix.subarray(0, marker.length).toString() === marker;
      capture(ready ? prefix.subarray(marker.length) : prefix);
    });
    child.stderr.on('data', capture);
    const stop = () => killGroup(child.pid, 'SIGKILL');
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    opts.signal.addEventListener('abort', stop, { once: true });
    if (opts.signal.aborted) stop();
    const settle = (exitCode: number | null, startupError: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', stop);
      resolve({
        exitCode,
        logs: excerpt(output.toString('utf8')),
        fullLogs: cleanOutput(classifyBuf.toString('utf8')),
        fullLogsTruncated,
        timedOut,
        ready,
        startupError,
      });
    };
    child.once('error', (error) => {
      stop();
      settle(null, error.message);
    });
    child.once('exit', stop);
    child.once('close', (exitCode) => settle(exitCode, null));
  });
}

async function execute(
  root: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  node: string,
  npm: string,
  npmArgs: string[],
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ExtendedReviewCheckResult> {
  const command = ['npm', ...npmArgs].join(' ');
  const { exitCode, logs, fullLogs, fullLogsTruncated, timedOut, ready, startupError } = await spawnCapturedProcess(
    SANDBOX,
    [
      '-p',
      sandboxProfile(root, node, npm),
      '/bin/sh',
      '-c',
      'printf "%s" "$1"; shift; exec "$@"',
      'review-check',
      READY,
      node,
      npm,
      ...npmArgs,
    ],
    { cwd, env, timeoutMs, outputBytes: OUTPUT_BYTES, classifyBytes: CLASSIFY_OUTPUT_BYTES, signal, readyMarker: READY },
  );
  if (timedOut) {
    const seconds = Math.max(1, Math.round(timeoutMs / 1_000));
    return { command, status: 'timed_out', exitCode: null, output: [`检查超时（${seconds} 秒）。`, logs].filter(Boolean).join('\n') };
  }
  const dependencyOrCommandMissing = exitCode === 127 || (exitCode !== 0 && missingTool(logs));
  const networkDenied = exitCode !== 0 && exitCode !== null && !fullLogsTruncated && viteNetworkStartupFailure(fullLogs);
  if (!ready || signal.aborted || exitCode === null || exitCode === 126 || dependencyOrCommandMissing || networkDenied) {
    const reason = !ready
      ? '沙箱或检查命令未能正常运行。'
      : dependencyOrCommandMissing
        ? '检查所需的命令或模块不可用。'
        : networkDenied
          ? '检查需要网络或本机回环连接，检查沙箱不提供网络。'
          : '沙箱或检查命令未能正常运行。';
    return {
      command,
      status: 'unavailable',
      exitCode: ready ? exitCode : null,
      output: [signal.aborted ? '检查已取消。' : (startupError ?? reason), logs].filter(Boolean).join('\n'),
    };
  }
  return { command, status: exitCode === 0 ? 'passed' : 'failed', exitCode, output: logs };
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
  try {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 2 });
  } finally {
    proc.noAsar = prev;
  }
}

interface ReviewCheckOptions {
  depSources?: readonly string[];
  workspace?: string;
  filter?: string;
  timeoutMs?: number;
}

function reviewCheckArgs(script: string, { workspace, filter }: ReviewCheckOptions): string[] {
  const args = ['run', script];
  if (workspace !== undefined) args.push(`--workspace=${workspace}`);
  if (filter !== undefined) args.push('--', ...splitReviewCheckFilter(filter));
  return args;
}

export function reviewCheckCommand(script: string, options: ReviewCheckOptions): string {
  return ['npm', ...reviewCheckArgs(script, options)].join(' ');
}

async function prepareSnapshot(
  root: string,
  cwd: string,
  repo: string,
  sha: string,
  env: NodeJS.ProcessEnv,
  node: string,
  npm: string,
  signal: AbortSignal,
): Promise<void> {
  const opts = { env, signal };
  const format = sha.length === 64 ? '--object-format=sha256' : '--object-format=sha1';
  await gitOrThrow(cwd, ['init', '--quiet', '--template=', format], 15_000, opts);
  await gitOrThrow(cwd, ['fetch', '--quiet', '--no-tags', '--depth=1', pathToFileURL(repo).href, sha], 45_000, opts);
  const archive = path.join(root, 'snapshot.tar');
  await gitOrThrow(cwd, ['archive', '--format=tar', `--output=${archive}`, sha], 30_000, opts);
  const extract = await execCmd(SANDBOX, cwd, ['-p', sandboxProfile(root, node, npm), '/usr/bin/tar', '-xf', archive], 30_000, opts);
  signal.throwIfAborted();
  if (extract.code !== 0) throw new Error(extract.stderr.trim() || '无法解包审查快照。');
  await fsp.unlink(archive);
  // Keep isolated Git metadata for checks that inspect the reviewed commit.
  await gitOrThrow(cwd, ['read-tree', sha], 30_000, opts);
  await gitOrThrow(cwd, ['update-ref', '--no-deref', 'HEAD', sha], 15_000, opts);
}

export async function runReviewCheck(
  repo: string,
  sha: string,
  script: string,
  signal: AbortSignal,
  cloneDependencies: (repo: string, snapshot: string) => Promise<string[]>,
  options: ReviewCheckOptions = {},
): Promise<ExtendedReviewCheckResult> {
  const { depSources = [repo], workspace, filter, timeoutMs = PER_CHECK_TIMEOUT_MS } = options;
  if (workspace !== undefined && !isSafeReviewCheckWorkspace(workspace)) {
    return { command: 'npm run ' + script, status: 'unavailable', exitCode: null, output: '无效的 workspace 参数。' };
  }
  if (filter !== undefined && !isSafeReviewCheckFilter(filter)) {
    return { command: reviewCheckCommand(script, { workspace }), status: 'unavailable', exitCode: null, output: '无效的 filter 参数。' };
  }
  const command = reviewCheckCommand(script, options);
  let root: string | undefined;
  try {
    if (process.platform !== 'darwin') throw new Error('审查复跑需要 macOS 沙箱。');
    await fsp.access(SANDBOX, fs.constants.X_OK);
    const { node, cli } = findNpm();
    root = await fsp.mkdtemp(path.join(await fsp.realpath(os.tmpdir()), 'swarmide-review-'));
    const cwd = path.join(root, 'repo'),
      home = path.join(root, 'home'),
      tmp = path.join(root, 'tmp');
    await Promise.all([cwd, home, tmp].map((d) => fsp.mkdir(d)));
    const env: NodeJS.ProcessEnv = {
      PATH: [...new Set([path.dirname(node), ...TOOL_PATHS])].join(path.delimiter),
      HOME: home,
      TMPDIR: tmp,
      CI: 'true',
      LC_ALL: 'C',
      NO_COLOR: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      npm_config_globalconfig: '/dev/null',
      npm_config_offline: 'true',
    };
    if (workspace !== undefined) env.npm_config_include_workspace_root = 'false';
    await prepareSnapshot(root, cwd, repo, sha, env, node, cli, signal);
    const reuseNote = await reuseDependencies(depSources, cwd, cloneDependencies, signal);
    signal.throwIfAborted();
    const result = await execute(root, cwd, env, node, cli, reviewCheckArgs(script, options), signal, timeoutMs);
    if (result.status !== 'passed' && reuseNote) result.output = [result.output, reuseNote].filter(Boolean).join('\n');
    return result;
  } catch (error) {
    return { command, status: 'unavailable', exitCode: null, output: excerpt((error as Error).message) };
  } finally {
    if (root) await removeDirTree(root).catch(() => {});
  }
}
