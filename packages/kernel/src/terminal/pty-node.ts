/**
 * node-pty backed PTY for the built-in terminal, plus the process-tree cleanup that makes closing a terminal
 * reliable: the shell is a session leader, its jobs live in other process groups and may ignore SIGHUP, so closing
 * HUPs the shell and foreground groups, then SIGKILLs every descendant that is still the same process.
 *
 * node-pty ships N-API prebuilds (prebuilds/<platform>-<arch>), which load in Node and Electron alike without a
 * rebuild. It is loaded lazily and from disk (never bundled) so the kernel still starts when it is missing.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { IPty } from 'node-pty';

export interface PtyProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void | Promise<void>;
  onData(cb: (data: string) => void): void;
  onExit(cb: (code: number | null) => void): void;
}
export type PtySpawner = (opts: { shell: string; cwd: string; cols: number; rows: number; env: NodeJS.ProcessEnv }) => PtyProcess;

type NodePty = typeof import('node-pty');
const require = createRequire(import.meta.url);
let nodePty: NodePty | null = null;

/** spawn-helper must be executable; npm skips node-pty's postinstall chmod when install scripts are blocked. */
function ensureSpawnHelperExecutable(pkgDir: string): void {
  for (const d of [path.join(pkgDir, 'build/Release'), path.join(pkgDir, `prebuilds/${process.platform}-${process.arch}`)]) {
    const helper = path.join(d, 'spawn-helper');
    try {
      if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
    } catch {
      /* read-only install: nothing more to do */
    }
  }
}

function loadNodePty(): NodePty {
  if (nodePty) return nodePty;
  let entry: string;
  try {
    entry = require.resolve('node-pty');
  } catch {
    throw new Error('内置终端依赖 node-pty，但没有找到该模块（请重新安装依赖或使用完整安装包）');
  }
  ensureSpawnHelperExecutable(path.resolve(path.dirname(entry), '..'));
  nodePty = require('node-pty') as NodePty;
  return nodePty;
}

interface ProcRow {
  ppid: number;
  started: string;
}

/** pid -> parent and start time (the start time guards against PID reuse between snapshot and signal). */
function psTable(): Promise<Map<number, ProcRow>> {
  return new Promise((resolve) => {
    const table = new Map<number, ProcRow>();
    // A sandbox that forbids running ps makes execFile throw synchronously (spawn EPERM), not call back.
    try {
      execFile('/bin/ps', ['-A', '-o', 'pid=,ppid=,lstart='], { maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
        if (err) {
          resolve(table);
          return;
        }
        for (const line of String(stdout).split('\n')) {
          const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
          if (m) table.set(Number(m[1]), { ppid: Number(m[2]), started: m[3]!.trim() });
        }
        resolve(table);
      });
    } catch {
      resolve(table);
    }
  });
}

/** Descendants of `root` (not including it) keyed by pid with their start time. */
function descendantsOf(table: Map<number, ProcRow>, root: number): Map<number, string> {
  const kids = new Map<number, number[]>();
  for (const [pid, row] of table) kids.set(row.ppid, [...(kids.get(row.ppid) ?? []), pid]);
  const found = new Map<number, string>();
  const todo = [root];
  while (todo.length)
    for (const c of kids.get(todo.pop()!) ?? []) {
      if (!found.has(c)) {
        found.set(c, table.get(c)!.started);
        todo.push(c);
      }
    }
  return found;
}

/** Never signal pgid <= 1 or our own group: a stale/zero foreground pgid must not turn into killpg(0). */
export function signalGroup(pgid: number, signal: NodeJS.Signals, ownGroup: number): void {
  if (!Number.isInteger(pgid) || pgid <= 1 || pgid === process.pid || pgid === ownGroup) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    /* gone */
  }
}

function psInt(col: string, pid: number, fallback: number): Promise<number> {
  return new Promise((resolve) => {
    try {
      execFile('/bin/ps', ['-o', `${col}=`, '-p', String(pid)], (err, out) =>
        resolve(err ? fallback : Number(String(out).trim()) || fallback),
      );
    } catch {
      resolve(fallback);
    }
  });
}

/** Process group of this (kernel) process; Node has no getpgrp, so ask ps. */
export const ownProcessGroup = (): Promise<number> => psInt('pgid', process.pid, process.pid);
const foregroundGroup = (pid: number): Promise<number> => psInt('tpgid', pid, 0);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Resolves true when `done` settles within `ms`. */
const within = (done: Promise<void>, ms: number) => Promise.race([done.then(() => true), sleep(ms).then(() => false)]);

export const nodePtySpawner: PtySpawner = ({ shell, cwd, cols, rows, env }) => {
  const pty: IPty = loadNodePty().spawn(shell, ['-l'], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd,
    env: env as Record<string, string>,
    encoding: 'utf8',
  });
  const exitCbs: Array<(c: number | null) => void> = [];
  let exited = false;
  const gone = new Promise<void>((resolve) => {
    pty.onExit(({ exitCode }) => {
      exited = true;
      for (const cb of exitCbs) cb(exitCode);
      resolve();
    });
  });
  return {
    write: (d) => {
      if (!exited) pty.write(d);
    },
    resize: (c, r) => {
      if (!exited) {
        try {
          pty.resize(c, r);
        } catch {
          /* raced with exit */
        }
      }
    },
    onData: (cb) => {
      pty.onData(cb);
    },
    onExit: (cb) => {
      exitCbs.push(cb);
    },
    /** Resolves once the shell is gone and every process of its tree has been signalled. */
    async kill() {
      if (exited) return;
      const pid = pty.pid;
      const own = await ownProcessGroup();
      const first = descendantsOf(await psTable(), pid);
      signalGroup(pid, 'SIGHUP', own);
      signalGroup(await foregroundGroup(pid), 'SIGHUP', own);
      try {
        pty.kill('SIGHUP');
      } catch {
        /* gone */
      }
      await within(gone, 400);
      const table = await psTable();
      const victims = new Map(descendantsOf(table, pid));
      for (const [p, started] of first) if (table.get(p)?.started === started) victims.set(p, started);
      if (!exited) {
        signalGroup(await foregroundGroup(pid), 'SIGKILL', own);
        signalGroup(pid, 'SIGKILL', own);
      }
      for (const p of victims.keys()) {
        try {
          process.kill(p, 'SIGKILL');
        } catch {
          /* gone */
        }
      }
      if (!exited) {
        try {
          pty.kill('SIGKILL');
        } catch {
          /* gone */
        }
      }
      await within(gone, 3000);
    },
  } satisfies PtyProcess;
};
