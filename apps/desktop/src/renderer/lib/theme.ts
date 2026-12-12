/**
 * Appearance: light, dark, or follow the system. The choice lives in localStorage and is mirrored to Electron's
 * `nativeTheme.themeSource`, so window chrome, native menus and `prefers-color-scheme` agree with the page.
 * The `.dark` class on <html> switches every token in styles.css.
 */
import { useSyncExternalStore } from 'react';
import { safeLocalStorage } from './utils';

export type ThemePreference = 'system' | 'light' | 'dark';

export const THEME_OPTIONS: readonly { value: ThemePreference; label: string }[] = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
];

const STORAGE_KEY = 'swarmide.theme';
const listeners = new Set<() => void>();

const isPreference = (v: unknown): v is ThemePreference => v === 'system' || v === 'light' || v === 'dark';

export function getThemePreference(): ThemePreference {
  const stored = safeLocalStorage()?.getItem(STORAGE_KEY);
  return isPreference(stored) ? stored : 'system';
}

const systemDark = (): boolean => typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches;

function apply(pref: ThemePreference): void {
  const dark = pref === 'dark' || (pref === 'system' && systemDark());
  const root = document.documentElement;
  root.classList.toggle('dark', dark);
  root.style.colorScheme = dark ? 'dark' : 'light';
  listeners.forEach((l) => l());
}

export function setThemePreference(pref: ThemePreference): void {
  safeLocalStorage()?.setItem(STORAGE_KEY, pref);
  void window.swarmDesktop?.setThemeSource?.(pref);
  apply(pref);
}

/** Applies the saved theme before the first render and follows system changes while set to 「跟随系统」. */
export function initTheme(): void {
  const pref = getThemePreference();
  apply(pref);
  void window.swarmDesktop?.setThemeSource?.(pref);
  if (typeof matchMedia === 'function') {
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => apply(getThemePreference()));
  }
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, getThemePreference, getThemePreference);
}

const appliedTheme = (): 'light' | 'dark' => (document.documentElement.classList.contains('dark') ? 'dark' : 'light');

/** The theme actually on screen (a 「跟随系统」 choice resolved), for code that needs real colours rather than tokens. */
export function useAppliedTheme(): 'light' | 'dark' {
  return useSyncExternalStore(subscribe, appliedTheme, () => 'light');
}
