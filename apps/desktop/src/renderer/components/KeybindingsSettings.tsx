import { useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Badge, Button } from '@/components/ui';
import {
  COMMAND_DEFS, comboFromEvent, conflictsFor, findConflicts, formatCombo, type CommandId,
} from '../lib/keybindings';
import { resetBinding, setBinding, setBindingOverrides, useBindings } from '../lib/useKeybindings';

const titleOf = (id: CommandId) => COMMAND_DEFS.find((d) => d.id === id)?.title ?? id;

export function KeybindingsSettings() {
  const bindings = useBindings();
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  const conflicts = findConflicts(bindings);

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault(); e.stopPropagation();
      if (e.key === 'Escape') { setRecording(null); return; }
      if (e.key === 'Backspace' || e.key === 'Delete') { setBinding(recording, null); setWarning(null); setRecording(null); return; }
      const combo = comboFromEvent(e);
      if (!combo) return;
      const clash = conflictsFor(bindings, recording, combo);
      setWarning(clash.length > 0 ? `${formatCombo(combo, isMac)} 与「${clash.map(titleOf).join('」「')}」冲突，冲突时仅先定义的命令生效，请调整其一。` : null);
      setBinding(recording, combo);
      setRecording(null);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording, bindings, isMac]);

  return (
    <section className="space-y-3" data-testid="settings-keybindings">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-ui font-semibold text-foreground">快捷键</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">点击快捷键后按下新组合；Esc 取消，退格/Delete 清空。设置保存在本机。</p>
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => { setBindingOverrides({}); setWarning(null); }}>
          <RotateCcw className="size-3.5" />全部恢复默认
        </Button>
      </div>
      {warning && <div role="alert" data-testid="keybinding-warning" className="rounded-md border border-warning/30 bg-warning/10 px-3 py-1.5 text-xs text-warning-subtle-foreground">{warning}</div>}
      <div className="divide-y divide-border rounded-xl border border-border">
        {COMMAND_DEFS.map((d) => {
          const combo = bindings[d.id];
          const conflicted = combo ? conflicts.has(combo) : false;
          const isDefault = combo === d.defaultCombo;
          return (
            <div key={d.id} className="flex items-center justify-between gap-3 px-3.5 py-2">
              <span className="text-ui text-foreground">{d.title}</span>
              <div className="flex items-center gap-2">
                {conflicted && <Badge variant="warning">冲突</Badge>}
                <Button
                  type="button" variant="outline" size="sm" data-keybinding-recorder data-testid={`keybinding-${d.id}`}
                  onClick={() => { setWarning(null); setRecording(recording === d.id ? null : d.id); }}
                  className="h-7 min-w-[96px] font-mono text-xs"
                >
                  {recording === d.id ? '按下新组合…' : formatCombo(combo, isMac)}
                </Button>
                <Button type="button" variant="ghost" size="icon-sm" aria-label={`恢复「${d.title}」默认快捷键`} disabled={isDefault} onClick={() => { resetBinding(d.id); setWarning(null); }}>
                  <RotateCcw className="size-3.5" />
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
