import fs from 'node:fs';
import path from 'node:path';
import type { PermissionProfile } from '@swarmide/shared';
import { sha256 } from '../util/ids';
import { SANDBOX_DENY_READ } from './claude-sandbox';

export const AGY_READ_ONLY_DENY: readonly string[] = ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'];
export const AGY_DENY_COMMIT = 'command(git commit)';
export const AGY_DENY_PUSH = 'command(git push)';

export interface AgyHomeProfile {
  key: string;
  allow: string[];
  deny: string[];
  settings: Record<string, unknown>;
  userMcp: boolean;
}

export interface AgyHomeInput {
  permission: PermissionProfile;
  member: boolean;
  sandbox: boolean;
  unattended: boolean;
  cwd: string;
  userHome: string;
  tmpDir: string;
}

const SETTINGS_KEYS = ['toolPermission', 'enableTerminalSandbox'] as const;
export const AGY_SHARED_STORE = ['conversations', 'brain', 'annotations', 'implicit'] as const;
export const AGY_SANDBOX_SETTINGS: Readonly<Record<string, unknown>> = { enableTerminalSandbox: true, toolPermission: 'proceed-in-sandbox' };

const expandHome = (p: string, userHome: string): string => (p === '~' ? userHome : p.startsWith('~/') ? path.join(userHome, p.slice(2)) : p);
const realpath = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const secretDeny = (userHome: string) => SANDBOX_DENY_READ.map((p) => `read_file(${expandHome(p, userHome)})`);

/** Linked worktree git metadata lives outside cwd; grant read on common dir and write only on this worktree's dir + objects. */
export function agyWorktreeGitGrants(cwd: string): string[] {
  const dotGit = path.join(cwd, '.git');
  try { if (!fs.statSync(dotGit).isFile()) return []; } catch { return []; }
  const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
  if (!m) return [];
  const gitDir = realpath(path.resolve(cwd, m[1]!.trim()));
  let common = gitDir;
  try { common = realpath(path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim())); } catch { /* not linked */ }
  return common === gitDir ? [] : [`read_file(${common})`, `write_file(${gitDir})`, `write_file(${path.join(common, 'objects')})`];
}

export function agyHomeProfile(i: AgyHomeInput): AgyHomeProfile {
  const role = i.member ? 'member' : 'lead';
  if (i.permission === 'read_only') {
    return { key: 'read-only', allow: [], deny: [...AGY_READ_ONLY_DENY, ...secretDeny(i.userHome)], settings: {}, userMcp: false };
  }
  if (i.permission === 'full_access') {
    const guarded = i.member && !i.unattended;
    return { key: `full-${role}${guarded ? '-guarded' : ''}`, allow: [], deny: guarded ? [AGY_DENY_COMMIT] : [], settings: {}, userMcp: !i.member };
  }
  if (i.permission === 'auto_edit' && i.sandbox) {
    const allow = [`write_file(${realpath(i.cwd)})`, `write_file(${realpath(i.tmpDir)})`, ...agyWorktreeGitGrants(i.cwd)];
    return {
      key: `sandbox-${role}-${sha256(`${role}\0${allow.join('\0')}`).slice(0, 12)}`,
      allow,
      deny: [AGY_DENY_COMMIT, AGY_DENY_PUSH, ...secretDeny(i.userHome)],
      settings: { ...AGY_SANDBOX_SETTINGS },
      userMcp: !i.member,
    };
  }
  return { key: `standard-${role}`, allow: [], deny: i.member ? [AGY_DENY_COMMIT] : [], settings: {}, userMcp: !i.member };
}

function readJsonObject(file: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch { return {}; }
}

function writePrivate(file: string, text: string): void {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

function linkShared(app: string, store: string, name: string): void {
  const shared = path.join(store, name), local = path.join(app, name);
  fs.mkdirSync(shared, { recursive: true, mode: 0o700 });
  let st: fs.Stats | null = null;
  try { st = fs.lstatSync(local); } catch { /* missing */ }
  if (st?.isSymbolicLink()) {
    if (path.resolve(app, fs.readlinkSync(local)) === shared) return;
    fs.rmSync(local, { force: true });
  } else if (st?.isDirectory()) {
    for (const entry of fs.readdirSync(local)) {
      const target = path.join(shared, entry);
      if (!fs.existsSync(target)) fs.renameSync(path.join(local, entry), target);
    }
    fs.rmSync(local, { recursive: true, force: true });
  } else if (st) fs.rmSync(local, { force: true });
  fs.symlinkSync(shared, local, process.platform === 'win32' ? 'junction' : 'dir');
}

function copyIfPresent(source: string, target: string): void {
  try { fs.copyFileSync(source, target); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; fs.rmSync(target, { force: true }); }
}

/**
 * Creates or refreshes the home for `profile` and returns its `--gemini-dir`.
 * agy ACP reads permission grants from `<dir>/config/config.json` and sandbox flags from
 * `<dir>/antigravity-cli/settings.json`; agy's own state under the shared store is kept.
 */
export function prepareAgyHome(root: string, profile: AgyHomeProfile, userHome: string): string {
  const dir = path.join(root, profile.key);
  const config = path.join(dir, 'config'), app = path.join(dir, 'antigravity-cli');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.mkdirSync(app, { recursive: true, mode: 0o700 });
  const store = path.join(root, 'shared-store');
  for (const name of AGY_SHARED_STORE) linkShared(app, store, name);
  // Without `.migrated`, agy's first-run migration overwrites config.json from the app data dir.
  const marker = path.join(config, '.migrated');
  if (!fs.existsSync(marker)) writePrivate(marker, '');

  const configFile = path.join(config, 'config.json');
  const cfg = readJsonObject(configFile);
  const userSettings = cfg.userSettings && typeof cfg.userSettings === 'object' && !Array.isArray(cfg.userSettings) ? { ...(cfg.userSettings as Record<string, unknown>) } : {};
  userSettings.globalPermissionGrants = { allow: [...profile.allow], deny: [...profile.deny] };
  writePrivate(configFile, `${JSON.stringify({ ...cfg, userSettings }, null, 2)}\n`);

  const settingsFile = path.join(app, 'settings.json');
  const settings = readJsonObject(settingsFile);
  for (const k of SETTINGS_KEYS) delete settings[k];
  writePrivate(settingsFile, `${JSON.stringify({ ...settings, ...profile.settings }, null, 2)}\n`);

  const userGemini = path.join(userHome, '.gemini');
  copyIfPresent(path.join(userGemini, 'GEMINI.md'), path.join(dir, 'GEMINI.md'));
  if (profile.userMcp) copyIfPresent(path.join(userGemini, 'config', 'mcp_config.json'), path.join(config, 'mcp_config.json'));
  return dir;
}
