/** An offline stand-in for `codex app-server`: several accounts, quota, sign-in, and threads shared between homes. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import type { BoardRecord, Seat, SeatId, TaskId } from '@swarmide/shared';
import { CodexAdapter } from '../../src/adapters/codex';
import { defaultDeps } from '../../src/adapters/types';
import { createKernel, type KernelInstance } from '../../src/kernel';
import { asRecord } from '../../src/util/json';
import { PidRegistry } from '../../src/util/proc';
import type { LineTransport } from '../../src/util/transport';
import { fakeInspector, waitFor } from './adapters';
import { hireSeats, makeFakeAdapters } from './flow';

type ExitInfo = { code: number | null; signal: string | null; error: string | null };

export interface FakeUser {
  plan: string;
  workspace?: string;
  /** Used share of the five-hour window; back to 0 once `resetsAt` has passed. */
  used: number;
  resetsAt: number;
  allowed?: boolean | null;
  /** How usage reads behave. */
  reads?: 'ok' | 'error' | 'hang';
}
interface FakeTurn {
  id: string;
  threadId: string;
  text: string;
  user: string | null;
  proc: FakeProcess;
  open: boolean;
}

class FakeProcess implements LineTransport {
  exited = false;
  private readonly messages = new Set<(m: unknown) => void>();
  private readonly exits = new Set<(i: ExitInfo) => void>();
  readonly calls: string[] = [];
  readonly threads = new Set<string>();
  constructor(
    readonly pid: number,
    readonly home: string,
    readonly sqliteHome: string,
    private readonly codex: FakeCodex,
  ) {}
  get loginFile(): string {
    return path.join(this.home, 'auth.json');
  }
  get user(): string | null {
    try {
      return String(asRecord(JSON.parse(fs.readFileSync(this.loginFile, 'utf8'))).user);
    } catch {
      return null;
    }
  }
  /** What Codex does when a token is renewed: it rewrites the login file of the home it was started in. */
  refreshLogin(): void {
    fs.writeFileSync(this.loginFile, JSON.stringify({ user: this.user, renewedBy: this.pid }));
  }
  push(msg: unknown): void {
    setImmediate(() => {
      if (!this.exited) for (const l of [...this.messages]) l(msg);
    });
  }
  write(raw: unknown): void {
    if (this.exited) throw new Error('transport closed');
    const msg = asRecord(raw);
    const method = String(msg.method ?? '');
    this.calls.push(method);
    if (msg.id === undefined) return;
    try {
      const result = this.codex.handle(this, method, asRecord(msg.params));
      if (result !== undefined) this.push({ id: msg.id, result });
    } catch (err) {
      this.push({ id: msg.id, error: { code: -32000, message: (err as Error).message } });
    }
  }
  onMessage(l: (m: unknown) => void): () => void {
    this.messages.add(l);
    return () => this.messages.delete(l);
  }
  onExit(l: (i: ExitInfo) => void): () => void {
    this.exits.add(l);
    return () => this.exits.delete(l);
  }
  async close(): Promise<void> {
    if (this.exited) return;
    this.exited = true;
    for (const l of [...this.exits]) l({ code: 0, signal: null, error: null });
  }
  stderrTail(): string {
    return '';
  }
}

class FakeCodex {
  readonly users = new Map<string, FakeUser>();
  readonly processes: FakeProcess[] = [];
  readonly turns: FakeTurn[] = [];
  readonly signedOut: string[] = [];
  readonly compactions: FakeTurn[] = [];
  /** Turns of a user with quota end by themselves instead of staying open until `finish`. */
  autoFinish = false;
  authUrl = 'https://auth.openai.com/oauth/authorize?x=1';
  /** Threads a turn ran in: only these can be resumed by another process. */
  private readonly stored = new Set<string>();
  private readonly logins = new Map<string, FakeProcess>();
  private next = 1;

  user(name: string, over: Partial<FakeUser> = {}): FakeUser {
    const u: FakeUser = { plan: 'plus', used: 0.1, resetsAt: Date.now() + 3_600_000, ...over };
    this.users.set(name, u);
    return u;
  }
  usedOf(name: string): number {
    const u = this.users.get(name)!;
    return Date.now() >= u.resetsAt ? 0 : u.used;
  }
  readonly spawn = (_cmd: string, _args: string[], opts: { env: Record<string, string | undefined> }): FakeProcess => {
    const proc = new FakeProcess(9000 + this.processes.length, opts.env.CODEX_HOME!, opts.env.CODEX_SQLITE_HOME!, this);
    this.processes.push(proc);
    return proc;
  };
  alive(): FakeProcess[] {
    return this.processes.filter((p) => !p.exited);
  }
  openTurns(): FakeTurn[] {
    return this.turns.filter((t) => t.open);
  }

