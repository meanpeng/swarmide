import {
  chmodSync,
  copyFileSync,
  constants,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AdapterError } from './types';

function seedFile(source: string, target: string): void {
  try {
    copyFileSync(source, target, constants.COPYFILE_EXCL);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EEXIST') throw error;
  }
}

function readIfPresent(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export class CodexHome {
  private readonly source: string;

  constructor(
    readonly directory: string,
    env = process.env,
    /** Set for the home of an account added in the app: the main private home, whose sessions it shares. */
    private readonly sessionsFrom: string | null = null,
  ) {
    this.source = path.resolve(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'));
    if (this.source === directory) throw new Error('SwarmIDE requires a separate Codex home');
  }

  prepare(): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (this.sessionsFrom) chmodSync(this.directory, 0o700);
    this.syncConfig();
    // An added account has its own login file, written only by the Codex processes of that home.
    if (this.sessionsFrom) this.linkSessions(this.sessionsFrom);
    else this.linkAuth();
    seedFile(path.join(this.source, 'AGENTS.md'), path.join(this.directory, 'AGENTS.md'));
  }

  /** Every account sees the same threads, so a seat goes on in its own session after a switch. */
  private linkSessions(main: string): void {
    for (const name of ['sessions', 'archived_sessions']) {
      const source = path.join(main, name);
      mkdirSync(source, { recursive: true, mode: 0o700 });
      try {
        symlinkSync(source, path.join(this.directory, name));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  removeLogin(): void {
    if (!this.sessionsFrom) throw new Error('the local Codex login is not managed by the app');
    rmSync(path.join(this.directory, 'auth.json'), { force: true });
  }

  /**
   * Credentials are shared with the user's Codex, not copied: a copy goes stale once either side refreshes the token,
   * and switching the local account would not reach the app.
   */
  private linkAuth(): void {
    const source = path.join(this.source, 'auth.json');
    if (!existsSync(source)) return;
    const target = path.join(this.directory, 'auth.json');
    try {
      if (readlinkSync(target) === source) return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'EINVAL') throw error;
    }
    rmSync(`${target}.tmp`, { force: true });
    symlinkSync(source, `${target}.tmp`);
    renameSync(`${target}.tmp`, target);
  }

  /**
   * The user's config.toml is the source of truth for providers and models, so the private copy follows it on every
   * start. A `model_catalog_json` pointing at a missing file is dropped: Codex refuses to load such a config at all.
   */
  private syncConfig(): void {
    const raw = readIfPresent(path.join(this.source, 'config.toml'));
    if (raw === null && !this.sessionsFrom) return;
    // An added account's login always lives in its own home, never in the system keychain.
    const source = this.sessionsFrom
      ? `cli_auth_credentials_store = "file"\n${(raw ?? '').replace(/^[ \t]*cli_auth_credentials_store[ \t]*=.*(?:\r?\n|$)/gm, '')}`
      : raw!;
    const config = source.replace(/^[ \t]*model_catalog_json[ \t]*=[ \t]*"([^"\n]*)".*(?:\r?\n|$)/gm, (line, file: string) =>
      existsSync(path.resolve(this.directory, file)) ? line : '',
    );
    const target = path.join(this.directory, 'config.toml');
    if (readIfPresent(target) === config) return;
    writeFileSync(`${target}.tmp`, config, { mode: 0o600 });
    renameSync(`${target}.tmp`, target);
  }

  importSession(id: string): void {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
    const patterns = [`sessions/*/*/*/rollout-*-${id}.jsonl`, `archived_sessions/rollout-*-${id}.jsonl`];
    if (globSync(patterns, { cwd: this.directory }).length) return;
    const [rollout] = globSync(patterns, { cwd: this.source });
    if (!rollout) return;
    const target = path.join(this.directory, rollout);
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    seedFile(path.join(this.source, rollout), target);
  }
}

const SKILL_SCOPES = new Set(['user', 'repo', 'system', 'admin']);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * `SKILL.md` paths of user-scope skills in a one-cwd `skills/list` response, or null unless the response has exactly
 * that shape: one entry with a `skills` list (empty is fine) and an optional `errors` list, every skill an object with
 * a known `scope`, every user skill with a path. Codex discovers user skills from the real `$HOME`
 * (`~/.agents/skills`), not from `CODEX_HOME`, so a private home alone does not keep them out of a member session.
 */
export function userSkillPaths(res: unknown): string[] | null {
  const data = isObj(res) ? res.data : undefined;
  if (!Array.isArray(data) || data.length !== 1) return null;
  const entry: unknown = data[0];
  if (!isObj(entry) || !Array.isArray(entry.skills) || (entry.errors !== undefined && !Array.isArray(entry.errors))) return null;
  const paths: string[] = [];
  for (const sk of entry.skills as unknown[]) {
    if (!isObj(sk) || typeof sk.scope !== 'string' || !SKILL_SCOPES.has(sk.scope)) return null;
    if (sk.scope !== 'user') continue;
    if (typeof sk.path !== 'string' || !sk.path) return null;
    paths.push(sk.path);
  }
  return [...new Set(paths)];
}

/**
 * The user skills a member thread must disable, freshly scanned: the app-server caches `skills/list` per cwd (a
 * shared server would miss skills installed since), so the scan is forced. Fails closed: a member is not started
 * with an unknown skill set. Per-file scan `errors` are not fatal (a skill that fails to parse is not offered).
 */
export async function listUserSkillPaths(request: (method: string, params: unknown) => Promise<unknown>, cwd: string): Promise<string[]> {
  let res: unknown;
  try {
    res = await request('skills/list', { cwds: [cwd], forceReload: true });
  } catch (err) {
    throw new AdapterError(
      'unavailable',
      `codex skills/list failed, member session not started without its skill filter: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const paths = userSkillPaths(res);
  if (!paths)
    throw new AdapterError('protocol', 'codex skills/list returned no skill list; member session not started without its skill filter');
  return paths;
}
