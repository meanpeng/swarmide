import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';
import { findGitRepoRoot } from './mirror';
import { normalizeProjectDir } from './similarity';

const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  'https:': '443',
  'http:': '80',
  'ssh:': '22',
  'git:': '9418',
};

const SCP_REMOTE_RE = /^(?:[^@/\s]+@)?([A-Za-z0-9][A-Za-z0-9._-]{1,}):([^\s]+)$/;
const CACHE_TTL_MS = 15_000;

interface CacheEntry {
  value: string | null;
  at: number;
  configMtimeMs: number | null;
}

const repoKeyCache = new Map<string, CacheEntry>();

function cleanRemotePath(rawPath: string): string | null {
  let p = rawPath.split(/[?#]/, 1)[0] ?? '';
  p = p.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (p.toLowerCase().endsWith('.git')) {
    p = p.slice(0, -4).replace(/\/+$/, '');
  }
  p = p.toLowerCase();
  return p || null;
}

/**
 * Normalize a Git remote URL (SSH SCP syntax, ssh://, https://, http://, git://) into a stable `repo:<host>[:port]/<path>` key.
 * Strips credentials, default ports, query/fragment, trailing slashes, and `.git` suffix.
 * Returns `null` for empty strings, local filesystem paths, or unsupported schemes.
 */
export function normalizeGitRemoteUrl(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      return null;
    }
    const proto = u.protocol.toLowerCase();
    if (!(proto in DEFAULT_PORTS)) return null;
    const host = u.hostname.toLowerCase();
    if (!host) return null;
    const port = u.port && u.port !== DEFAULT_PORTS[proto] ? `:${u.port}` : '';
    const cleanPath = cleanRemotePath(u.pathname);
    if (!cleanPath) return null;
    return `repo:${host}${port}/${cleanPath}`;
  }

  const scp = trimmed.match(SCP_REMOTE_RE);
  if (!scp) return null;
  const host = scp[1]!.toLowerCase();
  const cleanPath = cleanRemotePath(scp[2]!);
  if (!host || !cleanPath) return null;
  return `repo:${host}/${cleanPath}`;
}

function readGitConfigMtime(gitRoot: AbsPath): number | null {
  try {
    const dotGit = path.join(gitRoot, '.git');
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      return fs.statSync(path.join(dotGit, 'config')).mtimeMs;
    }
    return st.mtimeMs;
  } catch {
    return null;
  }
}

export function clearRepoKeyCache(projectDir?: AbsPath): void {
  if (projectDir) repoKeyCache.delete(normalizeProjectDir(projectDir));
  else repoKeyCache.clear();
}

/**
 * Resolve the stable `repo_key` for `projectDir` from `git remote get-url origin`.
 * Non-Git directories return `null` immediately without spawning `git`.
 * Results are cached briefly and auto-invalidated when `.git/config` mtime changes.
 */
export function resolveRepoKey(projectDir: AbsPath): string | null {
  const normDir = normalizeProjectDir(projectDir);
  const gitRoot = findGitRepoRoot(normDir);
  if (!gitRoot) return null;

  const now = Date.now();
  const configMtimeMs = readGitConfigMtime(gitRoot);
  const cached = repoKeyCache.get(normDir);
  if (cached && now - cached.at < CACHE_TTL_MS && cached.configMtimeMs === configMtimeMs) {
    return cached.value;
  }

  let value: string | null = null;
  try {
    const raw = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: normDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    value = normalizeGitRemoteUrl(raw);
  } catch {
    value = null;
  }

  if (repoKeyCache.size >= 256 && !repoKeyCache.has(normDir)) {
    const oldest = repoKeyCache.keys().next().value;
    if (oldest !== undefined) repoKeyCache.delete(oldest);
  }
  repoKeyCache.set(normDir, { value, at: now, configMtimeMs });
  return value;
}
