/**
 * 可自定义快捷键：组合键字符串解析、事件匹配、冲突检测与持久化。
 * 组合键格式：`Mod+Shift+K`。Mod = macOS 的 ⌘ / 其他平台的 Ctrl。
 */

export type CommandId =
  | 'palette.open' | 'search.open' | 'task.new' | 'task.export'
  | 'view.chat' | 'view.board' | 'view.diff' | 'view.files'
  | 'panel.toggleRight' | 'nav.settings';

export interface CommandDef { id: CommandId; title: string; defaultCombo: string | null }

export const COMMAND_DEFS: readonly CommandDef[] = [
  { id: 'palette.open', title: '打开命令面板', defaultCombo: 'Mod+Shift+P' },
  { id: 'search.open', title: '全局搜索', defaultCombo: 'Mod+K' },
  { id: 'task.new', title: '新建任务', defaultCombo: 'Mod+N' },
  { id: 'task.export', title: '导出当前任务为 Markdown', defaultCombo: 'Mod+Shift+E' },
  { id: 'view.chat', title: '切换到对话', defaultCombo: 'Mod+1' },
  { id: 'view.board', title: '切换到看板', defaultCombo: 'Mod+2' },
  { id: 'view.diff', title: '切换到 Diff', defaultCombo: 'Mod+3' },
  { id: 'view.files', title: '切换到文件', defaultCombo: 'Mod+4' },
  { id: 'panel.toggleRight', title: '显示/隐藏右侧成员栏', defaultCombo: 'Mod+Shift+B' },
  { id: 'nav.settings', title: '打开设置', defaultCombo: 'Mod+,' },
];

export type BindingMap = Partial<Record<CommandId, string | null>>;

const MODIFIER_ORDER = ['Mod', 'Alt', 'Shift'] as const;
const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Shift', 'Alt', 'AltGraph', 'Dead']);

const KEY_ALIASES: Record<string, string> = {
  esc: 'Escape', escape: 'Escape', return: 'Enter', enter: 'Enter', space: 'Space', ' ': 'Space',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  del: 'Delete', delete: 'Delete', backspace: 'Backspace', tab: 'Tab',
};

function normalizeKey(raw: string): string {
  const alias = KEY_ALIASES[raw.toLowerCase()];
  if (alias) return alias;
  return raw.length === 1 ? raw.toUpperCase() : raw[0]!.toUpperCase() + raw.slice(1);
}

/** 归一化组合键（修饰键固定顺序、主键大写）；非法（无主键 / 无修饰键）返回 null。 */
export function normalizeCombo(combo: string): string | null {
  const parts = combo.split('+').map((p) => p.trim()).filter(Boolean);
  // "Mod++"（主键为 +）会被 split 吞掉，这里显式处理
  const keyIsPlus = combo.trim().endsWith('++');
  const mods = new Set<string>();
  let key: string | null = null;
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'mod' || lower === 'cmd' || lower === 'meta' || lower === 'ctrl' || lower === 'control' || lower === 'command') mods.add('Mod');
    else if (lower === 'alt' || lower === 'option') mods.add('Alt');
    else if (lower === 'shift') mods.add('Shift');
    else if (key === null) key = normalizeKey(part);
    else return null;
  }
  if (keyIsPlus && key === null) key = '+';
  if (!key || mods.size === 0) return null;
  return [...MODIFIER_ORDER.filter((m) => mods.has(m)), key].join('+');
}

interface KeyEventLike { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

/** 键盘事件 → 组合键；纯修饰键或无 Mod/Alt 的单键返回 null（避免吞掉普通输入）。 */
export function comboFromEvent(e: KeyEventLike): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;
  const mods: string[] = [];
  if (e.metaKey || e.ctrlKey) mods.push('Mod');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (mods.length === 0) return null;
  // Alt 在 macOS 会改变 e.key（如 Alt+K → ˚），有 code 时优先用物理键
  let key = e.key;
  if (e.altKey && e.code) {
    if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
    else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  }
  return [...mods, normalizeKey(key)].join('+');
}

