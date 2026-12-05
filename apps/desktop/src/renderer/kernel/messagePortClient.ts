import type {
  CommandName,
  CommandParams,
  CommandResult,
  EventName,
  KernelClient,
  RpcError,
  RpcEventFrame,
  RpcEvents,
  RpcFrame,
  RpcResponseFrame,
} from '@swarmide/shared';
import type { SwarmDesktopApi } from '@shared-desktop/desktopApi';

export class KernelRpcError extends Error {
  readonly code: RpcError['code'];
  readonly data?: unknown;

  constructor(err: RpcError) {
    super(err.message);
    this.name = 'KernelRpcError';
    this.code = err.code;
    this.data = err.data;
  }
}

export interface MessagePortClientOptions {
  desktopApi: SwarmDesktopApi;
  timeoutMs?: number;
  onEventGap?: (expectedSeq: number, actualSeq: number) => void;
}

export class MessagePortKernelClient implements KernelClient {
  private readonly desktopApi: SwarmDesktopApi;
  private readonly timeoutMs: number;
  private readonly onEventGap?: (expectedSeq: number, actualSeq: number) => void;
  private nextId = 1;
  private lastEventSeq = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Map<EventName, Set<(payload: never, eventSeq: number) => void>>();
  private unsubscribeFrame: (() => void) | null = null;

  constructor(opts: MessagePortClientOptions) {
    this.desktopApi = opts.desktopApi;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.onEventGap = opts.onEventGap;
    this.unsubscribeFrame = this.desktopApi.onKernelFrame((frame) => this.handleFrame(frame));
  }

  private handleFrame(frame: RpcFrame): void {
    if (frame.kind === 'res') this.handleResponse(frame);
    else if (frame.kind === 'evt') this.handleEvent(frame);
  }

  private handleResponse(frame: RpcResponseFrame): void {
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    this.pending.delete(frame.id);
    clearTimeout(entry.timer);
    if (frame.ok) entry.resolve(frame.result);
    else entry.reject(new KernelRpcError(frame.error));
  }

  private handleEvent(frame: RpcEventFrame): void {
    if (this.lastEventSeq > 0 && frame.eventSeq > this.lastEventSeq + 1) {
      this.onEventGap?.(this.lastEventSeq + 1, frame.eventSeq);
    }
    if (frame.eventSeq > this.lastEventSeq) this.lastEventSeq = frame.eventSeq;
    const set = this.listeners.get(frame.event);
    if (!set) return;
    for (const listener of set) listener(frame.payload as never, frame.eventSeq);
  }

  call<M extends CommandName>(method: M, params: CommandParams<M>): Promise<CommandResult<M>> {
    const id = this.nextId++;
    return new Promise<CommandResult<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC timeout after ${this.timeoutMs}ms: ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.desktopApi.sendKernelFrame({ kind: 'req', id, method, params });
    });
  }

  on<E extends EventName>(event: E, listener: (payload: RpcEvents[E], eventSeq: number) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const fn = listener as (payload: never, eventSeq: number) => void;
    set.add(fn);
    return () => { set?.delete(fn); };
  }

  dispose(): void {
    this.unsubscribeFrame?.();
    this.unsubscribeFrame = null;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Kernel client disposed'));
    }
    this.pending.clear();
    this.listeners.clear();
  }
}
