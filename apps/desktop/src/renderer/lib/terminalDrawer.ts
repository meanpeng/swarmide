import { useSyncExternalStore } from 'react';

/** Open/closed state of the bottom terminal drawer. Tiny external store so the shared SwarmStore stays untouched. */
let open = false;
const listeners = new Set<() => void>();

export const terminalDrawer = {
  get: () => open,
  set(next: boolean) { if (open !== next) { open = next; listeners.forEach((l) => l()); } },
  toggle() { terminalDrawer.set(!open); },
  subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
};

export const useTerminalDrawerOpen = () => useSyncExternalStore(terminalDrawer.subscribe, terminalDrawer.get, terminalDrawer.get);
