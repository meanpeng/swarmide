import fs from 'node:fs';
import path from 'node:path';
import type { AbsPath } from '@swarmide/shared';
import { gitExec } from '../worktree/git';
import { findGitRepoRoot } from './mirror';
import { normalizeProjectDir } from './similarity';

const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'https:': '443', 'http:': '80', 'ssh:': '22', 'git:': '9418' };
const SCP_REMOTE_RE = /^(?:[^@/\s]+@)?([A-Za-z0-9][A-Za-z0-9._-]{1,}):([^\s]+)$/;
const CACHE_TTL_MS = 15_000;
const repoKeyCache = new Map<string, { value: string | null; at: number; configMtimeMs: number | null }>();

function cleanRemotePath(rawPath: string): string | null {
  let p = (rawPath.split(/[?#]/, 1)[0] ?? '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (p.toLowerCase().endsWith('.git')) p = p.slice(0, -4).replace(/\/+$/, '');
  return p.toLowerCase() || null;
}

/** Normalize a Git remote URL into a stable `repo:<host>[:port]/<path>` key; returns null for local paths or unsupported schemes. */
export function normalizeGitRemoteUrl(rawUrl: string): string | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let u: URL;
    try {
      u = new URL(trimmed);
    } catch {
      return null;
    }
    const proto = u.protocol.toLowerCase(),
      host = u.hostname.toLowerCase();
    if (!(proto in DEFAULT_PORTS) || !host) return null;
    const cleanPath = cleanRemotePath(u.pathname);
    return cleanPath ? `repo:${host}${u.port && u.port !== DEFAULT_PORTS[proto] ? `:${u.port}` : ''}/${cleanPath}` : null;
  }
  const scp = trimmed.match(SCP_REMOTE_RE);
  const host = scp?.[1]?.toLowerCase(),
    cleanPath = scp ? cleanRemotePath(scp[2]!) : null;
  return host && cleanPath ? `repo:${host}/${cleanPath}` : null;
}

function readGitConfigMtime(gitRoot: AbsPath): number | null {
  try {
    const dotGit = path.join(gitRoot, '.git'),
      st = fs.statSync(dotGit);
    return st.isDirectory() ? fs.statSync(path.join(dotGit, 'config')).mtimeMs : st.mtimeMs;
  } catch {
    return null;
  }
}

export function clearRepoKeyCache(projectDir?: AbsPath): void {
  if (projectDir) repoKeyCache.delete(normalizeProjectDir(projectDir));
  else repoKeyCache.clear();
}

export async function resolveRepoKey(projectDir: AbsPath): Promise<string | null> {
  const normDir = normalizeProjectDir(projectDir),
    gitRoot = findGitRepoRoot(normDir);
  if (!gitRoot) return null;
  const now = Date.now(),
    configMtimeMs = readGitConfigMtime(gitRoot),
    cached = repoKeyCache.get(normDir);
  if (cached && now - cached.at < CACHE_TTL_MS && cached.configMtimeMs === configMtimeMs) return cached.value;
  let value: string | null = null;
  try {
    const res = await gitExec(normDir, ['remote', 'get-url', 'origin'], 2000);
    if (res.code === 0) value = normalizeGitRemoteUrl(res.stdout.trim());
  } catch {
    /* no origin or git failed */
  }
  if (repoKeyCache.size >= 256 && !repoKeyCache.has(normDir)) {
    const oldest = repoKeyCache.keys().next().value;
    if (oldest !== undefined) repoKeyCache.delete(oldest);
  }
  repoKeyCache.set(normDir, { value, at: now, configMtimeMs });
  return value;
}
