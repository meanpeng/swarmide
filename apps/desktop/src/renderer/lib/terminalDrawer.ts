import { createExternalStore } from './utils';

const store = createExternalStore(false);

export const terminalDrawer = {
  get: store.get,
  set: store.set,
  toggle: () => store.set(!store.get()),
  subscribe: store.subscribe,
};

export const useTerminalDrawerOpen = store.use;

export interface TerminalChunk {
  data: string;
  offset?: number;
  endOffset?: number;
}

/**
 * Trims a terminal output chunk against the cursor of characters already written to xterm.
 * Offsets are the kernel's monotonic character positions; a chunk without offsets (legacy kernel)
 * is written as-is and leaves the cursor untouched.
 */
export function unseenTerminalChunk(cursor: number | null, chunk: TerminalChunk): { data: string; cursor: number | null } {
  const { data, offset, endOffset } = chunk;
  if (offset === undefined || endOffset === undefined || cursor === null) return { data, cursor: endOffset ?? cursor };
  if (endOffset <= cursor) return { data: '', cursor };
  return { data: offset < cursor ? data.slice(cursor - offset) : data, cursor: endOffset };
}
