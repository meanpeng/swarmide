import { describe, expect, it } from 'vitest';
import {
  COMMAND_DEFS, comboFromEvent, conflictsFor, findConflicts, formatCombo, loadBindingOverrides,
  matchCommand, normalizeCombo, resolveBindings, saveBindingOverrides, KEYBINDINGS_STORAGE_KEY,
} from './keybindings';

const ev = (o: Partial<{ key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }>) =>
  ({ key: 'a', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });

function memStorage(initial: Record<string, string> = {}) {
  const m = new Map(Object.entries(initial));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

describe('normalizeCombo', () => {
  it('orders modifiers, uppercases key and accepts aliases', () => {
    expect(normalizeCombo('shift+cmd+p')).toBe('Mod+Shift+P');
    expect(normalizeCombo('Ctrl+Alt+k')).toBe('Mod+Alt+K');
    expect(normalizeCombo('Mod+esc')).toBe('Mod+Escape');
    expect(normalizeCombo('Mod+,')).toBe('Mod+,');
    expect(normalizeCombo('Mod++')).toBe('Mod++');
  });
  it('rejects combos without modifier or key, or with two keys', () => {
    expect(normalizeCombo('K')).toBeNull();
    expect(normalizeCombo('Mod')).toBeNull();
    expect(normalizeCombo('Mod+A+B')).toBeNull();
    expect(normalizeCombo('')).toBeNull();
  });
});

describe('comboFromEvent / matchCommand', () => {
  it('treats meta and ctrl as Mod and ignores bare modifiers or unmodified keys', () => {
    expect(comboFromEvent(ev({ key: 'k', metaKey: true }))).toBe('Mod+K');
    expect(comboFromEvent(ev({ key: 'k', ctrlKey: true, shiftKey: true }))).toBe('Mod+Shift+K');
    expect(comboFromEvent(ev({ key: 'Meta', metaKey: true }))).toBeNull();
    expect(comboFromEvent(ev({ key: 'k' }))).toBeNull();
    expect(comboFromEvent(ev({ key: 'Shift', shiftKey: true }))).toBeNull();
  });
  it('uses the physical key under Alt (macOS composes characters)', () => {
    expect(comboFromEvent(ev({ key: '˚', code: 'KeyK', altKey: true, metaKey: true }))).toBe('Mod+Alt+K');
  });
  it('matches default bindings and custom overrides', () => {
    const b = resolveBindings();
    expect(matchCommand(b, ev({ key: 'k', metaKey: true }))).toBe('search.open');
    expect(matchCommand(b, ev({ key: 'P', metaKey: true, shiftKey: true }))).toBe('palette.open');
    expect(matchCommand(b, ev({ key: 'x', metaKey: true }))).toBeNull();
    const custom = resolveBindings({ 'search.open': 'Mod+J' });
    expect(matchCommand(custom, ev({ key: 'k', metaKey: true }))).toBeNull();
    expect(matchCommand(custom, ev({ key: 'j', ctrlKey: true }))).toBe('search.open');
  });
});

describe('resolveBindings & conflicts', () => {
  it('defaults have no conflicts', () => {
    expect(findConflicts(resolveBindings()).size).toBe(0);
    expect(new Set(COMMAND_DEFS.map((d) => d.id)).size).toBe(COMMAND_DEFS.length);
  });
  it('null clears a binding; invalid override falls back to default', () => {
    const b = resolveBindings({ 'task.new': null, 'view.chat': 'garbage' });
    expect(b['task.new']).toBeNull();
    expect(b['view.chat']).toBe('Mod+1');
  });
  it('detects conflicts and resolves deterministically to the first command', () => {
    const b = resolveBindings({ 'view.board': 'Mod+1' });
    const c = findConflicts(b);
    expect(c.get('Mod+1')).toEqual(['view.chat', 'view.board']);
    expect(conflictsFor(resolveBindings(), 'view.board', 'Mod+1')).toEqual(['view.chat']);
    expect(conflictsFor(resolveBindings(), 'view.board', 'Mod+2')).toEqual([]);
    expect(matchCommand(b, ev({ key: '1', metaKey: true }))).toBe('view.chat');
  });
});

describe('persistence', () => {
  it('round-trips overrides and drops unknown/invalid entries', () => {
    const s = memStorage();
    saveBindingOverrides({ 'search.open': 'Mod+J', 'task.new': null }, s);
    expect(loadBindingOverrides(s)).toEqual({ 'search.open': 'Mod+J', 'task.new': null });
    s.m.set(KEYBINDINGS_STORAGE_KEY, JSON.stringify({ 'search.open': 'cmd+j', bogus: 'Mod+X', 'task.new': 'nope', 'view.chat': 5 }));
    expect(loadBindingOverrides(s)).toEqual({ 'search.open': 'Mod+J' });
  });
  it('tolerates corrupt storage and removes the key when overrides are empty', () => {
    const s = memStorage({ [KEYBINDINGS_STORAGE_KEY]: '{not json' });
    expect(loadBindingOverrides(s)).toEqual({});
    saveBindingOverrides({ 'search.open': 'Mod+J' }, s);
    saveBindingOverrides({}, s);
    expect(s.m.has(KEYBINDINGS_STORAGE_KEY)).toBe(false);
  });
});

describe('formatCombo', () => {
  it('renders mac and non-mac forms', () => {
    expect(formatCombo('Mod+Shift+P', true)).toBe('⌘⇧P');
    expect(formatCombo('Mod+Shift+P', false)).toBe('Ctrl+Shift+P');
    expect(formatCombo(null, true)).toBe('未设置');
  });
});
