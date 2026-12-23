import { useSyncExternalStore } from 'react';
const key = 'swarmide.sendKey';
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
let choice: boolean | undefined;
function read() {
  try {
    return localStorage.getItem(key) === 'mod';
  } catch {
    return choice ?? false;
  }
}
export function useModEnter() {
  return useSyncExternalStore(subscribe, read);
}
export function SendKeySetting() {
  const mod = useModEnter();
  return (
    <label className="flex items-center justify-between gap-3 text-sm">
      发送消息
      <select
        className="rounded-md border border-border bg-background p-2"
        value={mod ? 'mod' : 'enter'}
        onChange={(e) => {
          choice = e.target.value === 'mod';
          try {
            localStorage.setItem(key, e.target.value);
          } catch {
            /* Storage unavailable */
          }
          listeners.forEach((fn) => fn());
        }}
      >
        <option value="enter">Enter 发送</option>
        <option value="mod">⌘Enter 发送</option>
      </select>
    </label>
  );
}
