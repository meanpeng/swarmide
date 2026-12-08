import type { CommandName, CommandParams, CommandResult } from '@swarmide/shared';

export type RpcHandlerMap = {
  [M in CommandName]: (params: CommandParams<M>, eventSeq?: () => number) => CommandResult<M> | Promise<CommandResult<M>>;
};

export type DomainHandlers<K extends CommandName> = Pick<RpcHandlerMap, K>;
