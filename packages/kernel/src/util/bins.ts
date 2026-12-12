import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BackendKind } from '@swarmide/shared';

const BIN_NAME: Record<BackendKind, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };
const BIN_ENV: Record<BackendKind, string> = {
  'claude-code': 'SWARMIDE_CLAUDE_BIN',
  codex: 'SWARMIDE_CODEX_BIN',
  antigravity: 'SWARMIDE_AGY_BIN',
};

const knownLocations = (home: string): Record<BackendKind, string[]> => ({
  'claude-code': [path.join(home, '.local/bin/claude'), path.join(home, '.claude/local/claude')],
  codex: [path.join(home, '.npm-global/bin/codex')],
  antigravity: [path.join(home, '.local/bin/agy')],
});

const EXTRA_PATH = (home: string) => [
  path.join(home, '.local/bin'),
  path.join(home, '.npm-global/bin'),
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
];

export interface BinResolution {
  path: string | null;
  source: 'env' | 'known' | 'path' | null;
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function resolveBin(kind: BackendKind, env: Record<string, string | undefined> = process.env, home = os.homedir()): BinResolution {
  const override = env[BIN_ENV[kind]];
  if (override) return { path: isExecutable(override) ? override : null, source: 'env' };
  for (const p of knownLocations(home)[kind]) if (isExecutable(p)) return { path: p, source: 'known' };
  for (const dir of augmentedPath(env, home).split(':')) {
    if (!dir) continue;
    const p = path.join(dir, BIN_NAME[kind]);
    if (isExecutable(p)) return { path: p, source: 'path' };
  }
  return { path: null, source: null };
}

function isElectronExecPath(execPath: string): boolean {
  if ('electron' in process.versions) return true;
  const lower = execPath.toLowerCase();
  return lower.includes('electron helper') || lower.includes('.app/contents/') || path.basename(lower) !== 'node';
}

export function resolveNodeBin(
  env: Record<string, string | undefined> = process.env,
  home = os.homedir(),
  execPath = process.execPath,
): string {
  if (env.SWARMIDE_NODE_BIN && isExecutable(env.SWARMIDE_NODE_BIN)) return env.SWARMIDE_NODE_BIN;
  if (!isElectronExecPath(execPath) && isExecutable(execPath)) return execPath;
  const dirs = new Set([
    ...augmentedPath(env, home).split(':').filter(Boolean),
    path.join(home, '.volta/bin'),
    path.join(home, '.asdf/shims'),
    path.join(home, '.fnm/current/bin'),
    path.join(home, '.nvm/current/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
  ]);
  for (const dir of dirs) {
    const candidate = path.join(dir, 'node');
    if (isExecutable(candidate)) return candidate;
  }
  return 'node';
}

export function augmentedPath(env: Record<string, string | undefined> = process.env, home = os.homedir()): string {
  const parts = (env.PATH ?? '').split(':').filter(Boolean);
  for (const p of [path.dirname(process.execPath), ...EXTRA_PATH(home)]) if (!parts.includes(p)) parts.push(p);
  return parts.join(':');
}

const INHERITED_GIT_CONFIG_RE = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+)$/;

export function stripInheritedGitConfigEnv(base: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(base)) if (!INHERITED_GIT_CONFIG_RE.test(k)) out[k] = v;
  return out;
}

export function childEnv(
  base: Record<string, string | undefined> = process.env,
  extra: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...stripInheritedGitConfigEnv(base), PATH: augmentedPath(base) };
  delete env.ELECTRON_RUN_AS_NODE;
  return { ...env, ...extra };
}
