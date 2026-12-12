import { useSyncExternalStore } from 'react';
import { loadBindingOverrides, resolveBindings, saveBindingOverrides, type BindingMap, type CommandId } from './keybindings';

/** 快捷键覆盖值的模块级存储：设置页修改后，全局监听器与命令面板即时同步，并持久化到 localStorage。 */
let overrides: BindingMap | null = null;
let resolved: Record<CommandId, string | null> | null = null;
const listeners = new Set<() => void>();

function ensure() {
  if (!overrides) overrides = loadBindingOverrides();
  if (!resolved) resolved = resolveBindings(overrides);
}

export function getBindings(): Record<CommandId, string | null> {
  ensure();
  return resolved!;
}
function getBindingOverrides(): BindingMap {
  ensure();
  return overrides!;
}

export function setBindingOverrides(next: BindingMap): void {
  overrides = next;
  resolved = resolveBindings(next);
  saveBindingOverrides(next);
  listeners.forEach((l) => l());
}

export function setBinding(id: CommandId, combo: string | null): void {
  setBindingOverrides({ ...getBindingOverrides(), [id]: combo });
}

export function resetBinding(id: CommandId): void {
  const { [id]: _drop, ...rest } = getBindingOverrides();
  setBindingOverrides(rest);
}

/** 仅测试用：丢弃内存缓存，下次读取重新从存储加载。 */
export function __resetKeybindingCache(): void {
  overrides = null;
  resolved = null;
  listeners.forEach((l) => l());
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useBindings(): Record<CommandId, string | null> {
  return useSyncExternalStore(subscribe, getBindings, getBindings);
}
