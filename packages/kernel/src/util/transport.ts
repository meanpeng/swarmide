import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Emitter } from './emitter';

export interface LineTransport {
  readonly pid: number | null;
  readonly exited: boolean;
  write(message: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onExit(listener: (info: { code: number | null; signal: string | null; error: string | null }) => void): () => void;
  close(graceMs?: number): Promise<void>;
  stderrTail(): string;
}

interface SpawnOptions {
  cwd: string;
  env: Record<string, string | undefined>;
}
export type SpawnFn = (command: string, args: string[], opts: SpawnOptions) => LineTransport;

const STDERR_TAIL = 8192;

export const spawnLineProcess: SpawnFn = (command, args, opts) => {
  const child = spawn(command, args, {
    cwd: opts.cwd,
    env: opts.env as NodeJS.ProcessEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true,
  });
  const messages = new Emitter<unknown>();
  const exits = new Emitter<{ code: number | null; signal: string | null; error: string | null }>();
  let exited = false,
    exitInfo: { code: number | null; signal: string | null; error: string | null } | null = null,
    stderr = '',
    spawnError: string | null = null;

  createInterface({ input: child.stdout }).on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      messages.emit(JSON.parse(trimmed));
    } catch {
      messages.emit({ __nonjson: line });
    }
  });
  child.stderr.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString('utf8')).slice(-STDERR_TAIL);
  });
  child.stdin.on('error', () => {});
  const finish = (code: number | null, signal: string | null) => {
    if (exited) return;
    exited = true;
    exitInfo = { code, signal, error: spawnError };
    setImmediate(() => exits.emit(exitInfo!));
  };
  child.on('error', (err) => {
    spawnError = err.message;
    finish(null, null);
  });
  child.on('exit', (code, signal) => finish(code, signal));

  const waitExit = (ms: number) =>
    new Promise<boolean>((resolve) => {
      if (exited) return resolve(true);
      const t = setTimeout(() => {
        off();
        resolve(false);
      }, ms);
      const off = exits.on(() => {
        clearTimeout(t);
        off();
        resolve(true);
      });
    });

  return {
    get pid() {
      return child.pid ?? null;
    },
    get exited() {
      return exited;
    },
    write(message) {
      if (exited || !child.stdin.writable) throw new Error('transport closed');
      child.stdin.write(JSON.stringify(message) + '\n');
    },
    onMessage: (l) => messages.on(l),
    onExit: (l) => {
      if (exitInfo) {
        const info = exitInfo;
        setImmediate(() => l(info));
        return () => {};
      }
      return exits.on(l);
    },
    async close(graceMs = 3000) {
      if (exited) return;
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      if (await waitExit(graceMs)) return;
      killGroup(child.pid, 'SIGTERM');
      if (await waitExit(2000)) return;
      killGroup(child.pid, 'SIGKILL');
      await waitExit(2000);
    },
    stderrTail: () => stderr,
  };
};

export function killGroup(pid: number | undefined | null, signal: NodeJS.Signals): boolean {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}
