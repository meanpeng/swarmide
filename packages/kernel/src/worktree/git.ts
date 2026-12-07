import { execFile } from 'node:child_process';
import { augmentedPath, stripInheritedGitConfigEnv } from '../adapters/bins';

export interface GitResult { code: number; stdout: string; stderr: string; enoent?: boolean; }

const GIT_REPO_OVERRIDE_KEYS = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;

/** Sanitized env for running `git` against an explicit working directory. */
export function gitEnv(base: Record<string, string | undefined> = process.env): NodeJS.ProcessEnv {
  const env = stripInheritedGitConfigEnv(base);
  for (const key of GIT_REPO_OVERRIDE_KEYS) delete env[key];
  return { ...env, PATH: augmentedPath(base), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

interface ExecOptions { env?: NodeJS.ProcessEnv; signal?: AbortSignal; maxBuffer?: number; input?: string | Buffer; }

export function execCmd(bin: string, cwd: string, args: string[], timeoutMs = 30_000, options: ExecOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(bin, args, { cwd, timeout: timeoutMs, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024, env: options.env ?? gitEnv(), signal: options.signal }, (err, stdout, stderr) => {
      const enoent = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr), ...(enoent ? { enoent: true } : {}) });
    });
    if (options.input !== undefined && child.stdin) {
      // Prevent uncaught EPIPE from crashing the kernel if the child exits before draining stdin.
      child.stdin.on('error', () => { /* exit code is reported by execFile callback */ });
      child.stdin.end(options.input);
    }
  });
}

export function gitExec(cwd: string, args: string[], timeoutMs = 30_000, options: ExecOptions = {}): Promise<GitResult> {
  return execCmd('git', cwd, args, timeoutMs, options);
}

export async function gitOrThrow(cwd: string, args: string[], timeoutMs = 30_000, options?: ExecOptions): Promise<string> {
  const r = await gitExec(cwd, args, timeoutMs, options);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed (code=${r.code}): ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}
