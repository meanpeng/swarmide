import type { BoardRecord, EventName, RpcEvents } from '@swarmide/shared';

/**
 * The kernel's internal event bus: the RPC events, except that board rows travel as stored `BoardRecord`s.
 * The RPC dispatcher projects them onto the wire `BoardEvent` union in one place (`util/turn-message.ts`).
 */
export type KernelEvents = Omit<RpcEvents, 'board/appended' | 'board/updated'> & {
  'board/appended': { event: BoardRecord };
  'board/updated': { event: BoardRecord };
};

export type KernelEventName = EventName & keyof KernelEvents;
