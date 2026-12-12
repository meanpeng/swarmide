import type { CommandName, CommandParams, CommandResult, EventName, RpcEvents } from '@swarmide/shared';
import type { SyncContext } from '../sync/context';

/** Typed RPC method bound to the store's *current* client. Methods whose params accept `{}` may omit them. */
export type RpcMethod<M extends CommandName> =
  {} extends CommandParams<M>
    ? (params?: CommandParams<M>) => Promise<CommandResult<M>>
    : (params: CommandParams<M>) => Promise<CommandResult<M>>;

/** Subscribes to a kernel event on the current client; returns the unsubscribe (no-op while disconnected). */
export type EventSubscriber<E extends EventName> = (listener: (payload: RpcEvents[E]) => void) => () => void;

/**
 * Binds one kernel command. The method is `async` on purpose: `requireClient` throws while
 * disconnected and callers must observe that as a rejected promise, never a synchronous throw.
 */
export function bindRpc<M extends CommandName>(ctx: SyncContext, method: M): RpcMethod<M> {
  const run = async (params?: CommandParams<M>): Promise<CommandResult<M>> =>
    ctx.requireClient().call(method, (params ?? {}) as CommandParams<M>);
  return run as RpcMethod<M>;
}

const noop = () => {};

export function bindEvent<E extends EventName>(ctx: SyncContext, event: E): EventSubscriber<E> {
  return (listener) => {
    const c = ctx.state.client;
    return c ? c.on(event, (payload) => listener(payload)) : noop;
  };
}
