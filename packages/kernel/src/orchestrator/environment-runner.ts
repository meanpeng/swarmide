/**
 * Runs the initialization command the user saved for a project.
 *
 * The command text is trusted (only the user can save it) but what it runs is not: `npm ci` or `pip install` execute
 * scripts from a branch members write to. It therefore runs under the same limits as member commands: private
 * credential stores and kernel data unreadable, writes confined to the worktree, a scratch directory and package
 * manager caches. The network stays on, because installing dependencies needs it. The environment is a short allow
 * list, so secrets the app was started with do not reach those scripts. Where the sandbox cannot be enforced the
 * command is refused.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { augmentedPath } from '../util/bins';
import { gitDirsOf } from '../worktree/git';
import { descendantsOf, systemInspector, type PidRegistry } from '../util/proc';
import { killGroup } from '../util/transport';
import { removeDirTree } from './checks/review-check-runner';
import { commandSandboxProfile, expandHome } from './command-runner';
import { holdCacheDirs } from './package-caches';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const OUTPUT_BYTES = 256_000;
const KILL_GRACE_MS = 2_000;
const SCRATCH_PREFIX = 'swarmide-env-';

interface EnvironmentCommandRequest {
  command: string;
  cwd: string;
  denyRead: readonly string[];
  timeoutMs: number;
  signal: AbortSignal;
  pids?: Pick<PidRegistry, 'add' | 'remove'>;
}
interface EnvironmentCommandResult {
  exitCode: number | null;
  timedOut: boolean;
  /** Cleaned, not yet redacted. */
  output: string;
  /** Set when the command was not started. */
  refused?: string;
}
/** Turns the shell invocation into the one actually spawned, or says why it must not run. */
export type Confine = (
  argv: string[],
  scope: { cwd: string; scratch: string; home: string; denyRead: readonly string[]; gitDirs: readonly string[] },
) => { argv: string[]; release?: () => void } | { refused: string };

const PROXY_VARS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];

/** Explicit allow list; everything else the app inherited stays out. */
function environmentCommandEnv(
  scratch: string,
  home = os.homedir(),
  base: Record<string, string | undefined> = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: augmentedPath(base, home),
    HOME: home,
    USER: base.USER ?? os.userInfo().username,
    SHELL: '/bin/bash',
    TMPDIR: scratch,
    TERM: 'dumb',
    LANG: base.LANG ?? 'en_US.UTF-8',
    // Package managers must not wait for an answer nobody can give.
    CI: '1',
  };
  for (const name of PROXY_VARS.flatMap((v) => [v, v.toLowerCase()])) if (base[name]) env[name] = base[name];
  return env;
}

