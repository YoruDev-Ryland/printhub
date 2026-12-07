import { describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { THEME_STORAGE_KEY, initTheme, useTheme } from '../src/theme/theme';

function mockPrefersDark(dark: boolean) {
  vi.spyOn(window, 'matchMedia').mockImplementation(
    (query: string) =>
      ({
        matches: query.includes('dark') ? dark : !dark,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
}

describe('theme', () => {
  it('setTheme("light") sets data-theme on <html> and persists', () => {
    initTheme();
    const { result } = renderHook(() => useTheme());
    act(() => result.current.setTheme('light'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('light');
    expect(THEME_STORAGE_KEY).toBe('printhub.theme');
    expect(result.current.theme).toBe('light');

    act(() => result.current.setTheme('dark'));
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
  });

  it('defaults from prefers-color-scheme when nothing is stored', () => {
    mockPrefersDark(false);
    initTheme();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    mockPrefersDark(true);
    initTheme();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    vi.restoreAllMocks();
  });

  it('a stored choice wins over the system preference', () => {
    mockPrefersDark(true);
    localStorage.setItem(THEME_STORAGE_KEY, 'light');
    initTheme();
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    vi.restoreAllMocks();
  });
});
