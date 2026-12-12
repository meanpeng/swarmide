import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asRecord, isRecord, type JsonRecord } from '../../src/util/json';
import type { LineTransport } from '../../src/util/transport';

export interface Frame {
  dir: 'in' | 'out' | 'note';
  t?: number;
  msg?: JsonRecord;
  note?: string;
}

export function kernelPkgDir(): string {
  if (process.env.SWARMIDE_TEST_PACKAGE_DIR) return process.env.SWARMIDE_TEST_PACKAGE_DIR;
  for (let dir = path.dirname(fileURLToPath(import.meta.url)); ; dir = path.dirname(dir)) {
    const pj = path.join(dir, 'package.json');
    if (fs.existsSync(pj) && JSON.parse(fs.readFileSync(pj, 'utf8')).name === '@swarmide/kernel') return dir;
    if (path.dirname(dir) === dir) throw new Error('kernel package dir not found');
  }
}

export const loadFixture = (backend: 'claude' | 'codex' | 'agy', name: string): Frame[] =>
  fs
    .readFileSync(path.join(kernelPkgDir(), 'fixtures/protocol', backend, `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Frame);

export class Clock {
  t = 1_800_000_000_000;
  readonly base = 1_800_000_000_000;
  now = (): number => this.t;
  at(frameT: number | undefined): void {
    if (typeof frameT === 'number') this.t = Math.max(this.t, this.base + frameT);
  }
}

export interface ReplayOptions {
  protocol: 'jsonrpc' | 'claude';
  clock: Clock;
  synthetic?: (msg: JsonRecord & { method: string }) => unknown;
  pid?: number;
  skippable?: string[];
}

export class ReplayTransport implements LineTransport {
  readonly written: JsonRecord[] = [];
  readonly extra: JsonRecord[] = [];
  readonly skipped: Frame[] = [];
  readonly pid: number | null;
  exited = false;
  private cursor = 0;
  private readonly idMap = new Map<string, number | string>();
  private readonly msgListeners = new Set<(m: unknown) => void>();
  private readonly exitListeners = new Set<(i: { code: number | null; signal: string | null; error: string | null }) => void>();
  private queue: Promise<void> = Promise.resolve();
  private started = false;

  constructor(
    readonly frames: Frame[],
    private readonly opts: ReplayOptions,
  ) {
    this.pid = opts.pid ?? null;
  }
  private start(): void {
    if (!this.started) {
      this.started = true;
      this.pumpUntilOut();
    }
  }
  onMessage(l: (m: unknown) => void): () => void {
    this.msgListeners.add(l);
    queueMicrotask(() => this.start());
    return () => this.msgListeners.delete(l);
  }
  onExit(l: (i: { code: number | null; signal: string | null; error: string | null }) => void): () => void {
    this.exitListeners.add(l);
    return () => this.exitListeners.delete(l);
  }
  stderrTail(): string {
    return '';
  }

  async close(): Promise<void> {
    if (this.exited) return;
    await this.idle();
    this.exited = true;
    for (const l of [...this.exitListeners]) l({ code: 0, signal: null, error: null });
  }
  crash(code = 1): void {
    this.exited = true;
    for (const l of [...this.exitListeners]) l({ code, signal: null, error: null });
  }

  async idle(): Promise<void> {
    let q: Promise<void>;
    do {
      q = this.queue;
      await q;
      await new Promise((r) => setImmediate(r));
    } while (q !== this.queue);
  }
  remaining(): Frame[] {
    return this.frames.slice(this.cursor).filter((f) => f.dir !== 'note');
  }

  write(message: unknown): void {
    if (this.exited) throw new Error('transport closed');
    const actual: unknown = JSON.parse(JSON.stringify(message));
    if (!isRecord(actual)) throw new Error(`replay transport: written frame is not a JSON object: ${JSON.stringify(actual)}`);
    this.written.push(actual);
    this.start();
    const idx = this.findMatch(actual);
    if (idx < 0) {
      this.extra.push(actual);
      this.replySynthetic(actual);
      return;
    }
    for (let i = this.cursor; i < idx; i++) if (this.frames[i]!.dir !== 'note') this.skipped.push(this.frames[i]!);
    const expected = this.frames[idx]!;
    this.cursor = idx + 1;
    if (this.opts.protocol === 'jsonrpc' && expected.msg?.method && expected.msg.id !== undefined && isRpcId(actual.id))
      this.idMap.set(String(expected.msg.id), actual.id);
    this.pumpUntilOut();
  }

  private key(msg: JsonRecord | undefined): string {
    const m = msg ?? {};
    if (this.opts.protocol === 'jsonrpc') return m.method ? `${m.id !== undefined ? 'req' : 'note'}:${m.method}` : `res:${String(m.id)}`;
    return m.type === 'control_request'
      ? `cr:${asRecord(m.request).subtype}`
      : m.type === 'control_response'
        ? `cres:${asRecord(m.response).request_id}`
        : `t:${m.type}`;
  }

  private findMatch(actual: JsonRecord): number {
    const want = this.key(actual),
      skippable = new Set(this.opts.skippable ?? []);
    for (let i = this.cursor; i < this.frames.length; i++) {
      const f = this.frames[i]!;
      if (f.dir !== 'out') continue;
      const k = this.key(f.msg);
      if (k === want) return i;
      if (!skippable.has(k)) return -1;
    }
    return -1;
  }

  private replySynthetic(actual: JsonRecord): void {
    const method = actual.method;
    if (this.opts.protocol !== 'jsonrpc' || actual.id === undefined || typeof method !== 'string' || !method) return;
    const result = this.opts.synthetic?.({ ...actual, method });
    this.deliver(
      result === undefined
        ? { jsonrpc: '2.0', id: actual.id, error: { code: -32601, message: `not in recording: ${method}` } }
        : { jsonrpc: '2.0', id: actual.id, result },
      undefined,
    );
  }

  private pumpUntilOut(): void {
    while (this.cursor < this.frames.length) {
      const f = this.frames[this.cursor]!;
      if (f.dir === 'out') return;
      this.cursor++;
      if (f.dir === 'note') continue;
      let msg = f.msg;
      if (this.opts.protocol === 'jsonrpc' && msg && msg.method === undefined && msg.id !== undefined) {
        const mapped = this.idMap.get(String(msg.id));
        if (mapped === undefined) continue;
        msg = { ...msg, id: mapped };
      }
      this.deliver(msg, f.t);
    }
  }

  private deliver(msg: unknown, t: number | undefined): void {
    this.queue = this.queue.then(
      () =>
        new Promise<void>((resolve) => {
          setImmediate(() => {
            if (!this.exited) {
              this.opts.clock.at(t);
              for (const l of [...this.msgListeners]) l(msg);
            }
            resolve();
          });
        }),
    );
  }
}

const isRpcId = (v: unknown): v is number | string => typeof v === 'number' || typeof v === 'string';
