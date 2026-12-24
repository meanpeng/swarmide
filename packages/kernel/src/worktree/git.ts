import { execFile } from 'node:child_process';
import type { AbsPath } from '@swarmide/shared';
import { augmentedPath, stripInheritedGitConfigEnv } from '../util/bins';

export const PATCH_LIMIT = 240_000;
export function truncatePatch(raw: string) {
  return raw.length > PATCH_LIMIT ? raw.slice(0, PATCH_LIMIT) + '\n... (diff 已截断)' : raw;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  enoent?: boolean;
  interrupted?: true;
}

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
  return { ...env, PATH: augmentedPath(base), GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
}

interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  maxBuffer?: number;
  input?: string | Buffer;
}

export function execCmd(bin: string, cwd: string, args: string[], timeoutMs = 30_000, options: ExecOptions = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024, env: options.env ?? gitEnv(), signal: options.signal },
      (err, stdout, stderr) => {
        const enoent = (err as NodeJS.ErrnoException | null)?.code === 'ENOENT';
        const interrupted = err !== null && typeof err.code !== 'number';
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
        resolve({
          code,
          stdout: String(stdout),
          stderr: String(stderr),
          ...(enoent ? { enoent: true } : {}),
          ...(interrupted ? { interrupted: true } : {}),
        });
      },
    );
    if (options.input !== undefined && child.stdin) {
      // Prevent uncaught EPIPE from crashing the kernel if the child exits before draining stdin.
      child.stdin.on('error', () => {
        /* exit code is reported by execFile callback */
      });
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

export async function discardWorktreeCheckout(repoRoot: string, wtPath: string, branch: string, createdBranch: boolean): Promise<void> {
  await gitExec(repoRoot, ['worktree', 'remove', '--force', wtPath]).catch(() => undefined);
  try {
    (await import('node:fs')).rmSync(wtPath, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
  if (createdBranch) await gitExec(repoRoot, ['branch', '-D', branch]).catch(() => undefined);
}

/** Real Git directories behind a checkout: its own (for a linked worktree) and the shared one. */
export async function gitDirsOf(dir: AbsPath): Promise<string[]> {
  const out = await gitOrThrow(dir, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  return [...new Set(out.split('\n').filter(Boolean))];
}

/** Commit identity for merges and commits the kernel makes on behalf of members. */
export const GIT_ID = ['-c', 'user.name=SwarmIDE Kernel', '-c', 'user.email=kernel@swarmide.local'];

export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const revParse = async (dir: AbsPath, ref = 'HEAD') => (await gitOrThrow(dir, ['rev-parse', ref])).trim();
export const isAncestor = async (dir: AbsPath, a: string, b: string) =>
  (await gitExec(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;
export const unmergedFiles = async (dir: AbsPath) =>
  (await gitExec(dir, ['diff', '--name-only', '--diff-filter=U'])).stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

export const parsePorcelainPaths = (stdout: string): string[] =>
  stdout
    .split('\n')
    .filter((l) => l.length >= 4)
    .map((l) => {
      const raw = l.slice(3).trim();
      return (raw.includes(' -> ') ? raw.split(' -> ').pop()!.trim() : raw).replace(/^"|"$/g, '');
    });

/** Files with uncommitted changes (untracked included), or `null` when `git status` fails. */
export async function dirtyFiles(dir: AbsPath): Promise<Set<string> | null> {
  const out = await gitExec(dir, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none']);
  return out.code === 0 ? new Set(parsePorcelainPaths(out.stdout)) : null;
}

export async function touchedFiles(repoRoot: AbsPath, from: string, to: string): Promise<string[]> {
  return (await gitExec(repoRoot, ['diff', '--name-only', `${from}...${to}`])).stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
}

export async function resolveTargetBranch(repoRoot: AbsPath, stored: string | null): Promise<{ branch: string; ref: string }> {
  const branch = stored || (await gitExec(repoRoot, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim() || 'HEAD';
  return { branch, ref: branch === 'HEAD' ? 'HEAD' : `refs/heads/${branch}` };
}
