import { useCallback, useSyncExternalStore } from 'react';

export type Theme = 'dark' | 'light';
export const THEME_STORAGE_KEY = 'printhub.theme';

const listeners = new Set<() => void>();
let current: Theme | null = null;

function stored(): Theme | null {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    return v === 'dark' || v === 'light' ? v : null;
  } catch {
    return null;
  }
}

function systemTheme(): Theme {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches === false ? 'light' : 'dark';
}

function apply(theme: Theme): void {
  current = theme;
  document.documentElement.setAttribute('data-theme', theme);
  for (const l of listeners) l();
}

/** Resolve the theme (stored choice, else the system preference) and apply it to <html>. */
export function initTheme(): Theme {
  const theme = stored() ?? systemTheme();
  apply(theme);
  return theme;
}

export function setTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Private mode or storage disabled: the choice still applies for this page.
  }
  apply(theme);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const snapshot = (): Theme => current ?? initTheme();

export function useTheme(): { theme: Theme; setTheme: (theme: Theme) => void } {
  const theme = useSyncExternalStore(subscribe, snapshot, () => 'dark' as Theme);
  return { theme, setTheme: useCallback((t: Theme) => setTheme(t), []) };
}
