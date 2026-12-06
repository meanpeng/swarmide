/**
 * SwarmIDE runs `agy acp` on Antigravity homes it owns (`--gemini-dir`), never on the person's `~/.gemini`:
 * - their own "always allow" grants (`~/.gemini/config/config.json`) must not reach seats, read-only ones included;
 * - each permission profile gets native rules, so agy itself enforces read-only and the kernel's fixed denials
 *   even for requests that never reach the host.
 *
 * In `agy acp`, agy enforces `config/config.json` → `userSettings.globalPermissionGrants` (allow / deny, deny wins in
 * every mode). `antigravity-cli/settings.json` `permissions` are ignored there, while its `toolPermission` and
 * `enableTerminalSandbox` apply. Sign-in lives in the OS keychain and is shared with the person's own agy.
 *
 * Conversations must survive a seat moving between profiles (a brainstorm makes it read-only for a while), so
 * every home's conversation folders are directory links into one shared store under the homes root. Directory
 * links keep each SQLite file and its WAL in the same real folder. (`--app-data-dir` itself cannot be shared:
 * `settings.json` lives there and differs per profile.)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PermissionProfile } from '@swarmide/shared';
import { SANDBOX_DENY_READ } from './claude-sandbox';

/** Read-only seats: no shell, no file writes, no web. Reads, searches and MCP tools (host-gated) still work. */
export const AGY_READ_ONLY_DENY: readonly string[] = ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'];
export const AGY_DENY_COMMIT = 'command(git commit)';
export const AGY_DENY_PUSH = 'command(git push)';

export interface AgyHomeProfile {
  /** Folder name under the homes root; one `agy acp` process serves every session of a profile. */
  key: string;
  allow: string[];
  deny: string[];
  /** Keys written to `antigravity-cli/settings.json` (others SwarmIDE owns are removed). */
  settings: Record<string, unknown>;
  /** Copy the person's agy MCP servers into the home (leads only, like Claude / Codex keep theirs). */
  userMcp: boolean;
}

export interface AgyHomeInput {
  permission: PermissionProfile;
  /** Member seats never commit: the kernel commits for them at delivery. */
  member: boolean;
  /** `auto_edit` with the sandbox fallback on. */
  sandbox: boolean;
  /** Lead full access runs the whole task unattended; the kernel then approves everything, commits included. */
  unattended: boolean;
  cwd: string;
  userHome: string;
  /** Resolved `$TMPDIR`: scratch space sandboxed commands may write, as in Claude's sandbox. */
  tmpDir: string;
}

const SETTINGS_KEYS = ['toolPermission', 'enableTerminalSandbox'] as const;
/** Per-conversation folders in agy's app data dir (`<id>.db`, `brain/<id>/`, ...). */
export const AGY_SHARED_STORE = ['conversations', 'brain', 'annotations', 'implicit'] as const;

/**
 * The sandbox fallback: commands run in agy's terminal sandbox without asking, and a retry outside it
 * (`BypassSandbox: true`) comes to the host as a normal permission request. This holds outside agy's `auto` mode,
 * whose own reviewer would clear such retries without the host. Outside `auto` the sandbox mounts the workspace
 * read-only unless a `write_file` grant names it.
 */
export const AGY_SANDBOX_SETTINGS: Readonly<Record<string, unknown>> = { enableTerminalSandbox: true, toolPermission: 'proceed-in-sandbox' };

function expandHome(p: string, userHome: string): string {
  return p === '~' ? userHome : p.startsWith('~/') ? path.join(userHome, p.slice(2)) : p;
}

function realpath(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

const secretDeny = (userHome: string) => SANDBOX_DENY_READ.map((p) => `read_file(${expandHome(p, userHome)})`);

/**
 * A linked worktree's git metadata lives outside it (`<repo>/.git/worktrees/<name>`), where the terminal sandbox
 * cannot reach: `git status` there fails with "not a git repository". Grant reading the repository's git dir and
 * writing only this worktree's own metadata and the content-addressed object store. Refs stay unwritable.
 */
export function agyWorktreeGitGrants(cwd: string): string[] {
  const dotGit = path.join(cwd, '.git');
  let stat: fs.Stats;
  try { stat = fs.statSync(dotGit); } catch { return []; }
  if (!stat.isFile()) return [];
  const m = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
  if (!m) return [];
  const gitDir = realpath(path.resolve(cwd, m[1]!.trim()));
  let common = gitDir;
  try { common = realpath(path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim())); } catch { /* not a linked worktree */ }
  if (common === gitDir) return [];
  return [`read_file(${common})`, `write_file(${gitDir})`, `write_file(${path.join(common, 'objects')})`];
}

export function agyHomeProfile(i: AgyHomeInput): AgyHomeProfile {
  const role = i.member ? 'member' : 'lead';
  if (i.permission === 'read_only') {
    return { key: 'read-only', allow: [], deny: [...AGY_READ_ONLY_DENY, ...secretDeny(i.userHome)], settings: {}, userMcp: false };
  }
  if (i.permission === 'full_access') {
    // Only a member under an attended lead keeps a fixed denial: the kernel never lets it commit.
    const guarded = i.member && !i.unattended;
    return { key: `full-${role}${guarded ? '-guarded' : ''}`, allow: [], deny: guarded ? [AGY_DENY_COMMIT] : [], settings: {}, userMcp: !i.member };
  }
  if (i.permission === 'auto_edit' && i.sandbox) {
    const allow = [`write_file(${realpath(i.cwd)})`, `write_file(${realpath(i.tmpDir)})`, ...agyWorktreeGitGrants(i.cwd)];
    const digest = crypto.createHash('sha256').update(`${role}\0${allow.join('\0')}`).digest('hex').slice(0, 12);
    return {
      key: `sandbox-${role}-${digest}`, allow,
      // Same fixed denials as Claude's sandbox settings (SANDBOX_DENY_RULES / denyRead).
      deny: [AGY_DENY_COMMIT, AGY_DENY_PUSH, ...secretDeny(i.userHome)],
      settings: { ...AGY_SANDBOX_SETTINGS },
      userMcp: !i.member,
    };
  }
  return { key: `standard-${role}`, allow: [], deny: i.member ? [AGY_DENY_COMMIT] : [], settings: {}, userMcp: !i.member };
}

function readJsonObject(file: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writePrivate(file: string, text: string): void {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

/** Points `<app>/<name>` at `<store>/<name>`, folding in anything agy wrote there before the link existed. */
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
  } else if (st) {
    fs.rmSync(local, { force: true });
  }
  fs.symlinkSync(shared, local, process.platform === 'win32' ? 'junction' : 'dir');
}

function copyIfPresent(source: string, target: string): void {
  try { fs.copyFileSync(source, target); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; fs.rmSync(target, { force: true }); }
}

/** Creates or refreshes the home for `profile` and returns its `--gemini-dir`. Agy's own state there is kept. */
export function prepareAgyHome(root: string, profile: AgyHomeProfile, userHome: string): string {
  const dir = path.join(root, profile.key);
  const config = path.join(dir, 'config'), app = path.join(dir, 'antigravity-cli');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.mkdirSync(app, { recursive: true, mode: 0o700 });
  const store = path.join(root, 'shared-store');
  for (const name of AGY_SHARED_STORE) linkShared(app, store, name);
  // Without the marker agy's first-run migration rewrites config.json from the app data dir.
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