  /** The held usage read of `user`, once it was asked for. */
  heldRead(user: string): FakeProcess | undefined {
    return this.alive().find((p) => p.user === user && p.calls.at(-1) === 'account/rateLimits/read');
  }
  /** Answers it: with a usage share, or with an error when null. Request 3 follows initialize and account/read. */
  answerRead(user: string, used: number | null): void {
    const proc = this.heldRead(user)!;
    if (used === null) return proc.push({ id: 3, error: { code: -32000, message: 'offline' } });
    const primary = { usedPercent: used * 100, windowDurationMins: 300, resetsAt: Date.now() / 1000 + 60 };
    proc.push({ id: 3, result: { ordinaryUsageAllowed: true, rateLimits: { planType: 'plus', primary } } });
  }

  /** The browser side of the pending sign-in. */
  completeLogin(user: string | null): void {
    const [loginId, proc] = [...this.logins].at(-1)!;
    this.logins.delete(loginId);
    if (user) fs.writeFileSync(proc.loginFile, JSON.stringify({ user }));
    proc.push({ method: 'account/login/completed', params: { loginId, success: !!user, error: user ? null : 'denied' } });
  }

  finish(turn: FakeTurn, how: 'ok' | 'quota' | 'error' | 'interrupted' = 'ok'): void {
    turn.open = false;
    const { threadId, id, proc } = turn;
    const error =
      how === 'quota'
        ? { message: "You've hit your usage limit.", codexErrorInfo: 'usageLimitExceeded' }
        : how === 'error'
          ? { message: 'compaction failed' }
          : null;
    if (how === 'ok')
      proc.push({ method: 'item/completed', params: { threadId, turnId: id, item: { id: `m${id}`, type: 'agentMessage', text: '完成' } } });
    proc.push({
      method: 'turn/completed',
      params: { threadId, turn: { id, status: error ? 'failed' : how === 'interrupted' ? 'interrupted' : 'completed', error } },
    });
  }

  handle(proc: FakeProcess, method: string, params: Record<string, unknown>): unknown {
    const name = proc.user;
    const user = name ? this.users.get(name) : undefined;
    const threadId = String(params.threadId ?? '');
    switch (method) {
      case 'account/read':
        if (!name || !user) return { account: null, userId: null, requiresOpenaiAuth: true };
        return {
          account: { type: 'chatgpt', email: `${name}@example.com`, planType: user.plan, workspaceName: user.workspace ?? null },
          userId: `id-${name}`,
          requiresOpenaiAuth: true,
        };
      case 'account/rateLimits/read': {
        if (!name || !user || user.reads === 'error') throw new Error('usage unavailable');
        if (user.reads === 'hang') return undefined;
        const used = this.usedOf(name);
        return {
          ordinaryUsageAllowed: user.allowed ?? null,
          rateLimits: {
            planType: user.plan,
            primary: { usedPercent: used * 100, windowDurationMins: 300, resetsAt: user.resetsAt / 1000 },
            secondary: { usedPercent: 5, windowDurationMins: 10080, resetsAt: (Date.now() + 7 * 86_400_000) / 1000 },
          },
        };
      }
      case 'account/login/start': {
        const loginId = `login${this.next++}`;
        this.logins.set(loginId, proc);
        return { type: 'chatgpt', loginId, authUrl: this.authUrl };
      }
      case 'account/login/cancel':
        this.logins.delete(String(params.loginId));
        return { status: 'canceled' };
      case 'account/logout':
        if (name) this.signedOut.push(name);
        fs.rmSync(proc.loginFile, { force: true });
        return {};
      case 'skills/list':
        return { data: [{ cwd: '/', skills: [] }] };
      case 'thread/start': {
        const id = `thread-${this.next++}`;
        proc.threads.add(id);
        return { thread: { id }, model: 'gpt' };
      }
      case 'thread/resume':
        if (!proc.threads.has(threadId) && !this.stored.has(threadId)) throw new Error(`no rollout found for thread id ${threadId}`);
        proc.threads.add(threadId);
        return { thread: { id: threadId }, model: 'gpt' };
      case 'thread/unsubscribe':
        proc.threads.delete(threadId);
        return { status: 'unsubscribed' };
      case 'turn/start': {
        if (!proc.threads.has(threadId)) throw new Error(`thread not loaded ${threadId}`);
        const text = JSON.stringify(params.input);
        const refused = !!name && this.usedOf(name) >= 1;
        const turn: FakeTurn = { id: `turn${this.next++}`, threadId, text, user: name, proc, open: !refused };
        this.stored.add(threadId);
        this.turns.push(turn);
        proc.refreshLogin();
        if (refused) setImmediate(() => this.finish(turn, 'quota'));
        else if (this.autoFinish) setImmediate(() => this.finish(turn));
        return { turn: { id: turn.id } };
      }
      case 'thread/compact/start': {
        // Codex compacts in a turn of its own, which only the test ends (`finish`).
        const turn: FakeTurn = { id: `turn${this.next++}`, threadId, text: '', user: name, proc, open: true };
        this.compactions.push(turn);
        proc.push({ method: 'turn/started', params: { threadId, turn: { id: turn.id } } });
        return {};
      }
      case 'turn/interrupt': {
        const turn = this.turns.find((t) => t.id === params.turnId)!;
        turn.open = false;
        proc.push({ method: 'turn/completed', params: { threadId, turn: { id: turn.id, status: 'interrupted' } } });
        return {};
      }
      default:
        return {};
    }
  }
}

