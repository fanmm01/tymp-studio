/**
 * Curated theme catalog for Tymp Studio (Android APK, iOS, PWA & Desktop).
 * Supports 3 appearance modes (`light` / `dark` / `system`) and 6 high-contrast
 * score-engraving color presets (3 Day/Light + 3 Night/Dark).
 */

export type ResolvedTheme = 'dark' | 'light';
export type ThemeMode = 'dark' | 'light' | 'system';
export type LightThemePreset = 'paper' | 'daylight' | 'sage';
export type DarkThemePreset = 'slate' | 'midnight' | 'amber';
export type ThemePresetId = LightThemePreset | DarkThemePreset;

export interface ThemePresetMeta {
  id: ThemePresetId;
  kind: ResolvedTheme;
  name: string;
  subtitle: string;
  frameColor: string;
  panelColor: string;
  canvasColor: string;
  accentColor: string;
  textColor: string;
}

export interface ThemeSettings {
  mode: ThemeMode;
  lightPreset: LightThemePreset;
  darkPreset: DarkThemePreset;
}

export const THEME_STORAGE_KEY_V2 = 'tymp-theme-v2';
export const THEME_LEGACY_STORAGE_KEY = 'tymp-theme';

export const THEME_PRESETS: readonly ThemePresetMeta[] = [
  // ── Day / Light themes ──────────────────────────────────────────────────
  {
    id: 'paper',
    kind: 'light',
    name: '暖纸雕版',
    subtitle: '柔和米白乐谱纸',
    frameColor: '#ebe6dc',
    panelColor: '#f2eee6',
    canvasColor: '#f8f5ef',
    accentColor: '#4f46e5',
    textColor: '#1c2026',
  },
  {
    id: 'daylight',
    kind: 'light',
    name: '晴空纯白',
    subtitle: '户外高对比纯白',
    frameColor: '#e4eaf1',
    panelColor: '#f2f5f9',
    canvasColor: '#ffffff',
    accentColor: '#2563eb',
    textColor: '#0f172a',
  },
  {
    id: 'sage',
    kind: 'light',
    name: '护眼青笺',
    subtitle: '淡绿低眩光护眼',
    frameColor: '#dde8df',
    panelColor: '#e9f1ea',
    canvasColor: '#f3f8f4',
    accentColor: '#0f766e',
    textColor: '#15251e',
  },
  // ── Night / Dark themes ─────────────────────────────────────────────────
  {
    id: 'slate',
    kind: 'dark',
    name: '暗夜石板',
    subtitle: '经典工作室深色',
    frameColor: '#0d0f13',
    panelColor: '#181c24',
    canvasColor: '#13161c',
    accentColor: '#6366f1',
    textColor: '#eef2f8',
  },
  {
    id: 'midnight',
    kind: 'dark',
    name: '极夜 OLED',
    subtitle: '纯黑省电高对比',
    frameColor: '#000000',
    panelColor: '#0a0d12',
    canvasColor: '#05070b',
    accentColor: '#38bdf8',
    textColor: '#f1f5f9',
  },
  {
    id: 'amber',
    kind: 'dark',
    name: '暖烛护眼',
    subtitle: '低蓝光深夜记谱',
    frameColor: '#110e0b',
    panelColor: '#1c1713',
    canvasColor: '#16120f',
    accentColor: '#f59e0b',
    textColor: '#f5efe6',
  },
] as const;

export const LIGHT_PRESETS = THEME_PRESETS.filter((p) => p.kind === 'light');
export const DARK_PRESETS = THEME_PRESETS.filter((p) => p.kind === 'dark');

const PRESET_MAP = new Map<string, ThemePresetMeta>(THEME_PRESETS.map((p) => [p.id, p]));

export function isLightPreset(id: unknown): id is LightThemePreset {
  return id === 'paper' || id === 'daylight' || id === 'sage';
}

export function isDarkPreset(id: unknown): id is DarkThemePreset {
  return id === 'slate' || id === 'midnight' || id === 'amber';
}

export function getPresetMeta(id: ThemePresetId): ThemePresetMeta {
  return PRESET_MAP.get(id) ?? THEME_PRESETS[3]; // fallback to slate
}

export function getSystemColorScheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return 'dark';
  }
  try {
    return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function subscribeSystemColorScheme(cb: (scheme: ResolvedTheme) => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const mq = window.matchMedia('(prefers-color-scheme: light)');
  const onChange = (e: MediaQueryListEvent) => cb(e.matches ? 'light' : 'dark');
  if (typeof mq.addEventListener === 'function') {
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }
  const legacy = mq as MediaQueryList & {
    addListener?: (fn: (ev: MediaQueryListEvent) => void) => void;
    removeListener?: (fn: (ev: MediaQueryListEvent) => void) => void;
  };
  if (typeof legacy.addListener === 'function') {
    legacy.addListener(onChange);
    return () => legacy.removeListener?.(onChange);
  }
  return () => {};
}

export function loadThemeSettings(): ThemeSettings {
  const defaults: ThemeSettings = {
    mode: 'dark',
    lightPreset: 'paper',
    darkPreset: 'slate',
  };
  if (typeof localStorage === 'undefined') return defaults;
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY_V2);
    if (raw) {
      const p = JSON.parse(raw) as Partial<ThemeSettings>;
      return {
        mode: p.mode === 'light' || p.mode === 'dark' || p.mode === 'system' ? p.mode : defaults.mode,
        lightPreset: isLightPreset(p.lightPreset) ? p.lightPreset : defaults.lightPreset,
        darkPreset: isDarkPreset(p.darkPreset) ? p.darkPreset : defaults.darkPreset,
      };
    }
    const legacy = localStorage.getItem(THEME_LEGACY_STORAGE_KEY);
    if (legacy === 'light' || legacy === 'dark') {
      return { ...defaults, mode: legacy };
    }
  } catch {
    // ignore storage errors
  }
  return defaults;
}

export function saveThemeSettings(next: ThemeSettings, resolved: ResolvedTheme): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(THEME_STORAGE_KEY_V2, JSON.stringify(next));
    // Keep legacy key synced for backward compatibility with older scripts/extensions
    localStorage.setItem(THEME_LEGACY_STORAGE_KEY, resolved);
  } catch {
    // ignore storage errors
  }
}

export function resolveActiveTheme(
  settings: ThemeSettings,
  systemScheme: ResolvedTheme = getSystemColorScheme()
): { resolved: ResolvedTheme; presetId: ThemePresetId; preset: ThemePresetMeta } {
  const resolved: ResolvedTheme = settings.mode === 'system' ? systemScheme : settings.mode;
  const presetId: ThemePresetId = resolved === 'light' ? settings.lightPreset : settings.darkPreset;
  return { resolved, presetId, preset: getPresetMeta(presetId) };
}

export function applyThemeToDocument(resolved: ResolvedTheme, presetId: ThemePresetId): void {
  if (typeof document === 'undefined') return;
  const el = document.documentElement;
  el.setAttribute('data-theme', resolved);
  el.setAttribute('data-theme-preset', presetId);
}

export function themeModeLabel(mode: ThemeMode): string {
  if (mode === 'light') return '日间';
  if (mode === 'dark') return '夜间';
  return '跟随系统';
}