export function formatCombo(combo: string | null, isMac: boolean): string {
  if (!combo) return '未设置';
  return combo.split('+').map((p) => {
    if (p === 'Mod') return isMac ? '⌘' : 'Ctrl';
    if (p === 'Alt') return isMac ? '⌥' : 'Alt';
    if (p === 'Shift') return isMac ? '⇧' : 'Shift';
    return p;
  }).join(isMac ? '' : '+');
}

/** 合并默认值与用户覆盖；覆盖值为 null 表示显式清空，非法覆盖值回退默认。 */
export function resolveBindings(overrides: BindingMap = {}): Record<CommandId, string | null> {
  const out = {} as Record<CommandId, string | null>;
  for (const def of COMMAND_DEFS) {
    if (Object.prototype.hasOwnProperty.call(overrides, def.id)) {
      const v = overrides[def.id];
      if (v === null) { out[def.id] = null; continue; }
      const norm = typeof v === 'string' ? normalizeCombo(v) : null;
      out[def.id] = norm ?? def.defaultCombo;
    } else out[def.id] = def.defaultCombo;
  }
  return out;
}

/** 返回每个被多个命令占用的组合键 → 命令列表。 */
export function findConflicts(bindings: Record<CommandId, string | null>): Map<string, CommandId[]> {
  const byCombo = new Map<string, CommandId[]>();
  for (const [id, combo] of Object.entries(bindings) as [CommandId, string | null][]) {
    if (!combo) continue;
    byCombo.set(combo, [...(byCombo.get(combo) ?? []), id]);
  }
  for (const [combo, ids] of byCombo) if (ids.length < 2) byCombo.delete(combo);
  return byCombo;
}

/** 给 `id` 设置 `combo` 时会冲突的其他命令。 */
export function conflictsFor(bindings: Record<CommandId, string | null>, id: CommandId, combo: string): CommandId[] {
  return (Object.entries(bindings) as [CommandId, string | null][]).filter(([other, c]) => other !== id && c === combo).map(([other]) => other);
}

/** 按事件找命令；冲突组合下按 COMMAND_DEFS 顺序取第一个，保证确定性。 */
export function matchCommand(bindings: Record<CommandId, string | null>, e: KeyEventLike): CommandId | null {
  const combo = comboFromEvent(e);
  if (!combo) return null;
  return COMMAND_DEFS.find((d) => bindings[d.id] === combo)?.id ?? null;
}

export const KEYBINDINGS_STORAGE_KEY = 'tutti.keybindings.v1';

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function loadBindingOverrides(storage: StorageLike | undefined = safeStorage()): BindingMap {
  if (!storage) return {};
  try {
    const parsed: unknown = JSON.parse(storage.getItem(KEYBINDINGS_STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const known = new Set<string>(COMMAND_DEFS.map((d) => d.id));
    const out: BindingMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!known.has(k)) continue;
      if (v === null) out[k as CommandId] = null;
      else if (typeof v === 'string') { const n = normalizeCombo(v); if (n) out[k as CommandId] = n; }
    }
    return out;
  } catch { return {}; }
}

export function saveBindingOverrides(overrides: BindingMap, storage: StorageLike | undefined = safeStorage()): void {
  if (!storage) return;
  try {
    if (Object.keys(overrides).length === 0) storage.removeItem(KEYBINDINGS_STORAGE_KEY);
    else storage.setItem(KEYBINDINGS_STORAGE_KEY, JSON.stringify(overrides));
  } catch { /* 配额/隐私模式下静默失败，快捷键仍在本次会话生效 */ }
}

function safeStorage(): StorageLike | undefined {
  try { return typeof localStorage === 'undefined' ? undefined : localStorage; } catch { return undefined; }
}
