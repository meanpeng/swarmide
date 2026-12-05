/**
 * Minimal async wrapper over the `git` CLI. Keeps stdio clean and never prompts on TTY.
 */
import { execFile } from 'node:child_process';
import { augmentedPath, stripInheritedGitConfigEnv } from '../adapters/bins';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  enoent?: boolean;
}

/** Repo-pinning Git env vars that would hijack `git` away from the requested `cwd`. */
const GIT_REPO_OVERRIDE_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
] as const;

/** Sanitized env for running `git` against an explicit working directory. */
export function gitEnv(base: Record<string, string | undefined> = process.env): NodeJS.ProcessEnv {
  const env = stripInheritedGitConfigEnv(base);
  for (const key of GIT_REPO_OVERRIDE_KEYS) delete env[key];
  return {
    ...env,
    // A .app launched from Finder gets a minimal PATH; without git on it every project looks non-git.
    PATH: augmentedPath(base),
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
}

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export function gitExec(cwd: string, args: string[], timeoutMs = 30_000, options: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 16 * 1024 * 1024,
        env: options.env ?? gitEnv(),
        signal: options.signal,
      },
      (err, stdout, stderr) => {
        const enoent = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
        const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr), ...(enoent ? { enoent: true } : {}) });
      },
    );
  });
}

export async function gitOrThrow(cwd: string, args: string[], timeoutMs = 30_000, options?: GitOptions): Promise<string> {
  const r = await gitExec(cwd, args, timeoutMs, options);
  if (r.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (code=${r.code}): ${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}
