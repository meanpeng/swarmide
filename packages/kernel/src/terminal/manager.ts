/**
 * Built-in terminal sessions, managed by the kernel: one PTY per terminal (node-pty, see pty-node.ts), a bounded
 * replay buffer for re-attaching clients, 2 ms output coalescing, and close semantics that archive / shutdown can
 * join (a close in flight is tracked, never skipped).
 */
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { AbsPath, RpcEvents, SeatId, TaskId, TerminalSession } from '@swarmide/shared';
import { augmentedPath } from '../adapters/bins';
import { KernelError } from '../errors';
import { gitEnv } from '../worktree/git';
import { nodePtySpawner } from './pty-node';

const HISTORY_LIMIT = 256 * 1024;
const MAX_PER_TASK = 8;
/** Exited terminals kept per task for reading their last output; older ones are evicted. */
const MAX_EXITED_PER_TASK = 4;
const EXITED_HISTORY_LIMIT = 16 * 1024;
/** Output is coalesced for this long before it is sent, so bursts (builds, cat) become few RPC events. */
const FLUSH_MS = 2;
const FLUSH_BYTES = 64 * 1024;

export interface PtyProcess {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void | Promise<void>;
  onData(cb: (data: string) => void): void;
  onExit(cb: (code: number | null) => void): void;
}
export type PtySpawner = (opts: { shell: string; cwd: string; cols: number; rows: number; env: NodeJS.ProcessEnv }) => PtyProcess;

export function defaultShell(env: NodeJS.ProcessEnv = process.env): string {
  const s = env.SHELL;
  if (s && fs.existsSync(s)) return s;
  return fs.existsSync('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
}

export function terminalEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = gitEnv(base);
  delete env.GIT_TERMINAL_PROMPT;
  delete env.LC_ALL;
  env.PATH = augmentedPath(base);
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.LANG = base.LANG && /UTF-?8/i.test(base.LANG) ? base.LANG : 'en_US.UTF-8';
  return env;
}

const clampDim = (n: number | undefined, d: number) => Math.min(500, Math.max(10, Math.floor(n ?? d)));

interface Entry { info: TerminalSession; pty: PtyProcess; history: string; pending: string; timer: ReturnType<typeof setTimeout> | null }

export class TerminalManager {
  private readonly terms = new Map<string, Entry>();
  /** Closes still waiting for the process tree to die; archive/shutdown must join them, not skip them. */
  private readonly closing = new Map<string, { taskId: TaskId; seatId: SeatId | null; done: Promise<void> }>();

  constructor(
    private readonly emit: <E extends 'terminal/output' | 'terminal/exit'>(event: E, payload: RpcEvents[E]) => void,
    private readonly spawner: PtySpawner = nodePtySpawner,
    private readonly now: () => number = Date.now,
  ) {}

  open(p: { taskId: TaskId; seatId: SeatId | null; cwd: AbsPath; cols?: number; rows?: number; shell?: string }): TerminalSession {
    if (!fs.existsSync(p.cwd) || !fs.statSync(p.cwd).isDirectory()) throw new KernelError('bad_request', `终端工作目录不存在：${p.cwd}`);
    const live = [...this.terms.values()].filter((e) => e.info.taskId === p.taskId && !e.info.exited).length;
    if (live >= MAX_PER_TASK) throw new KernelError('conflict', `每个任务最多同时开 ${MAX_PER_TASK} 个终端`);
    const shell = p.shell ?? defaultShell();
    const id = `term_${randomUUID().slice(0, 8)}`;
    const info: TerminalSession = { id, taskId: p.taskId, seatId: p.seatId, cwd: p.cwd, shell, createdAt: this.now(), exited: false, exitCode: null };
    const pty = this.spawner({ shell, cwd: p.cwd, cols: clampDim(p.cols, 100), rows: clampDim(p.rows, 24), env: terminalEnv() });
    const entry: Entry = { info, pty, history: '', pending: '', timer: null };
    const flush = () => {
      if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
      if (!entry.pending) return;
      const data = entry.pending;
      entry.pending = '';
      this.emit('terminal/output', { terminalId: id, data });
    };
    this.terms.set(id, entry);
    pty.onData((data) => {
      entry.history += data;
      if (entry.history.length > HISTORY_LIMIT) entry.history = entry.history.slice(-HISTORY_LIMIT);
      entry.pending += data;
      if (entry.pending.length >= FLUSH_BYTES) flush();
      else if (!entry.timer) entry.timer = setTimeout(flush, FLUSH_MS);
    });
    pty.onExit((code) => {
      if (entry.info.exited) return;
      flush();
      entry.info = { ...entry.info, exited: true, exitCode: code };
      if (entry.history.length > EXITED_HISTORY_LIMIT) entry.history = entry.history.slice(-EXITED_HISTORY_LIMIT);
      this.evictExited(p.taskId);
      this.emit('terminal/exit', { terminalId: id, exitCode: code });
    });
    return { ...info };
  }

  private evictExited(taskId: TaskId): void {
    const dead = [...this.terms.values()].filter((e) => e.info.taskId === taskId && e.info.exited).sort((a, b) => a.info.createdAt - b.info.createdAt);
    for (const e of dead.slice(0, Math.max(0, dead.length - MAX_EXITED_PER_TASK))) this.terms.delete(e.info.id);
  }

  private get(id: string): Entry {
    const e = this.terms.get(id);
    if (!e) throw new KernelError('not_found', `终端不存在：${id}`);
    return e;
  }

  list(taskId?: TaskId): TerminalSession[] {
    return [...this.terms.values()].filter((e) => !taskId || e.info.taskId === taskId).map((e) => ({ ...e.info }));
  }
  history(id: string): { data: string } { return { data: this.get(id).history }; }
  write(id: string, data: string): { ok: true } {
    const e = this.get(id);
    if (e.info.exited) throw new KernelError('conflict', '终端已退出');
    e.pty.write(data);
    return { ok: true };
  }
  resize(id: string, cols: number, rows: number): { ok: true } {
    const e = this.get(id);
    if (!e.info.exited) e.pty.resize(clampDim(cols, 100), clampDim(rows, 24));
    return { ok: true };
  }
  close(id: string): Promise<{ ok: true }> {
    const inflight = this.closing.get(id);
    if (inflight) return inflight.done.then(() => ({ ok: true as const }));
    const e = this.get(id);
    this.terms.delete(id);
    if (e.info.exited) return Promise.resolve({ ok: true as const });
    const done = Promise.resolve(e.pty.kill()).catch(() => undefined).finally(() => { this.closing.delete(id); });
    this.closing.set(id, { taskId: e.info.taskId, seatId: e.info.seatId, done });
    return done.then(() => ({ ok: true as const }));
  }
  private async settle(pick: (c: { taskId: TaskId; seatId: SeatId | null }) => boolean, live: TerminalSession[]): Promise<void> {
    const pending = [...this.closing.values()].filter(pick).map((c) => c.done);
    await Promise.all([...live.map((t) => this.close(t.id)), ...pending]);
  }
  async closeTask(taskId: TaskId): Promise<void> { await this.settle((c) => c.taskId === taskId, this.list(taskId)); }
  async closeSeat(taskId: TaskId, seatId: SeatId): Promise<void> {
    await this.settle((c) => c.taskId === taskId && c.seatId === seatId, this.list(taskId).filter((t) => t.seatId === seatId));
  }
  async shutdown(): Promise<void> { await this.settle(() => true, this.list()); }
}
