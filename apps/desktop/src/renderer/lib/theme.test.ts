import { afterEach, describe, expect, it, vi } from 'vitest';
import { getThemePreference, initTheme, setThemePreference } from './theme';

describe('appearance', () => {
  afterEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove('dark');
    delete window.swarmDesktop;
  });

  it('applies, persists and mirrors the chosen theme to the native window', () => {
    const setThemeSource = vi.fn(async () => {});
    window.swarmDesktop = { setThemeSource } as unknown as NonNullable<typeof window.swarmDesktop>;

    setThemePreference('dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(getThemePreference()).toBe('dark');
    expect(setThemeSource).toHaveBeenLastCalledWith('dark');

    setThemePreference('light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);
    expect(setThemeSource).toHaveBeenLastCalledWith('light');
  });

  it('restores the saved choice at startup and ignores unknown stored values', () => {
    localStorage.setItem('swarmide.theme', 'dark');
    initTheme();
    expect(document.documentElement.classList.contains('dark')).toBe(true);

    localStorage.setItem('swarmide.theme', 'sepia');
    expect(getThemePreference()).toBe('system');
  });
});
