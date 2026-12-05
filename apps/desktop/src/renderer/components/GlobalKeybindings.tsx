import { useEffect } from 'react';
import { getBindings } from '../lib/useKeybindings';
import { matchCommand } from '../lib/keybindings';
import { useAppCommands } from '../lib/useAppCommands';

/** 全局快捷键监听：按当前（可自定义的）绑定把按键派发到命令执行器。输入法组字期间不响应。 */
export function GlobalKeybindings() {
  const { run } = useAppCommands();
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      // 设置页正在录制快捷键时，由录制框自行处理
      if ((e.target as HTMLElement | null)?.closest?.('[data-keybinding-recorder]')) return;
      const id = matchCommand(getBindings(), e);
      if (!id) return;
      e.preventDefault();
      run(id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [run]);
  return null;
}
