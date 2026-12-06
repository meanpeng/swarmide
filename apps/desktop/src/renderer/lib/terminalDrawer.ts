import { createExternalStore } from './utils';

const store = createExternalStore(false);

export const terminalDrawer = {
  get: store.get,
  set: store.set,
  toggle: () => store.set(!store.get()),
  subscribe: store.subscribe,
};

export const useTerminalDrawerOpen = store.use;
