#!/usr/bin/env node
import readline from 'node:readline';
import type { RpcFrame } from '@swarmide/shared';
import { createKernel, type KernelInstance } from './kernel';
import type { AttachedConnection } from './rpc/dispatcher';

const queuedLines: string[] = [],
  inflight = new Set<Promise<void>>();
let stdinClosed = false,
  kernel: KernelInstance | null = null,
  conn: AttachedConnection | null = null,
  shuttingDown = false;

const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  rl.close();
  queuedLines.length = 0;
  kernel?.rpc.stopAccepting();
  kernel?.mcpServer?.stopAccepting();
  await Promise.allSettled([...inflight]);
  conn?.detach();
  if (kernel) await kernel.close();
  process.exit(0);
};

function dispatchLine(raw: string): void {
  if (shuttingDown) return;
  const line = raw.trim();
  if (!line || !conn) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  const p = conn.handleFrame(parsed).finally(() => {
    inflight.delete(p);
    if (stdinClosed && inflight.size === 0) void shutdown();
  });
  inflight.add(p);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (raw) => {
  if (shuttingDown) return;
  if (conn) dispatchLine(raw);
  else queuedLines.push(raw);
});
rl.on('close', () => {
  stdinClosed = true;
  if (conn && inflight.size === 0) void shutdown();
});
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

const dbPath = process.env.SWARMIDE_DB_PATH;
void createKernel({ dbPath: dbPath || undefined, sweepOrphans: dbPath !== ':memory:' })
  .then((k) => {
    kernel = k;
    conn = k.rpc.attach((frame: RpcFrame) => {
      process.stdout.write(JSON.stringify(frame) + '\n');
    });
    for (const line of queuedLines.splice(0)) dispatchLine(line);
    if (stdinClosed && inflight.size === 0) void shutdown();
  })
  .catch((err) => {
    process.stderr.write(`[swarmide-kernel:stdio] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  });
