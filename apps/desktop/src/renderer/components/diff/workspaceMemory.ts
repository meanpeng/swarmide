import { createExternalStore } from '../../lib/utils';
import { useCallback, useEffect, useRef } from 'react';
import { useSwarmSelector, useSwarmStoreState } from '../../store/SwarmContext';

const stores = new WeakMap<object, Map<string, unknown>>();
export function useWorkspaceValue<T>(key: string, initial: T) {
  const owner = useSwarmStoreState();
  let store = stores.get(owner);
  if (!store) {
    store = new Map();
    stores.set(owner, store);
  }
  if (!store.has(key)) store.set(key, createExternalStore(initial));
  const entry = store.get(key) as ReturnType<typeof createExternalStore<T>>;
  return [entry.use(), entry.set, entry.get] as const;
}

export function useWorkspaceRefresh(run: () => void, paused = false) {
  const task = useSwarmSelector((s) => s.snapshot?.task.id);
  const seq = useSwarmSelector(
    (s) =>
      s.boardEvents.findLast(
        (e) =>
          e.taskId === task &&
          ((e.kind === 'agent_message' && e.payload?.type === 'turn_message' && e.payload.turnEnd) ||
            (e.kind === 'system' && e.payload?.type === 'merge_applied')),
      )?.seq,
  );
  const latest = useRef(run);
  latest.current = run;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pending = useRef(false);
  const schedule = useCallback(() => {
    pending.current = true;
    clearTimeout(timer.current);
    if (!paused)
      timer.current = setTimeout(() => {
        pending.current = false;
        latest.current();
      }, 300);
  }, [paused]);
  const prev = useRef({ task, seq });
  useEffect(() => {
    if (prev.current.task !== task) pending.current = false;
    else if (pending.current || prev.current.seq !== seq) schedule();
    prev.current = { task, seq };
    window.addEventListener('focus', schedule);
    return () => {
      window.removeEventListener('focus', schedule);
      clearTimeout(timer.current);
    };
  }, [schedule, seq, task]);
}
