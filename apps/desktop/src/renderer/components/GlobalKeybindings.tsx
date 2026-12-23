import { useEffect } from 'react';
import { getBindings } from '../lib/useKeybindings';
import { matchCommand } from '../lib/keybindings';
import { useAppCommands } from '../lib/useAppCommands';

import { useSwarmStoreState } from '../store/SwarmContext';

function safeToStop(e: KeyboardEvent) {
  if (
    e.repeat ||
    document.querySelector(
      '[role=dialog],[role=alertdialog],[role=menu],[role=listbox],[data-radix-popper-content-wrapper],[data-chat-find],[data-state=open][aria-expanded=true]',
    )
  )
    return false;
  const target = e.target instanceof Element ? e.target : document.activeElement;
  if (target?.closest('.xterm,[data-testid=terminal-drawer],input,textarea,select,[role=combobox],[role=slider]')) return false;
  const editor = target?.closest('[contenteditable]');
  return (
    !editor ||
    (editor.matches('[data-testid=composer-editor]') && !editor.textContent && !editor.querySelector('img,[data-type="seat-mention"]'))
  );
}

/** 全局快捷键监听：按当前（可自定义的）绑定把按键派发到命令执行器。输入法组字期间不响应。 */
export function GlobalKeybindings() {
  const state = useSwarmStoreState();
  const { run } = useAppCommands();
  useEffect(() => {
    // Menus may unmount during capture before the global bubble listener runs.
    const blocked = new WeakSet<KeyboardEvent>();
    const capture = (event: KeyboardEvent) => {
      if (matchCommand(getBindings(), event) === 'turn.stop' && !safeToStop(event)) blocked.add(event);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (blocked.has(e) || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      // 设置页正在录制快捷键时，由录制框自行处理
      if ((e.target as HTMLElement | null)?.closest?.('[data-keybinding-recorder]')) return;
      const id = matchCommand(getBindings(), e);
      if (!id) return;
      const target = e.target instanceof Element ? e.target : document.activeElement;
      if (id === 'chat.find' && target?.closest('.xterm,[data-testid=terminal-drawer]')) return;
      if (id === 'turn.stop') {
        const st = state();
        if (st.primaryNav !== 'task' || st.centerTab !== 'chat' || st.paletteOpen || st.searchOpen || !safeToStop(e)) return;
      }
      e.preventDefault();
      run(id);
    };
    window.addEventListener('keydown', capture, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', capture, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [run, state]);
  return null;
}