const COMPOUND =
  /<<|(?:&&|\|\|?|[\\({])\s*$|^\s*(?:if|then|elif|else|fi|for|while|until|do|done|case|esac|select|function|[)}])\b|^\s*[)}]|\)\s*\{/;
const balanced = (line: string) => (line.match(/'/g)?.length ?? 0) % 2 === 0 && (line.match(/"/g)?.length ?? 0) % 2 === 0;

/**
 * `bash -e` ignores a failing `a` in `a && b`, so a broken `python3 -m venv .venv && …` line would go unnoticed when
 * another line follows. Plain one-command-per-line scripts get an explicit check after every line; scripts with
 * multi-line constructs are left as written.
 */
function checkedScript(command: string): string {
  const lines = command.split(/\r?\n/);
  if (lines.some((line) => COMPOUND.test(line) || !balanced(line))) return `${lines.join('\n')}\n`;
  return lines
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    .map((line) => `${line}\n__status=$?; [ "$__status" -eq 0 ] || exit "$__status"\n`)
    .join('');
}

const clean = (raw: Buffer): string =>
  stripVTControlCharacters(raw.toString('utf8'))
    .replace(/\r\n/g, '\n')
    // Progress bars redraw with \r: keep the last state of each line.
    .replace(/^.*\r(?=[^\n])/gm, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .trim();

/** Kills the group, plus descendants that moved to a group of their own. */
function killAll(pid: number): void {
  let strays: number[] = [];
  try {
    strays = descendantsOf(pid, systemInspector.list()).map((row) => row.pid);
  } catch {
    /* the group kill below still covers ordinary children */
  }
  killGroup(pid, 'SIGKILL');
  for (const stray of strays) systemInspector.kill(stray, 'SIGKILL');
}

/** Spawns `bin` as a process-group leader and always settles: an escaped child holding the pipes cannot block it. */
function runGroup(
  bin: string,
  args: string[],
  opts: Omit<EnvironmentCommandRequest, 'command' | 'denyRead'> & { env: NodeJS.ProcessEnv; marker: string },
): Promise<EnvironmentCommandResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const { pid } = child;
    if (pid) opts.pids?.add({ pid, backend: 'environment', marker: opts.marker, startedAt: Date.now() });
    const chunks: Buffer[] = [];
    let size = 0,
      truncated = false,
      timedOut = false,
      settled = false,
      exitCode: number | null = null,
      grace: NodeJS.Timeout | undefined;
    const capture = (data: Buffer) => {
      chunks.push(data);
      size += data.length;
      while (size - chunks[0]!.length >= OUTPUT_BYTES) {
        size -= chunks.shift()!.length;
        truncated = true;
      }
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    const settle = (refused?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      opts.signal.removeEventListener('abort', stop);
      child.stdout.destroy();
      child.stderr.destroy();
      if (pid) opts.pids?.remove(pid);
      const output = clean(Buffer.concat(chunks));
      // A first line cut in half could hide the start of a secret from redaction.
      resolve({ exitCode, timedOut, output: truncated ? output.slice(output.indexOf('\n') + 1) : output, ...(refused ? { refused } : {}) });
    };
    const settleSoon = () => {
      grace ??= setTimeout(() => settle(), KILL_GRACE_MS);
    };
    const stop = () => {
      if (pid) killAll(pid);
      settleSoon();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    opts.signal.addEventListener('abort', stop, { once: true });
    child.once('error', (err) => settle(err.message));
    child.once('exit', (code) => {
      exitCode = code;
      // Background processes the command left behind end with it.
      if (pid) killGroup(pid, 'SIGKILL');
      settleSoon();
    });
    child.once('close', () => settle());
    if (opts.signal.aborted) stop();
  });
}

/** The OS sandbox every real run goes through. */
const sandboxed: Confine = (argv, { cwd, scratch, home, denyRead, gitDirs }) => {
  if (process.platform !== 'darwin' || !fs.existsSync(SANDBOX_EXEC))
    return { refused: '本机无法限制初始化命令的文件访问（需要 macOS sandbox-exec），已拒绝执行' };
  const protectedPaths = denyRead.flatMap((p) => {
    const abs = expandHome(p, home);
    return fs.existsSync(abs) ? [abs, fs.realpathSync.native(abs)] : [abs];
  });
  const caches = holdCacheDirs(home, protectedPaths);
  const profile = commandSandboxProfile({
    writable: [cwd, scratch, ...caches.dirs],
    keep: caches.dirs,
    denyRead,
    network: true,
    home,
    checkout: { root: cwd, gitDirs },
  });
  return { argv: [SANDBOX_EXEC, '-p', profile, ...argv], release: caches.release };
};

/** `confine` is replaced only by tests, which cannot nest one OS sandbox in another. */
export async function runEnvironmentCommand(
  req: EnvironmentCommandRequest,
  confine: Confine = sandboxed,
): Promise<EnvironmentCommandResult> {
  const gitDirs = await gitDirsOf(req.cwd);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), SCRATCH_PREFIX));
  let release: (() => void) | undefined;
  try {
    // A private file instead of `-c`, so the command never shows up in the process list.
    const script = path.join(scratch, 'init.sh');
    fs.writeFileSync(script, checkedScript(req.command), { mode: 0o600 });
    const home = os.homedir();
    const shell = ['/bin/bash', '--noprofile', '--norc', '-e', '-o', 'pipefail', script];
    const plan = confine(shell, { cwd: req.cwd, scratch, home, denyRead: req.denyRead, gitDirs });
    if ('refused' in plan) return { exitCode: null, timedOut: false, output: '', refused: plan.refused };
    release = plan.release;
    const [bin, ...args] = plan.argv;
    return await runGroup(bin!, args, { ...req, env: environmentCommandEnv(scratch, home), marker: path.basename(scratch) });
  } finally {
    release?.();
    await removeDirTree(scratch).catch(() => undefined);
  }
}
