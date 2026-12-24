import { safeLocalStorage } from './utils';

export type CommandId =
  | 'palette.open'
  | 'search.open'
  | 'task.new'
  | 'task.export'
  | 'view.chat'
  | 'view.board'
  | 'view.diff'
  | 'view.files'
  | 'view.preview'
  | 'panel.toggleRight'
  | 'chat.find'
  | 'turn.stop'
  | 'task.next'
  | 'task.prev'
  | 'task.nextPending'
  | 'terminal.toggle'
  | 'nav.settings';

export interface CommandDef {
  id: CommandId;
  title: string;
  defaultCombo: string | null;
}

export type BindingMap = Partial<Record<CommandId, string | null>>;

export const COMMAND_DEFS: readonly CommandDef[] = [
  { id: 'palette.open', title: '打开命令面板', defaultCombo: 'Mod+Shift+P' },
  { id: 'search.open', title: '全局搜索', defaultCombo: 'Mod+K' },
  { id: 'task.new', title: '新建任务', defaultCombo: 'Mod+N' },
  { id: 'task.export', title: '导出当前任务为 Markdown', defaultCombo: 'Mod+Shift+E' },
  { id: 'view.chat', title: '切换到对话', defaultCombo: 'Mod+1' },
  { id: 'view.board', title: '切换到看板', defaultCombo: 'Mod+2' },
  { id: 'view.diff', title: '切换到 Diff', defaultCombo: 'Mod+3' },
  { id: 'view.files', title: '切换到文件', defaultCombo: 'Mod+4' },
  { id: 'view.preview', title: '切换到预览', defaultCombo: 'Mod+5' },
  { id: 'panel.toggleRight', title: '显示/隐藏右侧成员栏', defaultCombo: 'Mod+Shift+B' },
  { id: 'chat.find', title: '查找当前对话', defaultCombo: 'Mod+F' },
  { id: 'turn.stop', title: '停止当前回合', defaultCombo: 'Escape' },
  { id: 'task.next', title: '下一个任务', defaultCombo: 'Ctrl+Tab' },
  { id: 'task.prev', title: '上一个任务', defaultCombo: 'Ctrl+Shift+Tab' },
  { id: 'task.nextPending', title: '跳到下一个待处理任务', defaultCombo: 'Mod+Shift+J' },
  { id: 'terminal.toggle', title: '显示/隐藏终端', defaultCombo: 'Ctrl+`' },
  { id: 'nav.settings', title: '打开设置', defaultCombo: 'Mod+,' },
];

const MODIFIER_ORDER = ['Mod', 'Ctrl', 'Alt', 'Shift'] as const;
const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Shift', 'Alt', 'AltGraph', 'Dead']);
const MODIFIER_ALIASES = new Map<string, (typeof MODIFIER_ORDER)[number]>([
  ['mod', 'Mod'],
  ['cmd', 'Mod'],
  ['meta', 'Mod'],
  ['ctrl', 'Ctrl'],
  ['control', 'Ctrl'],
  ['command', 'Mod'],
  ['alt', 'Alt'],
  ['option', 'Alt'],
  ['shift', 'Shift'],
]);
const KEY_ALIASES = new Map<string, string>([
  ['esc', 'Escape'],
  ['escape', 'Escape'],
  ['return', 'Enter'],
  ['enter', 'Enter'],
  ['space', 'Space'],
  [' ', 'Space'],
  ['up', 'ArrowUp'],
  ['down', 'ArrowDown'],
  ['left', 'ArrowLeft'],
  ['right', 'ArrowRight'],
  ['del', 'Delete'],
  ['delete', 'Delete'],
  ['backspace', 'Backspace'],
  ['tab', 'Tab'],
]);
const MAC_MODS = new Map<string, string>([
  ['Ctrl', '⌃'],
  ['Mod', '⌘'],
  ['Alt', '⌥'],
  ['Shift', '⇧'],
]);
const OTHER_MODS = new Map<string, string>([
  ['Mod', 'Ctrl'],
  ['Alt', 'Alt'],
  ['Shift', 'Shift'],
]);

function normalizeKey(raw: string): string {
  return KEY_ALIASES.get(raw.toLowerCase()) ?? (raw.length === 1 ? raw.toUpperCase() : raw[0]!.toUpperCase() + raw.slice(1));
}

