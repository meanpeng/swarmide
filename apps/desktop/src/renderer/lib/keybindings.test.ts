import { describe, expect, it } from 'vitest';
import {
  COMMAND_DEFS,
  comboFromEvent,
  conflictsFor,
  findConflicts,
  formatCombo,
  loadBindingOverrides,
  matchCommand,
  normalizeCombo,
  resolveBindings,
  saveBindingOverrides,
  KEYBINDINGS_STORAGE_KEY,
} from './keybindings';

const ev = (o: Partial<{ key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) => ({
  key: 'a',
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...o,
});

function memStorage(initial: Record<string, string> = {}) {
  const m = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    m,
  };
}

describe('normalizeCombo', () => {
  it.each<[string, string | null]>([
    ['shift+cmd+p', 'Mod+Shift+P'],
    ['Ctrl+Alt+k', 'Ctrl+Alt+K'],
    ['Mod+esc', 'Mod+Escape'],
    ['Mod+,', 'Mod+,'],
    ['Mod++', 'Mod++'],
    ['K', null],
    ['Mod', null],
    ['Mod+A+B', null],
    ['', null],
  ])('normalizeCombo(%j) -> %j', (input, expected) => {
    expect(normalizeCombo(input)).toBe(expected);
  });
});

describe('comboFromEvent / matchCommand', () => {
  it.each<[Parameters<typeof ev>[0], string | null]>([
    [{ key: 'k', metaKey: true }, 'Mod+K'],
    [{ key: 'k', ctrlKey: true, shiftKey: true }, 'Ctrl+Shift+K'],
    [{ key: 'Meta', metaKey: true }, null],
    [{ key: 'k' }, null],
    [{ key: 'Shift', shiftKey: true }, null],
    [{ key: '˚', code: 'KeyK', altKey: true, metaKey: true }, 'Mod+Alt+K'],
  ])('comboFromEvent(%j) -> %j', (input, expected) => {
    expect(comboFromEvent(ev(input))).toBe(expected);
  });

  it('matches default bindings and custom overrides', () => {
    const b = resolveBindings(),
      custom = resolveBindings({ 'search.open': 'Mod+J' });
    expect(matchCommand(b, ev({ key: 'k', metaKey: true }))).toBe('search.open');
    expect(matchCommand(b, ev({ key: 'P', metaKey: true, shiftKey: true }))).toBe('palette.open');
    expect(matchCommand(b, ev({ key: 'x', metaKey: true }))).toBeNull();
    expect(matchCommand(custom, ev({ key: 'k', metaKey: true }))).toBeNull();
    expect(matchCommand(custom, ev({ key: 'j', ctrlKey: true }))).toBe('search.open');
  });
});

describe('resolveBindings & conflicts', () => {
  it('defaults have no conflicts, supports null/fallback, and resolves conflicts deterministically', () => {
    expect(findConflicts(resolveBindings()).size).toBe(0);
    expect(new Set(COMMAND_DEFS.map((d) => d.id)).size).toBe(COMMAND_DEFS.length);

    const b1 = resolveBindings({ 'task.new': null, 'view.chat': 'garbage' });
    expect(b1['task.new']).toBeNull();
    expect(b1['view.chat']).toBe('Mod+1');

    const b2 = resolveBindings({ 'view.board': 'Mod+1' });
    expect(findConflicts(b2).get('Mod+1')).toEqual(['view.chat', 'view.board']);
    expect(conflictsFor(resolveBindings(), 'view.board', 'Mod+1')).toEqual(['view.chat']);
    expect(conflictsFor(resolveBindings(), 'view.board', 'Mod+2')).toEqual([]);
    expect(matchCommand(b2, ev({ key: '1', metaKey: true }))).toBe('view.chat');
  });
});

describe('persistence & formatCombo', () => {
  it('round-trips overrides, drops junk, tolerates corrupt storage and cleans empty key', () => {
    const s = memStorage();
    saveBindingOverrides({ 'search.open': 'Mod+J', 'task.new': null }, s);
    expect(loadBindingOverrides(s)).toEqual({ 'search.open': 'Mod+J', 'task.new': null });
    s.m.set(KEYBINDINGS_STORAGE_KEY, JSON.stringify({ 'search.open': 'cmd+j', bogus: 'Mod+X', 'task.new': 'nope', 'view.chat': 5 }));
    expect(loadBindingOverrides(s)).toEqual({ 'search.open': 'Mod+J' });

    const bad = memStorage({ [KEYBINDINGS_STORAGE_KEY]: '{not json' });
    expect(loadBindingOverrides(bad)).toEqual({});
    saveBindingOverrides({ 'search.open': 'Mod+J' }, bad);
    saveBindingOverrides({}, bad);
    expect(bad.m.has(KEYBINDINGS_STORAGE_KEY)).toBe(false);
  });

  it('renders mac and non-mac forms', () => {
    expect(formatCombo('Mod+Shift+P', true)).toBe('⌘⇧P');
    expect(formatCombo('Mod+Shift+P', false)).toBe('Ctrl+Shift+P');
    expect(formatCombo(null, true)).toBe('未设置');
  });
});
