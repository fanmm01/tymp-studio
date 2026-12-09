import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyThemeToDocument,
  DARK_PRESETS,
  LIGHT_PRESETS,
  loadThemeSettings,
  resolveActiveTheme,
  saveThemeSettings,
  THEME_LEGACY_STORAGE_KEY,
  THEME_PRESETS,
  THEME_STORAGE_KEY_V2,
} from '../themeCatalog';
import { syncNativeStatusBar } from '../../platform/mobileBridge';

function makeStorageMock() {
  const map = new Map<string, string>();
  return {
    map,
    api: {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    },
  };
}

describe('themeCatalog & native Android system-bar sync', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exposes 3 light (day) and 3 dark (night) presets with Android-safe #rrggbb hex colors', () => {
    expect(LIGHT_PRESETS.length).toBe(3);
    expect(DARK_PRESETS.length).toBe(3);
    expect(THEME_PRESETS.length).toBe(6);
    const hexRe = /^#[0-9a-fA-F]{6}$/;
    for (const p of THEME_PRESETS) {
      expect(p.frameColor).toMatch(hexRe);
      expect(p.panelColor).toMatch(hexRe);
      expect(p.canvasColor).toMatch(hexRe);
      expect(p.accentColor).toMatch(hexRe);
      expect(p.textColor).toMatch(hexRe);
    }
  });

  it('migrates legacy tymp-theme key, persists v2 payload, and tolerates corrupt storage', () => {
    const st = makeStorageMock();
    vi.stubGlobal('localStorage', st.api);

    // Default when empty
    expect(loadThemeSettings()).toEqual({ mode: 'dark', lightPreset: 'paper', darkPreset: 'slate' });

    // Legacy 'light' migration
    st.map.set(THEME_LEGACY_STORAGE_KEY, 'light');
    expect(loadThemeSettings()).toEqual({ mode: 'light', lightPreset: 'paper', darkPreset: 'slate' });

    // Save v2 keeps legacy key synchronized with resolved theme
    saveThemeSettings({ mode: 'system', lightPreset: 'sage', darkPreset: 'midnight' }, 'light');
    expect(st.map.get(THEME_LEGACY_STORAGE_KEY)).toBe('light');
    expect(loadThemeSettings()).toEqual({ mode: 'system', lightPreset: 'sage', darkPreset: 'midnight' });

    // Corrupt JSON & invalid preset IDs safely fall back
    st.map.set(THEME_STORAGE_KEY_V2, '{bad-json');
    expect(loadThemeSettings()).toEqual({ mode: 'dark', lightPreset: 'paper', darkPreset: 'slate' });
    st.map.set(
      THEME_STORAGE_KEY_V2,
      JSON.stringify({ mode: 'invalid', lightPreset: 'bogus', darkPreset: 'amber' })
    );
    expect(loadThemeSettings()).toEqual({ mode: 'dark', lightPreset: 'paper', darkPreset: 'amber' });
  });

  it('resolves light, dark, and system modes using independent day/night presets', () => {
    const cfg = { mode: 'system' as const, lightPreset: 'daylight' as const, darkPreset: 'amber' as const };
    expect(resolveActiveTheme(cfg, 'light')).toMatchObject({ resolved: 'light', presetId: 'daylight' });
    expect(resolveActiveTheme(cfg, 'dark')).toMatchObject({ resolved: 'dark', presetId: 'amber' });
    expect(resolveActiveTheme({ ...cfg, mode: 'light' }, 'dark')).toMatchObject({
      resolved: 'light',
      presetId: 'daylight',
    });
    expect(resolveActiveTheme({ ...cfg, mode: 'dark' }, 'light')).toMatchObject({
      resolved: 'dark',
      presetId: 'amber',
    });
  });

  it('applies data-theme and data-theme-preset attributes to documentElement', () => {
    const attrs = new Map<string, string>();
    vi.stubGlobal('document', {
      documentElement: {
        setAttribute: (k: string, v: string) => {
          attrs.set(k, v);
        },
      },
    });
    applyThemeToDocument('light', 'sage');
    expect(attrs.get('data-theme')).toBe('light');
    expect(attrs.get('data-theme-preset')).toBe('sage');
  });

  it('syncs Android TympSystemBars, Capacitor StatusBar, and all theme-color meta tags', async () => {
    const meta1 = new Map<string, string>();
    const meta2 = new Map<string, string>();
    const apple = new Map<string, string>();
    vi.stubGlobal('document', {
      querySelectorAll: (sel: string) =>
        sel === 'meta[name="theme-color"]'
          ? [
              { setAttribute: (k: string, v: string) => meta1.set(k, v) },
              { setAttribute: (k: string, v: string) => meta2.set(k, v) },
            ]
          : [],
      querySelector: (sel: string) =>
        sel === 'meta[name="apple-mobile-web-app-status-bar-style"]'
          ? { setAttribute: (k: string, v: string) => apple.set(k, v) }
          : null,
    });

    const setSystemBars = vi.fn().mockResolvedValue(undefined);
    const setStyle = vi.fn().mockResolvedValue(undefined);
    const setBackgroundColor = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('window', {
      Capacitor: {
        isNativePlatform: () => true,
        Plugins: {
          TympSystemBars: { setSystemBars },
          StatusBar: { setStyle, setBackgroundColor },
        },
      },
    });

    await syncNativeStatusBar('light', {
      backgroundColor: '#f2f5f9',
      navBackgroundColor: '#f2f5f9',
      mode: 'system',
      lightBg: '#f2f5f9',
      darkBg: '#0a0d12',
    });

    expect(meta1.get('content')).toBe('#f2f5f9');
    expect(meta2.get('content')).toBe('#f2f5f9');
    expect(apple.get('content')).toBe('default');
    expect(setSystemBars).toHaveBeenCalledWith({
      backgroundColor: '#f2f5f9',
      navBackgroundColor: '#f2f5f9',
      isLight: true,
      mode: 'system',
      lightBg: '#f2f5f9',
      lightNavBg: '#f2f5f9',
      darkBg: '#0a0d12',
      darkNavBg: '#0a0d12',
    });
    expect(setStyle).toHaveBeenCalledWith({ style: 'LIGHT' });
    expect(setBackgroundColor).toHaveBeenCalledWith({ color: '#f2f5f9' });

    await syncNativeStatusBar('dark', { backgroundColor: '#0a0d12', mode: 'dark' });
    expect(apple.get('content')).toBe('black-translucent');
    expect(setStyle).toHaveBeenLastCalledWith({ style: 'DARK' });
  });
});