export function normalizeCombo(combo: string): string | null {
  const parts = combo
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  const keyIsPlus = combo.trim().endsWith('++');
  const mods = new Set<string>();
  let key: string | null = null;
  for (const part of parts) {
    const mod = MODIFIER_ALIASES.get(part.toLowerCase());
    if (mod) mods.add(mod);
    else if (key === null) key = normalizeKey(part);
    else return null;
  }
  if (keyIsPlus && key === null) key = '+';
  return key && (mods.size > 0 || key === 'Escape') ? [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+') : null;
}

interface KeyEventLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export function comboFromEvent(e: KeyEventLike): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const mods = [
    ...(e.metaKey ? ['Mod'] : []),
    ...(e.ctrlKey ? ['Ctrl'] : []),
    ...(e.altKey ? ['Alt'] : []),
    ...(e.shiftKey ? ['Shift'] : []),
  ];
  if (!mods.length) return e.key === 'Escape' ? 'Escape' : null;
  let key = e.key;
  if (e.altKey && e.code) {
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  }
  return [...mods, normalizeKey(key)].join('+');
}

export function formatCombo(combo: string | null, isMac: boolean): string {
  if (!combo) return '未设置';
  const labels = isMac ? MAC_MODS : OTHER_MODS;
  return combo
    .split('+')
    .map((p) => labels.get(p) ?? p)
    .join(isMac ? '' : '+');
}

export function resolveBindings(overrides: BindingMap = {}): Record<CommandId, string | null> {
  const out = {} as Record<CommandId, string | null>;
  for (const def of COMMAND_DEFS) {
    if (Object.prototype.hasOwnProperty.call(overrides, def.id)) {
      const v = overrides[def.id];
      out[def.id] = v === null ? null : ((typeof v === 'string' ? normalizeCombo(v) : null) ?? def.defaultCombo);
    } else {
      out[def.id] = def.defaultCombo;
    }
  }
  return out;
}

export function findConflicts(bindings: Record<CommandId, string | null>): Map<string, CommandId[]> {
  const byCombo = new Map<string, CommandId[]>();
  for (const [id, combo] of Object.entries(bindings) as [CommandId, string | null][]) {
    if (combo) byCombo.set(combo, [...(byCombo.get(combo) ?? []), id]);
  }
  for (const [combo, ids] of byCombo) if (ids.length < 2) byCombo.delete(combo);
  return byCombo;
}

export const conflictsFor = (bindings: Record<CommandId, string | null>, id: CommandId, combo: string): CommandId[] =>
  (Object.entries(bindings) as [CommandId, string | null][]).filter(([other, c]) => other !== id && c === combo).map(([other]) => other);

export function matchCommand(bindings: Record<CommandId, string | null>, e: KeyEventLike): CommandId | null {
  const combo = comboFromEvent(e);
  if (!combo) return null;
  const exact = COMMAND_DEFS.find((d) => bindings[d.id] === combo);
  if (exact) return exact.id;
  if (e.ctrlKey && !e.metaKey && !navigator.platform.includes('Mac'))
    return COMMAND_DEFS.find((d) => bindings[d.id] === combo.replace('Ctrl+', 'Mod+'))?.id ?? null;
  return null;
}

export const KEYBINDINGS_STORAGE_KEY = 'tutti.keybindings.v1';
type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function loadBindingOverrides(storage: StorageLike | undefined = safeLocalStorage()): BindingMap {
  if (!storage) return {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEYBINDINGS_STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const known = new Set<string>(COMMAND_DEFS.map((d) => d.id));
    const out: BindingMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!known.has(k)) continue;
      if (v === null) out[k as CommandId] = null;
      else if (typeof v === 'string') {
        const n = normalizeCombo(v);
        if (n) out[k as CommandId] = n;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function saveBindingOverrides(overrides: BindingMap, storage: StorageLike | undefined = safeLocalStorage()): void {
  if (!storage) return;
  try {
    if (Object.keys(overrides).length === 0) storage.removeItem(KEYBINDINGS_STORAGE_KEY);
    else storage.setItem(KEYBINDINGS_STORAGE_KEY, JSON.stringify(overrides));
  } catch {
    // ignore storage errors
  }
}
