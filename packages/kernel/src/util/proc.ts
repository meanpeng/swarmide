import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
}

export interface ProcessInspector {
  list(): ProcRow[];
  cwdOf(pids: number[]): Map<number, string>;
  kill(pid: number, signal: NodeJS.Signals): boolean;
  isAlive(pid: number): boolean;
}

export const systemInspector: ProcessInspector = {
  list() {
    const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const rows: ProcRow[] = [];
    for (const line of out.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
      if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] ?? '' });
    }
    return rows;
  },
  cwdOf(pids) {
    const res = new Map<number, string>();
    if (pids.length === 0) return res;
    let out = '';
    try {
      out = execFileSync('lsof', ['-a', '-d', 'cwd', '-Fn', '-p', pids.join(',')], { encoding: 'utf8' });
    } catch (err) {
      out = String((err as { stdout?: string }).stdout ?? '');
    }
    let cur: number | null = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('p')) cur = Number(line.slice(1));
      else if (line.startsWith('n') && cur !== null) res.set(cur, line.slice(1));
    }
    return res;
  },
  kill(pid, signal) {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  },
  isAlive(pid) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
  },
};

export function descendantsOf(rootPid: number, rows: ProcRow[]): ProcRow[] {
  const byParent = new Map<number, ProcRow[]>();
  for (const r of rows) (byParent.get(r.ppid) ?? byParent.set(r.ppid, []).get(r.ppid)!).push(r);
  const out: ProcRow[] = [],
    queue = [rootPid],
    seen = new Set<number>([rootPid]);
  while (queue.length) {
    for (const c of byParent.get(queue.shift()!) ?? []) {
      if (seen.has(c.pid)) continue;
      seen.add(c.pid);
      out.push(c);
      queue.push(c.pid);
    }
  }
  return out;
}

const normalizeCommand = (cmd: string): string =>
  cmd
    .replace(/["'\\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
const SHELL_WRAPPER = /^(?:\/\S*\/)?(?:zsh|bash|sh)\s+-l?c\s+/;
const innerCommand = (normalized: string): string => normalized.replace(SHELL_WRAPPER, '');

function sameDir(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  return real(a) === real(b);
}

export interface OrphanItem {
  id: string;
  command: string;
  cwd: string;
}
export interface OrphanMatch {
  matched: Map<string, ProcRow>;
  unresolved: { item: OrphanItem; candidates: ProcRow[] }[];
}

export function matchOrphans(rootPid: number, rows: ProcRow[], cwdMap: Map<number, string>, items: OrphanItem[]): OrphanMatch {
  const desc = descendantsOf(rootPid, rows);
  const matched = new Map<string, ProcRow>(),
    unresolved: OrphanMatch['unresolved'] = [];
  const parentOf = new Map(rows.map((r) => [r.pid, r.ppid] as const));
  for (const item of items) {
    const want = normalizeCommand(item.command),
      wantInner = innerCommand(want);
    const cands = desc.filter((r) => {
      const have = normalizeCommand(r.command);
      const cwd = cwdMap.get(r.pid);
      return (have === want || have === wantInner || innerCommand(have) === wantInner) && cwd !== undefined && sameDir(cwd, item.cwd);
    });
    const candPids = new Set(cands.map((c) => c.pid));
    const topmost = cands.filter((c) => {
      for (let p = parentOf.get(c.pid); p !== undefined && p !== rootPid && p > 1; p = parentOf.get(p)) if (candPids.has(p)) return false;
      return true;
    });
    if (topmost.length === 1) matched.set(item.id, topmost[0]!);
    else unresolved.push({ item, candidates: topmost });
  }
  return { matched, unresolved };
}

export function killTree(inspector: ProcessInspector, root: ProcRow, rows: ProcRow[], signal: NodeJS.Signals = 'SIGTERM'): number[] {
  const killed: number[] = [];
  for (const v of [root, ...descendantsOf(root.pid, rows)].reverse()) if (inspector.kill(v.pid, signal)) killed.push(v.pid);
  return killed;
}

export interface PidRecord {
  pid: number;
  backend: string;
  marker: string;
  startedAt: number;
}

export class PidRegistry {
  constructor(
    private readonly file: string | null,
    private readonly inspector: ProcessInspector = systemInspector,
  ) {}

  private read(): PidRecord[] {
    if (!this.file) return [];
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(v) ? (v as PidRecord[]) : [];
    } catch {
      return [];
    }
  }

  private write(list: PidRecord[]): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  add(rec: PidRecord): void {
    const list = this.read().filter((r) => r.pid !== rec.pid);
    list.push(rec);
    this.write(list);
  }
  remove(pid: number): void {
    const list = this.read(),
      next = list.filter((r) => r.pid !== pid);
    if (next.length !== list.length) this.write(next);
  }

  sweep(): { killed: number[]; skipped: number[] } {
    const list = this.read(),
      killed: number[] = [],
      skipped: number[] = [],
      kept: PidRecord[] = [];
    if (list.length === 0) return { killed, skipped };
    let rows: ProcRow[] = [];
    try {
      rows = this.inspector.list();
    } catch {
      return { killed, skipped: list.map((r) => r.pid) };
    }
    const byPid = new Map(rows.map((r) => [r.pid, r] as const));
    for (const rec of list) {
      const live = byPid.get(rec.pid);
      if (!live) continue;
      if (!live.command.includes(rec.marker) || live.pgid !== rec.pid) {
        skipped.push(rec.pid);
        continue;
      }
      // Its parent kernel is still alive (e.g. a retry started before the old kernel exited): not an orphan yet,
      // so keep the record for a later sweep once launchd adopts it (ppid 1).
      if (live.ppid !== 1) {
        skipped.push(rec.pid);
        kept.push(rec);
        continue;
      }
      try {
        process.kill(-rec.pid, 'SIGTERM');
      } catch {
        /* gone */
      }
      setTimeout(() => {
        try {
          process.kill(-rec.pid, 'SIGKILL');
        } catch {
          /* gone */
        }
      }, 2000).unref();
      killed.push(rec.pid);
    }
    this.write(kept);
    return { killed, skipped };
  }
}
