import type { RpcCommands } from './rpc/commands';
import type { RpcEvents } from './rpc/events';

export * from './rpc/commands';
export * from './rpc/events';
export type { TaskSnapshot, TaskSummary } from './views/task';

export const CONTRACT_VERSION = '0.12.0' as const;

export const ATTENTION_BATCH_LIMIT = 100;

export type CommandName = keyof RpcCommands;
export type EventName = keyof RpcEvents;
export type CommandParams<M extends CommandName> = RpcCommands[M]['params'];
export type CommandResult<M extends CommandName> = RpcCommands[M]['result'];

export type RpcErrorCode =
  | 'bad_request'
  | 'not_found'
  | 'conflict'
  | 'mention_rejected'
  | 'backend_unavailable'
  | 'quota_exhausted'
  | 'contract_mismatch'
  | 'internal';

export interface RpcError {
  code: RpcErrorCode;
  message: string;
  data?: unknown;
}

export type RpcRequestFrame<M extends CommandName = CommandName> = { kind: 'req'; id: number; method: M; params: CommandParams<M> };
export type RpcResponseFrame<M extends CommandName = CommandName> =
  | { kind: 'res'; id: number; ok: true; result: CommandResult<M> }
  | { kind: 'res'; id: number; ok: false; error: RpcError };
export type RpcEventFrame<E extends EventName = EventName> = { kind: 'evt'; eventSeq: number; event: E; payload: RpcEvents[E] };
export type RpcFrame = RpcRequestFrame | RpcResponseFrame | RpcEventFrame;

export interface KernelClient {
  call<M extends CommandName>(method: M, params: CommandParams<M>): Promise<CommandResult<M>>;
  on<E extends EventName>(event: E, listener: (payload: RpcEvents[E], eventSeq: number) => void): () => void;
}
