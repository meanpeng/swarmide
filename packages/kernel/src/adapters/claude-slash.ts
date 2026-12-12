import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AbsPath, SlashCommandItem } from '@swarmide/shared';

function readFirstDescription(filePath: string): string {
  try {
    const raw = fs.readFileSync(filePath, 'utf8').slice(0, 1200);
    const fm = raw.match(/^---\s*\n([\s\S]*?)\n---/);
    const desc = fm?.[1]?.match(/^description:\s*["']?(.+?)["']?\s*$/m)?.[1];
    if (desc) return desc.trim().slice(0, 120);
    for (const line of raw.split('\n')) {
      const t = line.replace(/^#+\s*/, '').trim();
      if (t && t !== '---') return t.slice(0, 120);
    }
  } catch {
    /* ignore */
  }
  return '自定义指令';
}

export function listClaudeSlashCommands(projectDir?: AbsPath | null): SlashCommandItem[] {
  const out: SlashCommandItem[] = [];
  const seen = new Set<string>();
  const dirs = [
    path.join(os.homedir(), '.claude', 'commands'),
    ...(projectDir ? [path.join(path.resolve(projectDir), '.claude', 'commands')] : []),
  ];
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (!e.isFile() || !e.name.endsWith('.md')) continue;
      const name = e.name.slice(0, -3).trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push({
        name,
        description: readFirstDescription(path.join(dir, e.name)),
        source: 'claude',
        action: 'prompt',
        promptTemplate: `/${name} `,
      });
    }
  }
  return out;
}
