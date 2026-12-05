import { copyFileSync, constants, globSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function seedFile(source: string, target: string): void {
  try {
    copyFileSync(source, target, constants.COPYFILE_EXCL);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'EEXIST') throw error;
  }
}

export class CodexHome {
  private readonly source: string;

  constructor(readonly directory: string, env = process.env) {
    this.source = path.resolve(env.CODEX_HOME || path.join(env.HOME || os.homedir(), '.codex'));
    if (this.source === directory) throw new Error('SwarmIDE requires a separate Codex home');
  }

  prepare(): void {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // Seed independently writable copies. In particular, Codex can refresh its own auth file.
    for (const name of ['config.toml', 'auth.json', 'AGENTS.md']) {
      seedFile(path.join(this.source, name), path.join(this.directory, name));
    }
  }

  importSession(id: string): void {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) return;
    const patterns = [
      `sessions/*/*/*/rollout-*-${id}.jsonl`,
      `archived_sessions/rollout-*-${id}.jsonl`,
    ];
    if (globSync(patterns, { cwd: this.directory }).length) return;
    const [rollout] = globSync(patterns, { cwd: this.source });
    if (!rollout) return;
    const target = path.join(this.directory, rollout);
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    seedFile(path.join(this.source, rollout), target);
  }
}
