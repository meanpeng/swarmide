import { useSwarmSelector, type SwarmState } from '../store/SwarmContext';

export function shallowEqual<T extends Record<string, unknown>>(a: T, b: T): boolean {
  if (Object.is(a, b)) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const k of keys) {
    if (!Object.is(a[k], b[k])) return false;
  }
  return true;
}

export function useShallowSwarm<T extends Record<string, unknown>>(selector: (s: SwarmState) => T): T {
  return useSwarmSelector(selector, shallowEqual);
}
