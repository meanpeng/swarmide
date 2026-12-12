import { Emitter } from './emitter';
import type { LineTransport } from './transport';

export type RpcId = number | string;
export interface IncomingRequest {
  id: RpcId;
  method: string;
  params: unknown;
}
export interface IncomingNotification {
  method: string;
  params: unknown;
}

export class JsonRpcError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }
}

type RpcResponse<T> = { result: T } | { error: JsonRpcError };
interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  received?: (response: RpcResponse<unknown>) => void;
  timer: NodeJS.Timeout | null;
}

export class JsonRpcPeer {
  private nextId = 1;
  private readonly pending = new Map<RpcId, Pending>();
  readonly notifications = new Emitter<IncomingNotification>();
  readonly requests = new Emitter<IncomingRequest>();
  readonly unknown = new Emitter<unknown>();
  private closed = false;

  constructor(readonly transport: LineTransport) {
    transport.onMessage((m) => this.dispatch(m));
    transport.onExit((info) => {
      this.closed = true;
      const reason = new Error(`process exited (code=${info.code}, signal=${info.signal}${info.error ? `, ${info.error}` : ''})`);
      for (const [id, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        this.pending.delete(id);
        p.reject(reason);
      }
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number, received?: (response: RpcResponse<T>) => void): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`rpc closed: ${method}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`rpc timeout: ${method} (${timeoutMs}ms)`));
          }, timeoutMs)
        : null;
      timer?.unref?.();
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, received: received as Pending['received'], timer });
      try {
        this.transport.write(params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (!this.closed) this.transport.write(params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params });
  }
  respond(id: RpcId, result: unknown): void {
    if (!this.closed) this.transport.write({ jsonrpc: '2.0', id, result });
  }
  respondError(id: RpcId, code: number, message: string): void {
    if (!this.closed) this.transport.write({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private dispatch(m: unknown): void {
    if (!m || typeof m !== 'object') return this.unknown.emit(m);
    const msg = m as {
      id?: RpcId;
      method?: string;
      params?: unknown;
      result?: unknown;
      error?: { code: number; message: string; data?: unknown };
    };
    if (msg.method === undefined && msg.id !== undefined && ('result' in msg || 'error' in msg)) {
      const p = this.pending.get(msg.id);
      if (!p) return this.unknown.emit(m);
      this.pending.delete(msg.id);
      if (p.timer) clearTimeout(p.timer);
      if (msg.error) {
        const error = new JsonRpcError(msg.error.message, msg.error.code, msg.error.data);
        p.reject(error);
        p.received?.({ error });
      } else {
        p.resolve(msg.result);
        p.received?.({ result: msg.result });
      }
      return;
    }
    if (typeof msg.method === 'string' && msg.id !== undefined)
      return this.requests.emit({ id: msg.id, method: msg.method, params: msg.params });
    if (typeof msg.method === 'string') return this.notifications.emit({ method: msg.method, params: msg.params });
    this.unknown.emit(m);
  }
}
