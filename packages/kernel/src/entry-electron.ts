import type { RpcFrame } from '@swarmide/shared';
import { createKernel, type KernelInstance } from './kernel';
import type { AttachedConnection } from './rpc/dispatcher';

// Disable Electron ASAR fs interception in the kernel utilityProcess so fs/rm on user repos
// containing node_modules/electron/.../*.asar never deadlocks or leaks handles.
(process as { noAsar?: boolean }).noAsar = true;

interface MessagePortLike {
  postMessage(message: unknown): void;
  start?: () => void;
  close?: () => void;
  on(event: 'message', listener: (ev: { data?: unknown } | unknown) => void): void;
  on(event: 'close', listener: () => void): void;
}
interface ParentPortLike {
  on(event: 'message', listener: (ev: { data?: unknown; ports?: MessagePortLike[] }) => void): void;
  postMessage?(message: unknown): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;
if (!parentPort || typeof parentPort.on !== 'function') {
  process.stderr.write('[swarmide-kernel:electron] process.parentPort is unavailable (not running inside Electron utilityProcess)\n');
  process.exit(1);
}

const activeConnections = new Set<AttachedConnection>(),
  queuedPorts: MessagePortLike[] = [];
const inflight = new Set<Promise<void>>();
const startingKernel = createKernel();
let kernel: KernelInstance | null = null,
  shuttingDown = false;

function attachPort(k: KernelInstance, port: MessagePortLike): void {
  const conn = k.rpc.attach((frame: RpcFrame) => port.postMessage(frame));
  activeConnections.add(conn);
  port.on('message', (ev) => {
    if (shuttingDown) return;
    const frame = ev && typeof ev === 'object' && 'data' in (ev as Record<string, unknown>) ? (ev as { data: unknown }).data : ev;
    const pending = conn.handleFrame(frame).finally(() => {
      inflight.delete(pending);
    });
    inflight.add(pending);
  });
  port.on('close', () => {
    conn.detach();
    activeConnections.delete(conn);
  });
  port.start?.();
}

function fatal(err: unknown): never {
  process.stderr.write(`[swarmide-kernel:electron] fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  kernel?.rpc.stopAccepting();
  kernel?.mcpServer?.stopAccepting();
  for (const c of activeConnections) c.detach();
  activeConnections.clear();
  for (const port of queuedPorts.splice(0)) port.close?.();
  try {
    await (kernel ?? (await startingKernel)).close(Promise.allSettled(inflight));
  } catch (err) {
    fatal(err);
  }
  process.exit(0);
}

parentPort.on('message', (ev) => {
  if ((ev?.data as { type?: unknown } | null)?.type === 'shutdown') {
    void shutdown();
    return;
  }
  if (shuttingDown) return;
  for (const port of Array.isArray(ev?.ports) ? ev.ports : [])
    if (kernel) attachPort(kernel, port);
    else queuedPorts.push(port);
});
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

void startingKernel
  .then((k) => {
    if (shuttingDown) return;
    kernel = k;
    for (const port of queuedPorts.splice(0)) attachPort(k, port);
  })
  .catch(fatal);