const model = { backend: 'codex' as const, modelId: 'gpt', effort: null };

/** A real kernel and Codex adapter in a temporary data directory, talking to `FakeCodex` only. */
export async function codexRig(t: TestContext, opts: { local?: Partial<FakeUser>; accounts?: Record<string, Partial<FakeUser>> } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'swarmide-accounts-'));
  const userHome = path.join(root, 'user-codex');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(userHome, { recursive: true });
  const localLogin = path.join(userHome, 'auth.json');
  const codex = new FakeCodex();
  codex.user('u1', opts.local);
  fs.writeFileSync(localLogin, JSON.stringify({ user: 'u1' }));
  const kernels: KernelInstance[] = [];
  t.after(async () => {
    for (const k of kernels) await k.close().catch(() => undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const boot = async (dir = dataDir, dbPath?: string) => {
    const deps = defaultDeps({
      bin: '/fake/codex',
      env: { PATH: '/usr/bin:/bin', HOME: root, CODEX_HOME: userHome },
      spawn: codex.spawn as never,
      exec: async () => ({ stdout: '0.179.0', stderr: '', code: 0 }),
      inspector: fakeInspector([]),
      pids: new PidRegistry(null),
    });
    const adapter = new CodexAdapter(deps, {
      homeDirectory: path.join(dir, 'codex-home'),
      accountsDirectory: path.join(dir, 'codex-accounts'),
    });
    const kernel = await createKernel({
      dataDir: dir,
      dbPath,
      startMcp: false,
      sweepOrphans: false,
      adapters: { ...makeFakeAdapters(), codex: adapter },
      orchestrator: { maxGlobalConcurrent: 10, maxPerBackendConcurrent: 10 },
    });
    kernels.push(kernel);
    return kernel;
  };

  const add = async (k: KernelInstance, user: string) => {
    const before = k.orchestrator.codexAccounts.view().accounts.length;
    await k.rpc.call('codexAccounts/login', {});
    codex.completeLogin(user);
    await waitFor(() => k.orchestrator.codexAccounts.view().login === null, `sign-in of ${user}`);
    const view = k.orchestrator.codexAccounts.view();
    if (view.accounts.length !== before + 1) throw new Error(`account ${user} was not added: ${view.loginResult?.message}`);
    return view.accounts.at(-1)!;
  };

  const kernel = await boot();
  for (const [name, user] of Object.entries(opts.accounts ?? {})) {
    codex.user(name, user);
    await add(kernel, name);
  }
  return { root, dataDir, userHome, localLogin, codex, kernel, boot, add };
}

export async function codexTask(
  k: KernelInstance,
  members: { handle: string; access: 'read' | 'write' }[] = [],
  projectDir: string | null = null,
) {
  // Hiring wakes the lead; with members it runs on another backend so that only theirs are Codex turns.
  const lead = members.length ? { ...model, backend: 'claude-code' as const } : model;
  const { task } = await k.orchestrator.createTask({ title: '换号', projectDir, lead, permission: 'read_only' });
  const seats = members.length
    ? await hireSeats(
        k.orchestrator,
        task.id,
        task.leadSeatId,
        members.map((m) => ({ ...m, backend: 'codex' as const, modelId: 'gpt' })),
      )
    : [];
  return { taskId: task.id, leadId: task.leadSeatId, seats };
}

export const ask = (k: KernelInstance, taskId: TaskId, seatId: SeatId, text: string) =>
  k.orchestrator.sendMessage({ taskId, text, mentions: [], focusSeatId: seatId, clientMessageId: `${seatId}-${text}` });
export const seatOf = (k: KernelInstance, taskId: TaskId, seatId: SeatId): Seat => k.store.tasks.getSeat(taskId, seatId)!;
export const boardOf = (k: KernelInstance, taskId: TaskId): BoardRecord[] => k.store.board.page(taskId, undefined, 200);
export const rowsOf = (k: KernelInstance, taskId: TaskId, type: string): BoardRecord[] =>
  boardOf(k, taskId).filter((e) => (e.payload as { type?: string } | null)?.type === type);
export const currentNumber = (k: KernelInstance): number => k.orchestrator.codexAccounts.view().accounts.find((a) => a.current)!.number;
