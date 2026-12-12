import type { RpcError, RpcErrorCode } from '@swarmide/shared';

/** Error that maps 1:1 onto an RPC error frame. */
export class KernelError extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'KernelError';
  }

  toRpc(): RpcError {
    return this.data === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, data: this.data };
  }
}

export function toRpcError(err: unknown): RpcError {
  if (err instanceof KernelError) return err.toRpc();
  return { code: 'internal', message: err instanceof Error ? err.message : String(err) };
}
